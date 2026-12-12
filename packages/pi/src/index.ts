import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  SoftprobeClient,
  recordToolCalls,
  recordToolDefinitions,
  toolResultEventPayload,
  type Generation,
  type Observation,
  type JsonValue,
} from "@softprobe/tracing";

import { recordPiReasoning, withToolSpan, type PiToolRequest } from "./observer.js";

type SessionManager = ExtensionContext["sessionManager"];
type SessionTools = { sessionId: string; tools: Map<string, Observation> };
// Pi can load the installed extension and an application import from separate package roots.
const sessionToolsKey = Symbol.for("@softprobe/pi/extension-tool-context");
const runtime = globalThis as typeof globalThis & {
  [sessionToolsKey]?: WeakMap<SessionManager, SessionTools>;
};
const sessionTools = runtime[sessionToolsKey] ??= new WeakMap<SessionManager, SessionTools>();

export function withPiExtensionToolContext<T>(
  sessionManager: SessionManager,
  toolCallId: string,
  send: PiToolRequest<T>,
): T {
  const session = sessionTools.get(sessionManager);
  return withToolSpan(session?.tools.get(toolCallId), session?.sessionId, send);
}

function json(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value ?? null));
}

export default function softprobePi(pi: ExtensionAPI): void {
  let client: SoftprobeClient | undefined;
  let agent: Observation | undefined;
  let generation: Generation | undefined;
  let sessionManager: SessionManager | undefined;
  let sessionId = "";
  let output: JsonValue = null;
  let agentError: string | undefined;
  const tools = new Map<string, Observation>();

  function toolKind(name: string): "shell" | "file" | "function" {
    const source = pi.getAllTools().find(tool => tool.name === name)?.sourceInfo.source;
    if (source !== "builtin") return "function";
    if (name === "bash") return "shell";
    if (["read", "write", "edit"].includes(name)) return "file";
    return "function";
  }

  function safe(action: () => void): void {
    try {
      action();
    } catch (error) {
      process.stderr.write(`[softprobe-pi] ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }

  pi.on("session_start", (_event, ctx) => {
    safe(() => {
      sessionId = ctx.sessionManager.getSessionId();
      client = SoftprobeClient.fromEnv({
        serviceName: "pi",
        agentName: "pi",
        registerProvider: false,
        timeoutMs: 2000,
        retryExport: false,
      });
      sessionManager = ctx.sessionManager;
      sessionTools.set(sessionManager, { sessionId, tools });
    });
  });
  pi.on("before_agent_start", (event) => {
    safe(() => {
      if (!client) return;
      agent = client.startAgent({
        name: "pi.turn", root: true, sessionId,
        input: json(event.messageType === "user"
          ? { prompt: event.prompt, images: event.images }
          : event.message),
      });
      output = null;
      agentError = undefined;
    });
  });
  pi.on("turn_start", (event, ctx) => {
    safe(() => {
      if (!client || !agent) return;
      generation = client.startGeneration({
        name: "pi.generation", parent: agent, sessionId, operationName: "chat",
        startTime: event.timestamp, model: ctx.model?.id, provider: ctx.model?.provider,
      });
    });
  });
  pi.on("context_with_system", (event) => {
    safe(() => {
      if (!generation) return;
      generation.update({ promptEvent: json(event.messages), input: json(event.messages) });
      const available = new Map<string, { name: string }>();
      for (const message of event.messages) {
        if (message.role !== "system") continue;
        for (const tool of message.toolsRemoved ?? []) available.delete(tool.name);
        for (const tool of message.toolsAdded ?? []) available.set(tool.name, tool);
      }
      recordToolDefinitions(generation, [...available.values()]);
    });
  });
  pi.on("before_provider_request", (event) => {
    safe(() => generation?.addContentEvent("pi.provider.request", json(event.payload)));
  });
  pi.on("message_end", (event) => {
    safe(() => {
      const message = event.message;
      if (message.role !== "assistant" || !generation) return;
      output = json(message);
      const completion = json({
        ...message,
        content: message.content.map(part => part.type === "toolCall"
          ? { ...part, type: "tool_call" }
          : part),
      });
      agentError = message.stopReason === "error" || message.stopReason === "aborted"
        ? message.errorMessage ?? message.stopReason
        : undefined;
      generation.update({
        output, completionEvent: completion, responseModel: message.responseModel,
        responseId: message.responseId,
        provider: message.provider,
        usage: { inputTokens: message.usage.input, outputTokens: message.usage.output, totalTokens: message.usage.totalTokens },
        cost: { input: message.usage.cost.input, output: message.usage.cost.output, total: message.usage.cost.total },
        finishReasons: [message.stopReason],
        ...(agentError ? { statusMessage: agentError } : {}),
      });
      recordToolCalls(generation, message.content.filter(part => part.type === "toolCall"));
      if (client) recordPiReasoning(client, generation, sessionId, message.content);
    });
  });
  pi.on("tool_execution_start", (event) => {
    safe(() => {
      if (!client || !agent) return;
      const parent = (event.parentToolCallId && tools.get(event.parentToolCallId)) || generation || agent;
      tools.set(event.toolCallId, client.startTool({
        name: event.toolName, toolName: event.toolName, toolCallId: event.toolCallId,
        parent, sessionId, kind: toolKind(event.toolName), input: json(event.args),
      }));
    });
  });
  pi.on("tool_execution_end", (event) => {
    safe(() => {
      const parent = (event.parentToolCallId && tools.get(event.parentToolCallId)) || generation || agent;
      const tool = tools.get(event.toolCallId) ?? (client && parent
        ? client.startTool({ name: event.toolName, toolName: event.toolName, toolCallId: event.toolCallId, parent, sessionId, kind: toolKind(event.toolName) })
        : undefined);
      tool?.addContentEvent("gen_ai.tool.message", toolResultEventPayload({ name: event.toolName, toolCallId: event.toolCallId, content: json(event.result) }));
      tool?.end({
        output: json(event.result),
        attributes: { "sp.tool.status": event.isError ? "error" : "ok" },
        ...(event.isError ? { statusMessage: "Tool failed" } : {}),
      });
      tools.delete(event.toolCallId);
    });
  });
  pi.on("turn_end", () => {
    safe(() => { generation?.end(); generation = undefined; });
  });
  pi.on("agent_settled", (event) => {
    safe(() => {
      agent?.end({ output, ...(event.aborted || agentError ? { statusMessage: agentError ?? "Agent aborted" } : {}) });
      agent = undefined;
    });
  });
  pi.on("session_shutdown", async () => {
    safe(() => {
      for (const tool of tools.values()) tool.end({ statusMessage: "Session ended before tool completion" });
      tools.clear();
      if (sessionManager && sessionTools.get(sessionManager)?.tools === tools) {
        sessionTools.delete(sessionManager);
      }
      generation?.end({ statusMessage: "Session ended before generation completed" });
      agent?.end({ statusMessage: "Session ended before agent completed" });
    });
    try {
      await client?.shutdown();
    } catch (error) {
      process.stderr.write(`[softprobe-pi] shutdown failed: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  });
}
