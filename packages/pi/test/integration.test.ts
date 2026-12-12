import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace-base";
import { SoftprobeClient } from "@softprobe/tracing";
import softprobePi, { withPiExtensionToolContext } from "../src/index.js";

afterEach(() => vi.restoreAllMocks());

describe("Pi session tracing", () => {
  it("keeps Pi running if tracing cannot initialize", () => {
    vi.spyOn(SoftprobeClient, "fromEnv").mockImplementation(() => { throw new Error("missing credentials"); });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const handlers = new Map<string, Function>();
    softprobePi({ on: (name: string, callback: Function) => handlers.set(name, callback), getAllTools: () => [{ name: "bash", sourceInfo: { source: "builtin" } }] } as never);
    expect(() => handlers.get("session_start")!({}, { sessionManager: { getSessionId: () => "no-key" } })).not.toThrow();
    expect(() => handlers.get("before_agent_start")!({ messageType: "user", prompt: "hello" })).not.toThrow();
    expect(stderr).toHaveBeenCalled();
  });

  it("exports turns, model content, and parallel tool results under one session", async () => {
    const exporter = new InMemorySpanExporter();
    const client = new SoftprobeClient({ ingestionKey: "test", spanExporter: exporter, useSimpleProcessor: true, registerProvider: false });
    vi.spyOn(SoftprobeClient, "fromEnv").mockReturnValue(client);
    const handlers = new Map<string, Function>();
    softprobePi({ on: (name: string, callback: Function) => handlers.set(name, callback), getAllTools: () => [{ name: "bash", sourceInfo: { source: "builtin" } }] } as never);
    const send = (name: string, event: object = {}, context: object = {}) => handlers.get(name)!(event, context);
    const sessionManager = { getSessionId: () => "pi-session-1" } as Parameters<typeof withPiExtensionToolContext>[0];
    send("session_start", {}, { sessionManager });
    send("before_agent_start", { messageType: "user", prompt: "say hello" });
    send("turn_start", { timestamp: Date.now() }, { model: { id: "test-model", provider: "test" } });
    send("context_with_system", { messages: [{ role: "user", content: "say hello" }] });
    send("message_end", { message: { role: "assistant", content: [{ type: "text", text: "hello" }], model: "test-model", provider: "test", usage: { input: 2, output: 3, totalTokens: 5, cost: { input: 0, output: 0, total: 0 } }, stopReason: "toolUse" } });
    send("tool_execution_start", { toolCallId: "a", toolName: "bash", args: { command: "echo hello" } });
    send("tool_execution_start", { toolCallId: "b", toolName: "read", args: { path: "hello.txt" } });
    const outbound = new Map(["a", "b"].map(callId => [
      callId, withPiExtensionToolContext(sessionManager, callId, inject => inject({ tracestate: "vendor=retained" })),
    ]));
    expect(withPiExtensionToolContext({ ...sessionManager }, "a", inject => inject())).toEqual({});
    send("tool_execution_end", { toolCallId: "b", result: "read result", isError: false });
    send("tool_execution_end", { toolCallId: "a", result: "hello", isError: false });
    send("tool_execution_end", { toolCallId: "missing", toolName: "unknown", result: "unknown tool", isError: true });
    send("turn_end");
    send("agent_settled", { aborted: false });
    await client.forceFlush();
    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(5);
    const agent = spans.find(span => span.name === "pi.turn")!;
    const generation = spans.find(span => span.name === "pi.generation")!;
    expect(agent.attributes["sp.session.id"]).toBe("pi-session-1");
    expect(generation.parentSpanId).toBe(agent.spanContext().spanId);
    expect(generation.attributes["gen_ai.usage.total_tokens"]).toBe(5);
    expect(generation.attributes["gen_ai.response.model"]).toBeUndefined();
    expect(JSON.stringify(generation.events)).toContain("say hello");
    expect(JSON.stringify(generation.events)).toContain("hello");
    for (const tool of spans.filter(span => span.attributes["sp.observation.type"] === "tool")) {
      expect(tool.parentSpanId).toBe(generation.spanContext().spanId);
      expect(tool.attributes["sp.session.id"]).toBe("pi-session-1");
      expect(tool.attributes["sp.output"]).toBeDefined();
      const headers = outbound.get(String(tool.attributes["gen_ai.tool.call.id"]));
      if (headers) {
        const { traceId, spanId } = tool.spanContext();
        expect(headers).toMatchObject({
          traceparent: `00-${traceId}-${spanId}-01`,
          tracestate: `sp=tid:${traceId};sid:${spanId},vendor=retained`,
          baggage: "sp.session.id=pi-session-1",
        });
      }
    }
    const failedTool = spans.find(span => span.attributes["gen_ai.tool.call.id"] === "missing");
    expect(failedTool?.status.code).toBe(2);
    expect(failedTool?.attributes["sp.tool.status"]).toBe("error");
    expect(withPiExtensionToolContext(sessionManager, "a", inject => inject())).toEqual({});
    await send("session_shutdown");
  });
});
