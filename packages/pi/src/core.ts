import type { Agent, AgentEvent, StreamFn } from "@earendil-works/pi-agent-core";
import {
  recordToolCalls, recordToolDefinitions, toolResultEventPayload,
  type Generation, type JsonValue, type Observation, type SoftprobeClient,
} from "@softprobe/tracing";

const attached = new WeakSet<Agent>();

function json(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value ?? null));
}

/** Attach before prompting. The caller owns the client and must shut it down. */
export function attachPiAgent(agent: Agent, options: { client: SoftprobeClient; sessionId: string }): { detach(): void } {
  if (!options.sessionId.trim()) throw new Error("sessionId is required");
  if (agent.state.isStreaming) throw new Error("Attach only when the agent is idle");
  if (attached.has(agent)) throw new Error("This agent already has Softprobe tracing attached");
  attached.add(agent);
  const original = agent.streamFn;
  let root: Observation | undefined;
  let generation: Generation | undefined;
  let output: JsonValue = null;
  let error: string | undefined;
  let inputs: JsonValue[] = [];
  const tools = new Map<string, Observation>();

  function safe(action: () => void): void {
    try { action(); } catch (failure) {
      process.stderr.write(`[softprobe-pi] ${failure instanceof Error ? failure.message : String(failure)}\n`);
    }
  }

  const wrapped: StreamFn = (model, context, streamOptions) => {
    safe(() => {
      if (!root) return;
      generation = options.client.startGeneration({ name: "pi.generation", parent: root, sessionId: options.sessionId,
        operationName: "chat", model: model.id, provider: model.provider,
        input: json({ systemPrompt: context.systemPrompt, messages: context.messages }),
        promptEvent: json({ systemPrompt: context.systemPrompt, messages: context.messages }),
      });
      recordToolDefinitions(generation, context.tools ?? []);
    });
    return original.call(agent, model, context, streamOptions);
  };

  const unsubscribe = agent.subscribe((event: AgentEvent) => safe(() => {
    switch (event.type) {
      case "agent_start":
        inputs = []; output = null; error = undefined;
        root = options.client.startAgent({ name: "pi.turn", root: true, sessionId: options.sessionId });
        break;
      case "message_end": {
        const message = event.message;
        if (message.role === "user") {
          inputs.push(json(message));
          root?.update({ input: inputs });
        } else if (message.role === "assistant") {
          output = json(message);
          error = message.stopReason === "error" || message.stopReason === "aborted" ? message.errorMessage ?? message.stopReason : undefined;
          if (generation) {
            generation.update({ output, completionEvent: json({ ...message, content: message.content.map(part => part.type === "toolCall" ? { ...part, type: "tool_call" } : part) }),
              provider: message.provider, responseModel: message.responseModel, responseId: message.responseId, usage: { inputTokens: message.usage.input, outputTokens: message.usage.output, totalTokens: message.usage.totalTokens },
              cost: { input: message.usage.cost.input, output: message.usage.cost.output, total: message.usage.cost.total },
              finishReasons: [message.stopReason], ...(error ? { statusMessage: error } : {}) });
            recordToolCalls(generation, message.content.filter(part => part.type === "toolCall"));
            generation.end();
          }
        }
        break;
      }
      case "tool_execution_start":
        if (root) tools.set(event.toolCallId, options.client.startTool({ name: event.toolName, toolName: event.toolName,
          toolCallId: event.toolCallId, parent: generation ?? root, sessionId: options.sessionId, kind: "function", input: json(event.args) }));
        break;
      case "tool_execution_end": {
        const tool = tools.get(event.toolCallId);
        tool?.addContentEvent("gen_ai.tool.message", toolResultEventPayload({ name: event.toolName, toolCallId: event.toolCallId, content: json(event.result) }));
        tool?.end({ output: json(event.result), attributes: { "sp.tool.status": event.isError ? "error" : "ok" }, ...(event.isError ? { statusMessage: "Tool failed" } : {}) });
        tools.delete(event.toolCallId);
        break;
      }
      case "turn_end": generation?.end(); generation = undefined; break;
      case "agent_end":
        for (const tool of tools.values()) tool.end({ statusMessage: "Agent ended before tool completion" });
        tools.clear(); generation?.end({ statusMessage: "Agent ended before generation completed" }); generation = undefined;
        root?.end({ output, ...(error ? { statusMessage: error } : {}) }); root = undefined;
        break;
    }
  }));
  agent.streamFn = wrapped;
  let detached = false;
  return { detach() {
    if (detached) return;
    if (agent.state.isStreaming) throw new Error("Detach only when the agent is idle");
    unsubscribe();
    if (agent.streamFn === wrapped) agent.streamFn = original;
    attached.delete(agent);
    detached = true;
  } };
}
