import { describe, expect, it } from "vitest";
import { Agent } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace-base";
import { SoftprobeClient } from "@softprobe/tracing";
import { attachPiAgent, withPiToolContext } from "../src/core.js";

describe("Pi agent core 0.80.10", () => {
  it("exports a real agent run with transformed context, a tool, and the answer", async () => {
    const exporter = new InMemorySpanExporter();
    const client = new SoftprobeClient({ ingestionKey: "test", spanExporter: exporter, useSimpleProcessor: true, registerProvider: false });
    let calls = 0;
    const headersByCallId = new Map<string, Record<string, string>>();
    function recordOutboundHeaders(toolCallId: string) {
      withPiToolContext(agent, toolCallId, injectHeaders => {
        headersByCallId.set(toolCallId, injectHeaders({
          "content-type": "application/json",
          tracestate: "vendor=retained",
          baggage: "tenant=travel",
        }));
      });
    }
    const agent = new Agent({
      initialState: {
        model: { id: "fixture", name: "Fixture", api: "openai-completions", provider: "fixture", baseUrl: "http://localhost", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 10000, maxTokens: 1000 }, systemPrompt: "system fixture",
        tools: [{ name: "echo", label: "Echo", description: "Echo input", parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] }, execute: async (id, args) => { recordOutboundHeaders(id); await new Promise(resolve => setTimeout(resolve, 30)); return { content: [{ type: "text", text: `result: ${args.text}` }], details: {} }; } }, { name: "fail", label: "Fail", description: "Fail safely", parameters: { type: "object", properties: {} }, execute: async (id) => { recordOutboundHeaders(id); throw new Error("fixture tool failure"); } }],
      },
      transformContext: async messages => [...messages, { role: "user", content: "transformed context", timestamp: Date.now() }],
      streamFn: (model) => {
        const stream = createAssistantMessageEventStream();
        const tool = calls++ === 0;
        const message = { role: "assistant" as const, api: model.api, provider: model.provider, model: model.id,
          responseModel: "response-model", responseId: "response-id",
          content: tool ? [{ type: "thinking" as const, thinking: "fixture reasoning" }, { type: "toolCall" as const, id: "call-1", name: "echo", arguments: { text: "tool argument" } }, { type: "toolCall" as const, id: "call-2", name: "fail", arguments: {} }] : [{ type: "text" as const, text: "final answer" }],
          usage: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 5, cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 } },
          stopReason: tool ? "toolUse" as const : "stop" as const, timestamp: Date.now() };
        queueMicrotask(() => { stream.push({ type: "start", partial: message }); stream.push({ type: "done", reason: message.stopReason, message }); stream.end(); });
        return stream;
      },
    });
    const original = agent.streamFn;
    const tracing = attachPiAgent(agent, { client, sessionId: "session-1" });
    await agent.prompt("hello core");
    await client.forceFlush();
    const spans = exporter.getFinishedSpans();
    const root = spans.find(span => span.name === "pi.turn")!;
    const generations = spans.filter(span => span.name === "pi.generation");
    const tool = spans.find(span => span.attributes["gen_ai.tool.call.id"] === "call-1")!;
    expect(root.attributes["sp.session.id"]).toBe("session-1");
    expect(JSON.stringify(root.attributes)).toContain("hello core");
    expect(JSON.stringify(root.attributes)).toContain("final answer");
    expect(generations).toHaveLength(2);
    expect(generations.every(span => span.parentSpanId === root.spanContext().spanId)).toBe(true);
    const promptEvent = generations[0].events.find(event => event.name === "gen_ai.content.prompt");
    const completionEvent = generations[0].events.find(event => event.name === "gen_ai.content.completion");
    expect(JSON.stringify(promptEvent)).toContain("transformed context");
    expect(JSON.stringify(promptEvent)).toContain("system fixture");
    expect(JSON.stringify(completionEvent)).toContain("fixture reasoning");
    expect(JSON.stringify(completionEvent)).toContain("tool argument");
    expect(JSON.stringify(generations[0].attributes["sp.input"])).toContain("system fixture");
    expect(JSON.stringify(generations[0].attributes["sp.output"])).toContain("fixture reasoning");
    const reasoning = spans.filter(span => span.name === "pi.generation.reasoning");
    expect(reasoning).toHaveLength(1);
    expect(reasoning[0].attributes["sp.output"]).toContain("fixture reasoning");
    expect(reasoning[0].attributes["sp.session.id"]).toBe("session-1");
    expect(reasoning[0].parentSpanId).toBe(generations[0].spanContext().spanId);

    expect(generations[0].attributes["gen_ai.response.id"]).toBe("response-id");
    expect(generations[0].attributes["gen_ai.response.model"]).toBe("response-model");
    expect(tool.parentSpanId).toBe(generations[0].spanContext().spanId);
    expect(JSON.parse(String(tool.attributes["sp.input"]))).toEqual({ text: "tool argument" });
    expect(JSON.stringify(tool.attributes["sp.output"])).toContain("result: tool argument");
    expect(tool.attributes["gen_ai.tool.name"]).toBe("echo");
    expect(tool.attributes["sp.tool.status"]).toBe("ok");
    expect(tool.attributes["sp.tool.kind"]).toBe("function");
    expect(JSON.stringify(tool.events)).toContain("result: tool argument");
    const attributes = generations[0].attributes;
    expect(attributes["gen_ai.operation.name"]).toBe("chat");
    expect(attributes["gen_ai.request.model"]).toBe("fixture");
    expect(attributes["gen_ai.provider.name"]).toBe("fixture");
    expect(attributes["gen_ai.usage.input_tokens"]).toBe(3);
    expect(attributes["gen_ai.usage.output_tokens"]).toBe(2);
    expect(attributes["gen_ai.usage.total_tokens"]).toBe(5);
    expect(attributes["sp.cost.input"]).toBe(0.01);
    expect(attributes["sp.cost.output"]).toBe(0.02);
    expect(attributes["sp.cost.total"]).toBe(0.03);
    expect(attributes["gen_ai.response.finish_reasons"]).toEqual(["toolUse"]);
    expect(attributes["sp.tool.available_names"]).toEqual(["echo", "fail"]);
    expect(attributes["sp.tool.available_count"]).toBe(2);
    expect(attributes["sp.tool.call_names"]).toEqual(["echo", "fail"]);
    expect(attributes["sp.tool.call_ids"]).toEqual(["call-1", "call-2"]);
    expect(attributes["sp.tool.call_count"]).toBe(2);
    const failedTool = spans.find(span => span.attributes["gen_ai.tool.call.id"] === "call-2")!;
    expect(failedTool.parentSpanId).toBe(generations[0].spanContext().spanId);
    for (const [id, exportedTool] of [["call-1", tool], ["call-2", failedTool]] as const) {
      const { traceId, spanId } = exportedTool.spanContext();
      const headers = headersByCallId.get(id);
      expect(headers).toMatchObject({
        "content-type": "application/json",
        traceparent: `00-${traceId}-${spanId}-01`,
        tracestate: `sp=tid:${traceId};sid:${spanId},vendor=retained`,
      });
      expect(headers?.baggage?.split(",").sort()).toEqual(["sp.session.id=session-1", "tenant=travel"]);
      expect(spans.filter(span => span.attributes["gen_ai.tool.call.id"] === id)).toHaveLength(1);
      expect(withPiToolContext(agent, id, injectHeaders => injectHeaders({ "content-type": "application/json" })))
        .toEqual({ "content-type": "application/json" });
    }
    expect(failedTool.attributes["sp.tool.status"]).toBe("error");
    expect(failedTool.status.code).toBe(2);
    expect(JSON.stringify(failedTool.attributes["sp.output"])).toContain("fixture tool failure");
    expect(JSON.stringify(generations[0].events)).toContain("fixture reasoning");
    expect(JSON.stringify(generations[0].events)).toContain("tool argument");
    expect(JSON.stringify(generations[1].events)).toContain("final answer");
    expect(generations[0].status.code).toBe(1);
    expect(root.status.code).toBe(1);
    expect(tool.duration[0] * 1e3 + tool.duration[1] / 1e6).toBeGreaterThanOrEqual(25);
    const toNs = (time: [number, number]) => BigInt(time[0]) * 1_000_000_000n + BigInt(time[1]);
    expect(toNs(generations[0].endTime)).toBeLessThanOrEqual(toNs(tool.startTime));
    expect(toNs(root.endTime)).toBeGreaterThanOrEqual(toNs(tool.endTime));
    expect(spans.every(span => toNs(span.endTime) >= toNs(span.startTime))).toBe(true);
    expect(root.attributes["sp.observation.type"]).toBe("agent");
    expect(generations.every(span => span.attributes["sp.observation.type"] === "generation")).toBe(true);
    expect(tool.attributes["sp.observation.type"]).toBe("tool");
    expect(spans.every(span => span.spanContext().traceId === root.spanContext().traceId)).toBe(true);
    expect(spans.every(span => span.attributes["gen_ai.conversation.id"] === "session-1")).toBe(true);
    tracing.detach();
    expect(agent.streamFn).toBe(original);
    await client.shutdown();
  });

  it("preserves the stream function and reports model failures", async () => {
    const exporter = new InMemorySpanExporter();
    const client = new SoftprobeClient({ ingestionKey: "test", spanExporter: exporter, useSimpleProcessor: true, registerProvider: false });
    const agent = new Agent({ initialState: { model: { id: "fixture", name: "Fixture", api: "openai-completions", provider: "fixture", baseUrl: "http://localhost", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 10000, maxTokens: 1000 } },
      streamFn: () => { throw new Error("provider failed"); } });
    const original = agent.streamFn;
    const tracing = attachPiAgent(agent, { client, sessionId: "failure-session" });
    expect(() => attachPiAgent(agent, { client, sessionId: "failure-session" })).toThrow(/already/);
    await agent.prompt("fail");
    await client.forceFlush();
    const spans = exporter.getFinishedSpans();
    expect(spans.find(span => span.name === "pi.turn")?.status.code).toBe(2);
    expect(spans.find(span => span.name === "pi.generation")?.status.code).toBe(2);
    tracing.detach();
    tracing.detach();
    expect(agent.streamFn).toBe(original);
    const again = attachPiAgent(agent, { client, sessionId: "failure-session" });
    again.detach();
    await client.shutdown();
  });

});
