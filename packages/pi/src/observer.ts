import type { AgentEvent, StreamFn } from "@earendil-works/pi-agent-core";
import { context, createTraceState, trace } from "@opentelemetry/api";
import {
  injectTraceHeaders, recordToolCalls, recordToolDefinitions,
  setSessionBaggage, toolResultEventPayload,
  type Generation, type JsonValue, type Observation, type SoftprobeClient,
} from "@softprobe/tracing";

type Headers = Record<string, string>;
export type PiToolRequest<T> = (injectHeaders: (headers?: Headers) => Headers) => T;

export function withToolSpan<T>(
  tool: Observation | undefined,
  sessionId: string | undefined,
  send: PiToolRequest<T>,
): T {
  const spanContext = tool?.otelSpan.spanContext();
  if (!spanContext || !trace.isSpanContextValid(spanContext)) return send(headers => ({ ...headers }));
  const toolContext = setSessionBaggage(trace.setSpanContext(context.active(), spanContext), sessionId);
  const injectHeaders = (headers?: Headers) => injectTraceHeaders(headers, toolContext);
  const requestContext = trace.setSpanContext(toolContext, {
    ...spanContext,
    traceState: createTraceState(injectHeaders().tracestate),
  });
  return context.with(requestContext, send, undefined, injectHeaders);
}

export type PiTraceClient = Pick<SoftprobeClient, "startAgent" | "startGeneration" | "startTool">
  & Partial<Pick<SoftprobeClient, "startEvent">>;

export function recordPiReasoning(
  client: Pick<PiTraceClient, "startEvent">,
  generation: Generation,
  sessionId: string,
  content: ReadonlyArray<{ type: string; thinking?: string }>,
): void {
  for (const part of content) {
    if (part.type !== "thinking" || !part.thinking?.trim()) continue;
    client.startEvent?.({
      name: "pi.generation.reasoning",
      parent: generation,
      sessionId,
      output: { text: part.thinking },
    }).end();
  }
}

function json(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value ?? null));
}

export function createPiObserver(options: { client: PiTraceClient; sessionId: string }) {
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

  function beforeStream(model: Parameters<StreamFn>[0], context: Parameters<StreamFn>[1]): void {
    safe(() => {
      if (!root) return;
      generation = options.client.startGeneration({ name: "pi.generation", parent: root, sessionId: options.sessionId,
        operationName: "chat", model: model.id, provider: model.provider,
        input: json({ systemPrompt: context.systemPrompt, messages: context.messages }),
        promptEvent: json({ systemPrompt: context.systemPrompt, messages: context.messages }),
      });
      recordToolDefinitions(generation, context.tools ?? []);
    });
  }

  function onEvent(event: AgentEvent): void {
    safe(() => {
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
              recordPiReasoning(options.client, generation, options.sessionId, message.content);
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
    });
  }

  function withToolContext<T>(toolCallId: string, send: PiToolRequest<T>): T {
    return withToolSpan(tools.get(toolCallId), options.sessionId, send);
  }

  function close(): void {
    safe(() => {
      for (const tool of tools.values()) tool.end({ statusMessage: "Agent ended before tool completion" });
      tools.clear();
      generation?.end({ statusMessage: "Agent ended before generation completed" });
      generation = undefined;
      root?.end({ output, statusMessage: error ?? "Agent ended before tracing completed" });
      root = undefined;
    });
  }

  return { beforeStream, onEvent, withToolContext, close };
}
