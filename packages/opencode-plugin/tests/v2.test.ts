import { InMemorySpanExporter } from "@opentelemetry/sdk-trace-base";
import { SoftprobeClient } from "@softprobe/tracing";
import { expect, it, vi } from "vitest";
import { injectOpenCodeToolHeaders, observeOpenCodeV2 } from "../src/v2.js";

it("keeps each OpenCode V2 tool and reasoning event under its exact generation", async () => {
  const exporter = new InMemorySpanExporter();
  const client = new SoftprobeClient({
    ingestionKey: "fixture", spanExporter: exporter, useSimpleProcessor: true, registerProvider: false,
  });
  const hooks = new Map<string, (event: unknown) => void>();
  const hook = async (name: string, callback: (event: unknown) => void) => { hooks.set(name, callback); };
  let emit!: (event: unknown) => void;
  const ctx = {
    event: {
      subscribe: ({ signal }: { signal: AbortSignal }) => new ReadableStream({
        start(controller) {
          emit = event => controller.enqueue(event);
          signal.addEventListener("abort", () => controller.close(), { once: true });
        },
      }),
    },
    session: { hook },
    tool: { hook },
  } as unknown as Parameters<typeof observeOpenCodeV2>[0];
  const cleanup = await observeOpenCodeV2(ctx, client);
  try {
    const sessionID = "travel";
    const invoke = (name: string, event: object) => hooks.get(name)!({ sessionID, ...event });
    const send = (type: string, messageID: string, data: object = {}) =>
      emit({ type, created: Date.now(), data: { sessionID, assistantMessageID: messageID, ...data } });
    const model = { id: "fixture", providerID: "fixture" };
    const tokens = { input: 4, output: 2, reasoning: 0, cache: { read: 0, write: 0 } };
    invoke("prompt", { messageID: "user", prompt: { text: "Search and book a flight" } });
    invoke("context", { model, system: [], messages: [{ role: "user", content: "Search LHR to CDG" }], tools: {} });

    const headers = new Map<string, Record<string, string>>();
    for (const [id, stage] of [["call-1", "search"], ["call-2", "search"], ["call-3", "book"]]) {
      const messageID = stage;
      invoke("execute.before", { messageID, id, tool: "travel", input: { stage } });
      headers.set(id, injectOpenCodeToolHeaders({ sessionID, id }, { tracestate: "vendor=retained" }));
      expect(injectOpenCodeToolHeaders({ sessionID: "other", id })).toEqual({});
      invoke("execute.after", { messageID, id, tool: "travel", status: "completed", result: { content: stage } });
      expect(injectOpenCodeToolHeaders({ sessionID, id })).toEqual({});
      if (id === "call-2") {
        // The next context hook can arrive before the previous step-ended event.
        invoke("context", { model, system: [], messages: [{ role: "user", content: "Book the result" }], tools: {} });
        send("session.reasoning.ended", stage, { text: "Choose a flight" });
        send("session.step.ended", stage, { finish: "tool-calls", tokens, cost: 0 });
      }
    }
    send("session.reasoning.ended", "book", { text: "Book the selected flight" });
    send("session.text.ended", "book", { text: "Booked" });
    send("session.step.ended", "book", { finish: "stop", tokens, cost: 0 });

    await vi.waitFor(() => expect(exporter.getFinishedSpans()).toHaveLength(8));
    const spans = exporter.getFinishedSpans();
    for (const stage of ["search", "book"]) {
      const generation = spans.find(span => span.name === "opencode.generation" &&
        span.attributes["sp.metadata.messageID"] === stage)!;
      expect(generation.attributes["sp.input"]).toContain(stage === "search" ? "Search LHR" : "Book the result");
      expect(generation.attributes["sp.output"]).toContain(stage === "search" ? "call-1" : "call-3");
      const reasoning = spans.find(span => span.name === "opencode.generation.reasoning" &&
        span.attributes["sp.metadata.messageID"] === stage)!;
      expect(reasoning.parentSpanId).toBe(generation.spanContext().spanId);
      const tools = spans.filter(span => span.name === "travel" && span.parentSpanId === generation.spanContext().spanId);
      expect(tools).toHaveLength(stage === "search" ? 2 : 1);
      for (const tool of tools) {
        const { traceId, spanId } = tool.spanContext();
        expect(headers.get(String(tool.attributes["gen_ai.tool.call.id"]))).toMatchObject({
          traceparent: `00-${traceId}-${spanId}-01`,
          tracestate: `sp=tid:${traceId};sid:${spanId},vendor=retained`,
          baggage: "sp.session.id=travel",
        });
      }
    }
  } finally {
    await cleanup();
  }
});
