import type { Plugin } from "@opencode/plugin";
import { ROOT_CONTEXT, trace } from "@opentelemetry/api";
import {
  injectTraceHeaders,
  recordToolCalls,
  recordToolDefinitions,
  setSessionBaggage,
  SoftprobeClient,
  toolResultEventPayload,
  type Generation,
  type JsonValue,
  type Observation,
} from "@softprobe/tracing";
import { loadSoftprobeCredentials } from "./config.js";
import { inferToolKind } from "./tool-kind.js";

type ActiveTools = Map<string, Map<string, Observation>>;
const toolsKey = Symbol.for("@softprobe/opencode-plugin/v2-tools");
const runtime = globalThis as typeof globalThis & { [toolsKey]?: ActiveTools };

export function injectOpenCodeToolHeaders(
  tool: { sessionID: string; id: string },
  headers?: Record<string, string>,
): Record<string, string> {
  const span = runtime[toolsKey]?.get(tool.sessionID)?.get(tool.id)?.otelSpan;
  if (!span) return { ...headers };
  const active = trace.setSpan(ROOT_CONTEXT, span);
  return injectTraceHeaders(headers, setSessionBaggage(active, tool.sessionID));
}

type StepInput = { payload: JsonValue; tools: string[]; model: { id: string; providerID: string } };
type ToolCall = { id: string; name: string; arguments: JsonValue };
type Step = { span: Generation; text: string[]; calls: ToolCall[] };
type Turn = {
  span: Observation;
  pending: StepInput[];
  steps: Map<string, Step>;
  tools: Map<string, Observation>;
  output?: JsonValue;
};

function json(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value ?? null));
}

function report(error: unknown): void {
  process.stderr.write(`[softprobe-opencode] ${error instanceof Error ? error.message : String(error)}\n`);
}

export async function observeOpenCodeV2(ctx: Plugin.Context, client: SoftprobeClient) {
  const activeTools = runtime[toolsKey] ??= new Map();
  const turns = new Map<string, Turn>();
  const events = new AbortController();

  function stepFor(turn: Turn, sessionId: string, messageID: string, started?: number): Step {
    const existing = turn.steps.get(messageID);
    if (existing) return existing;
    const input = turn.pending.shift();
    const span = client.startGeneration({
      name: "opencode.generation",
      parent: turn.span,
      sessionId,
      startTime: started,
      model: input?.model.id,
      provider: input?.model.providerID,
      operationName: "chat",
      input: input?.payload,
      promptEvent: input?.payload,
      metadata: { messageID },
    });
    if (input) recordToolDefinitions(span, input.tools.map(name => ({ name })));
    const step = { span, text: [], calls: [] };
    turn.steps.set(messageID, step);
    return step;
  }

  function finishTurn(
    sessionId: string, turn: Turn, output = turn.output, statusMessage?: string,
  ): void {
    for (const tool of turn.tools.values()) tool.end({ statusMessage: "Session ended before tool completion" });
    for (const step of turn.steps.values()) step.span.end({ statusMessage });
    turn.span.end({ output, statusMessage });
    turns.delete(sessionId);
    if (activeTools.get(sessionId) === turn.tools) activeTools.delete(sessionId);
  }

  await ctx.session.hook("prompt", event => {
    if (turns.has(event.sessionID)) return;
    const span = client.startAgent({
      name: "opencode.turn",
      root: true,
      sessionId: event.sessionID,
      input: json(event.prompt),
      metadata: { messageID: event.messageID },
    });
    const turn = { span, pending: [], steps: new Map(), tools: new Map() };
    turns.set(event.sessionID, turn);
    activeTools.set(event.sessionID, turn.tools);
  });
  await ctx.session.hook("context", event => {
    turns.get(event.sessionID)?.pending.push({
      payload: json({ system: event.system, messages: event.messages }),
      tools: Object.keys(event.tools),
      model: event.model,
    });
  });
  await ctx.tool.hook("execute.before", event => {
    const turn = turns.get(event.sessionID);
    if (!turn || turn.tools.has(event.id)) return;
    const step = stepFor(turn, event.sessionID, event.messageID);
    const args = json(event.input);
    step.calls.push({ id: event.id, name: event.tool, arguments: args });
    turn.tools.set(event.id, client.startTool({
      name: event.tool,
      toolName: event.tool,
      toolCallId: event.id,
      kind: inferToolKind(event.tool),
      input: args,
      parent: step.span,
      sessionId: event.sessionID,
    }));
  });
  await ctx.tool.hook("execute.after", event => {
    const tools = turns.get(event.sessionID)?.tools;
    const tool = tools?.get(event.id);
    if (!tool) return;
    const output = json(event.status === "completed" ? event.result : event.error);
    tool.addContentEvent("gen_ai.tool.message", toolResultEventPayload({
      name: event.tool, toolCallId: event.id, content: output,
    }));
    tool.end({
      output,
      attributes: { "sp.tool.status": event.status === "completed" ? "ok" : "error" },
      ...(event.status === "error" ? { statusMessage: "Tool failed" } : {}),
    });
    tools?.delete(event.id);
  });

  const read = async () => {
    for await (const event of ctx.event.subscribe({
      signal: events.signal,
      types: ["session.step.started", "session.step.ended", "session.step.failed",
        "session.text.ended", "session.reasoning.ended", "session.execution.succeeded",
        "session.execution.failed", "session.execution.interrupted"],
    })) {
      const data = event.data;
      const turn = turns.get(data.sessionID);
      if (!turn) continue;
      if (event.type === "session.execution.succeeded" || event.type === "session.execution.failed" ||
          event.type === "session.execution.interrupted") {
        if (event.type === "session.execution.failed") {
          finishTurn(data.sessionID, turn, json(event.data.error), "Session execution failed");
        } else if (event.type === "session.execution.interrupted") {
          finishTurn(data.sessionID, turn, json({ reason: event.data.reason }), "Session execution interrupted");
        } else {
          finishTurn(data.sessionID, turn);
        }
        void client.forceFlush().catch(report);
        continue;
      }
      const messageID = event.data.assistantMessageID;
      const step = stepFor(turn, data.sessionID, messageID, event.created);
      switch (event.type) {
        case "session.text.ended":
          step.text.push(event.data.text);
          break;
        case "session.reasoning.ended":
          if (event.data.text.trim()) client.startEvent({
            name: "opencode.generation.reasoning",
            parent: step.span,
            sessionId: data.sessionID,
            startTime: event.created,
            output: { text: event.data.text },
            metadata: { messageID },
          }).end({ endTime: event.created });
          break;
        case "session.step.failed":
          step.span.end({ output: json(event.data.error), endTime: event.created, statusMessage: "Model call failed" });
          break;
        case "session.step.ended": {
          const { finish, tokens, cost } = event.data;
          const output = json({ text: step.text.join(""), toolCalls: step.calls });
          recordToolCalls(step.span, step.calls);
          step.span.end({
            output, completionEvent: output, endTime: event.created, finishReasons: [finish],
            usage: { inputTokens: tokens.input, outputTokens: tokens.output,
              totalTokens: tokens.input + tokens.output + tokens.reasoning },
            cost: { total: cost },
          });
          turn.output = output;
          break;
        }
      }
    }
  };
  const subscription = read().catch(error => { if (!events.signal.aborted) report(error); });
  return async () => {
    events.abort();
    await subscription;
    for (const [sessionId, turn] of turns) finishTurn(sessionId, turn);
    await client.shutdown().catch(report);
  };
}

export async function setupOpenCodeV2(ctx: Plugin.Context) {
  try {
    const credentials = await loadSoftprobeCredentials();
    const client = new SoftprobeClient({
      ...credentials,
      serviceName: credentials.serviceName ?? "opencode",
      registerProvider: false,
    });
    return await observeOpenCodeV2(ctx, client);
  } catch (error) {
    report(error);
  }
}
