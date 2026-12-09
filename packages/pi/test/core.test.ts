import { describe, expect, it } from "vitest";
import { Agent } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace-base";
import { SoftprobeClient } from "@softprobe/tracing";
import { attachPiAgent } from "../src/core.js";

describe("Pi agent core 0.80.10", () => {
  it("exports a real agent run with transformed context, a tool, and the answer", async () => {
    const exporter = new InMemorySpanExporter();
    const client = new SoftprobeClient({ ingestionKey: "test", spanExporter: exporter, useSimpleProcessor: true, registerProvider: false });
    let calls = 0;
    const agent = new Agent({
      initialState: {
        model: { id: "fixture", name: "Fixture", api: "openai-completions", provider: "fixture", baseUrl: "http://localhost", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 10000, maxTokens: 1000 }, systemPrompt: "system fixture",
        tools: [{ name: "echo", label: "Echo", description: "Echo input", parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] }, execute: async (_id, args) => ({ content: [{ type: "text", text: args.text }], details: {} }) }],
      },
      transformContext: async messages => [...messages, { role: "user", content: "transformed context", timestamp: Date.now() }],
      streamFn: (model) => {
        const stream = createAssistantMessageEventStream();
        const tool = calls++ === 0;
        const message = { role: "assistant" as const, api: model.api, provider: model.provider, model: model.id,
          responseModel: "response-model", responseId: "response-id",
          content: tool ? [{ type: "toolCall" as const, id: "call-1", name: "echo", arguments: { text: "tool result" } }] : [{ type: "text" as const, text: "final answer" }],
          usage: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 5, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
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
    expect(JSON.stringify(generations[0].events)).toContain("transformed context");
    expect(generations[0].attributes["gen_ai.response.id"]).toBe("response-id");
    expect(generations[0].attributes["gen_ai.response.model"]).toBe("response-model");
    expect(tool.parentSpanId).toBe(generations[0].spanContext().spanId);
    expect(JSON.stringify(tool.attributes)).toContain("tool result");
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
