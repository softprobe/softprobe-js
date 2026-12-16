import type { Plugin } from "@opencode/plugin";
import { ROOT_CONTEXT, trace, type SpanContext } from "@opentelemetry/api";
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
import { BoundedMap, BoundedSet } from "./bounded.js";
import { loadSoftprobeCredentials } from "./config.js";
import { inferToolKind } from "./tool-kind.js";

type ToolSpan = { span: Observation; rootSessionId: string; name: string; finished: boolean };
type ActiveTools = Map<string, Map<string, ToolSpan>>;
type ChildDispatch = { rootSessionId: string; parentSpanContext: SpanContext };
const toolsKey = Symbol.for("@softprobe/opencode-plugin/v2-tools");
const runtime = globalThis as typeof globalThis & { [toolsKey]?: ActiveTools };
const observedTypes = [
  "session.step.started", "session.step.ended", "session.step.failed", "session.text.ended",
  "session.reasoning.ended", "session.tool.progress", "session.execution.succeeded",
  "session.execution.failed", "session.execution.interrupted",
] as const;
const observedTypeSet = new Set<string>(observedTypes);

export function injectOpenCodeToolHeaders(
  tool: { sessionID: string; id: string },
  headers?: Record<string, string>,
): Record<string, string> {
  const activeTool = runtime[toolsKey]?.get(tool.sessionID)?.get(tool.id);
  if (!activeTool || activeTool.finished) return { ...headers };
  const active = trace.setSpan(ROOT_CONTEXT, activeTool.span.otelSpan);
  return injectTraceHeaders(headers, setSessionBaggage(active, activeTool.rootSessionId));
}

type StepInput = { payload?: JsonValue; tools: string[]; model: { id: string; providerID: string } };
type ToolCall = { id: string; name: string; arguments?: JsonValue };
type Step = { span: Generation; text: string[]; calls: ToolCall[] };
type Turn = {
  messageId: string;
  startedAt: number;
  input?: JsonValue;
  observation?: { span: Observation; rootSessionId: string };
  pending: StepInput[];
  steps: Map<string, Step>;
  tools: Map<string, ToolSpan>;
  output?: JsonValue;
};

function json(value: unknown): JsonValue | undefined {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return undefined;
  }
}

function report(error: unknown): void {
  process.stderr.write(`[softprobe-opencode] ${error instanceof Error ? error.message : String(error)}\n`);
}

export async function observeOpenCodeV2(
  ctx: Plugin.Context,
  client: SoftprobeClient,
  { captureContent = true }: { captureContent?: boolean } = {},
) {
  const activeTools = runtime[toolsKey] ??= new Map();
  const turns = new Map<string, Turn>();
  const children = new BoundedMap<ChildDispatch>(2048);
  const prompts = new BoundedSet(4096);
  const delivered = new BoundedSet(8192);
  const events = new AbortController();

  const payload = (value: unknown) => captureContent ? json(value) : undefined;

  function observationFor(sessionId: string, turn: Turn) {
    if (turn.observation) return turn.observation;
    const dispatch = children.get(sessionId);
    const rootSessionId = dispatch?.rootSessionId ?? sessionId;
    const span = client.startAgent({
      name: "opencode.turn",
      root: true,
      parentSpanContext: dispatch?.parentSpanContext,
      sessionId: rootSessionId,
      startTime: turn.startedAt,
      input: turn.input,
      metadata: { messageID: turn.messageId },
    });
    return turn.observation = { span, rootSessionId };
  }

  function stepFor(turn: Turn, sessionId: string, messageID: string, started?: number): Step {
    const existing = turn.steps.get(messageID);
    if (existing) return existing;
    const input = turn.pending.shift();
    const { span: parent, rootSessionId } = observationFor(sessionId, turn);
    const span = client.startGeneration({
      name: "opencode.generation",
      parent,
      sessionId: rootSessionId,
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
    for (const tool of turn.tools.values()) {
      if (!tool.finished) tool.span.end({ statusMessage: "Session ended before tool completion" });
    }
    for (const step of turn.steps.values()) step.span.end({ statusMessage });
    observationFor(sessionId, turn).span.end({ output, statusMessage });
    turns.delete(sessionId);
    if (activeTools.get(sessionId) === turn.tools) activeTools.delete(sessionId);
  }

  await ctx.session.hook("prompt", event => {
    const promptKey = JSON.stringify([event.sessionID, event.messageID]);
    if (turns.has(event.sessionID) || prompts.has(promptKey)) return;
    prompts.add(promptKey);
    const turn: Turn = {
      messageId: event.messageID,
      startedAt: Date.now(),
      input: payload(event.prompt),
      pending: [],
      steps: new Map(),
      tools: new Map(),
    };
    turns.set(event.sessionID, turn);
    activeTools.set(event.sessionID, turn.tools);
  });
  await ctx.session.hook("context", event => {
    turns.get(event.sessionID)?.pending.push({
      payload: payload({ system: event.system, messages: event.messages }),
      tools: Object.keys(event.tools),
      model: event.model,
    });
  });
  await ctx.tool.hook("execute.before", event => {
    const turn = turns.get(event.sessionID);
    if (!turn || turn.tools.has(event.id)) return;
    const step = stepFor(turn, event.sessionID, event.messageID);
    const args = payload(event.input);
    const { rootSessionId } = observationFor(event.sessionID, turn);
    step.calls.push({ id: event.id, name: event.tool, arguments: args });
    const span = client.startTool({
      name: event.tool,
      toolName: event.tool,
      toolCallId: event.id,
      kind: inferToolKind(event.tool),
      input: args,
      parent: step.span,
      sessionId: rootSessionId,
    });
    turn.tools.set(event.id, { span, rootSessionId, name: event.tool, finished: false });
  });
  await ctx.tool.hook("execute.after", event => {
    const tool = turns.get(event.sessionID)?.tools.get(event.id);
    if (!tool || tool.finished) return;
    // Progress can reach the observer after the execution hook has settled the tool.
    tool.finished = true;
    const output = payload(event.status === "completed" ? event.result : event.error);
    if (output !== undefined) {
      tool.span.addContentEvent("gen_ai.tool.message", toolResultEventPayload({
        name: event.tool, toolCallId: event.id, content: output,
      }));
    }
    tool.span.end({
      output,
      attributes: { "sp.tool.status": event.status === "completed" ? "ok" : "error" },
      ...(event.status === "error" ? { statusMessage: "Tool failed" } : {}),
    });
  });

  const read = async () => {
    for await (const event of ctx.event.subscribe({
      signal: events.signal,
      types: [...observedTypes],
    })) {
      // Older promise adapters deliver every event regardless of the types option.
      if (!observedTypeSet.has(event.type)) continue;
      const data = event.data;
      const turn = turns.get(data.sessionID);
      if (!turn) continue;
      if ("id" in event && typeof event.id === "string") {
        if (delivered.has(event.id)) continue;
        delivered.add(event.id);
      }
      if (event.type === "session.tool.progress") {
        const childId = event.data.metadata.sessionID;
        const tool = turn.tools.get(event.data.id);
        if (tool?.name === "subagent" && typeof childId === "string" && childId !== data.sessionID) {
          children.set(childId, {
            rootSessionId: tool.rootSessionId,
            parentSpanContext: tool.span.otelSpan.spanContext(),
          });
        }
        continue;
      }
      if (event.type === "session.execution.succeeded" || event.type === "session.execution.failed" ||
          event.type === "session.execution.interrupted") {
        if (event.type === "session.execution.failed") {
          finishTurn(data.sessionID, turn, payload(event.data.error), "Session execution failed");
        } else if (event.type === "session.execution.interrupted") {
          finishTurn(data.sessionID, turn, payload({ reason: event.data.reason }), "Session execution interrupted");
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
          if (captureContent) step.text.push(event.data.text);
          break;
        case "session.reasoning.ended":
          if (event.data.text.trim()) client.startEvent({
            name: "opencode.generation.reasoning",
            parent: step.span,
            sessionId: observationFor(data.sessionID, turn).rootSessionId,
            startTime: event.created,
            output: payload({ text: event.data.text }),
            metadata: { messageID },
          }).end({ endTime: event.created });
          break;
        case "session.step.failed":
          step.span.end({ output: payload(event.data.error), endTime: event.created, statusMessage: "Model call failed" });
          break;
        case "session.step.ended": {
          const { finish, tokens, cost } = event.data;
          const output = payload({ text: step.text.join(""), toolCalls: step.calls });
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
