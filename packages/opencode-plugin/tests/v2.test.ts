import { InMemorySpanExporter } from "@opentelemetry/sdk-trace-base";
import { SoftprobeClient } from "@softprobe/tracing";
import { expect, it, vi } from "vitest";
import { injectOpenCodeToolHeaders, observeOpenCodeV2 } from "../src/v2.js";

async function openFixture(sessionID: string, captureContent = true) {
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
  const cleanup = await observeOpenCodeV2(ctx, client, { captureContent });
  const invoke = (name: string, event: object) => hooks.get(name)!({ sessionID, ...event });
  const send = (type: string, data: object = {}, id?: string) =>
    emit({ id, type, created: Date.now(), data: { sessionID, ...data } });
  return { exporter, cleanup, invoke, send };
}

const model = { id: "fixture", providerID: "fixture" };
const tokens = { input: 4, output: 2, reasoning: 0, cache: { read: 0, write: 0 } };

it("keeps each OpenCode V2 tool and reasoning event under its exact generation", async () => {
  const sessionID = "travel";
  const { exporter, cleanup, invoke, send: emit } = await openFixture(sessionID);
  const send = (type: string, assistantMessageID: string, data: object = {}) =>
    emit(type, { assistantMessageID, ...data });
  try {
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
    emit("session.execution.succeeded");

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

it.each([true, false])("keeps one root session and honors the capture policy (%s)", async (captureContent) => {
  const sessionID = "spcode-parent";
  const childID = "spcode-child";
  const { exporter, cleanup, invoke, send } = await openFixture(sessionID, captureContent);
  const input = { text: "synthetic-parent-prompt" };
  const tool = { messageID: "parent-reply", id: "delegate", tool: "subagent", input: { task: "synthetic-tool-input" } };
  const child = { sessionID: childID, assistantMessageID: "child-reply" };
  try {
    invoke("prompt", { messageID: "parent-prompt", prompt: input });
    invoke("context", { model, system: [], messages: [input], tools: { subagent: {} } });
    invoke("execute.before", tool);
    send("session.created", { sessionID: childID, parentID: sessionID }, "created");
    send("session.tool.progress", { id: tool.id, metadata: { sessionID: childID } }, "dispatch");
    invoke("prompt", { sessionID: childID, messageID: "child-prompt", prompt: { text: "synthetic-child-prompt" } });
    invoke("context", { sessionID: childID, model, system: [], messages: [], tools: {} });
    send("session.reasoning.ended", { ...child, text: "synthetic-reasoning" }, "reasoning");
    send("session.reasoning.ended", { ...child, text: "synthetic-reasoning" }, "reasoning");
    send("session.text.ended", { ...child, text: "synthetic-child-reply" }, "child-text");
    send("session.step.ended", { ...child, finish: "stop", tokens, cost: 0 }, "child-step");
    send("session.execution.succeeded", { sessionID: childID }, "child-completed");

    invoke("execute.after", { ...tool, status: "completed", result: { content: "synthetic-tool-output" } });
    expect(injectOpenCodeToolHeaders({ sessionID, id: tool.id })).toEqual({});
    invoke("execute.before", tool);
    send("session.step.ended", { assistantMessageID: tool.messageID, finish: "stop", tokens, cost: 0 });
    send("session.execution.succeeded");
    await vi.waitFor(() => expect(exporter.getFinishedSpans()).toHaveLength(6));
    const spans = exporter.getFinishedSpans();
    const root = spans.find(span => span.attributes["sp.metadata.messageID"] === "parent-prompt")!;
    const childTurn = spans.find(span => span.attributes["sp.metadata.messageID"] === "child-prompt")!;
    const delegation = spans.find(span => span.name === "subagent")!;
    expect(childTurn.parentSpanId).toBe(delegation.spanContext().spanId);
    expect(spans.map(span => span.attributes["sp.session.id"])).toEqual(Array(6).fill(sessionID));
    expect(spans.map(span => span.spanContext().traceId)).toEqual(Array(6).fill(root.spanContext().traceId));
    const exported = JSON.stringify(spans.map(span => [span.attributes, span.events]));
    for (const marker of ["synthetic-parent-prompt", "synthetic-child-prompt", "synthetic-reasoning", "synthetic-child-reply", "synthetic-tool-input", "synthetic-tool-output"]) {
      expect(exported.includes(marker)).toBe(captureContent);
    }
  } finally {
    await cleanup();
  }
});

it("keeps a retry in its turn and releases that turn when execution fails", async () => {
  const sessionID = "travel-retry";
  const { exporter, cleanup, invoke, send } = await openFixture(sessionID);
  const firstError = { type: "provider.transport", message: "Stream interrupted after output" };
  const terminalError = { type: "provider.invalid-request", message: "Invalid provider request" };
  try {
    invoke("prompt", { messageID: "user-1", prompt: { text: "First trip" } });
    invoke("context", { model, system: [], messages: [], tools: {} });
    send("session.step.failed", { assistantMessageID: "assistant-1", error: firstError });
    await vi.waitFor(() => expect(exporter.getFinishedSpans().map(span => span.name)).toEqual(["opencode.generation"]));

    // OpenCode retries a partially emitted step with a fresh assistant message ID.
    invoke("context", { model, system: [], messages: [], tools: {} });
    send("session.step.failed", { assistantMessageID: "assistant-2", error: terminalError });
    send("session.execution.failed", { error: terminalError });
    await vi.waitFor(() => expect(exporter.getFinishedSpans()).toHaveLength(3));

    invoke("prompt", { messageID: "user-2", prompt: { text: "Search again" } });
    invoke("context", { model, system: [], messages: [{ role: "user", content: "Paris" }], tools: {} });
    invoke("execute.before", { messageID: "assistant-3", id: "new-search", tool: "travel", input: { stage: "search" } });
    expect(injectOpenCodeToolHeaders({ sessionID, id: "new-search" }).traceparent).toBeDefined();
    invoke("execute.after", { messageID: "assistant-3", id: "new-search", tool: "travel", status: "completed", result: { content: "Found flights" } });
    send("session.text.ended", { assistantMessageID: "assistant-3", text: "Found flights" });
    send("session.step.ended", { assistantMessageID: "assistant-3", finish: "stop", tokens, cost: 0 });
    send("session.execution.succeeded");

    await vi.waitFor(() => expect(exporter.getFinishedSpans()).toHaveLength(6));
    const spans = exporter.getFinishedSpans();
    const [firstStep, retryStep, failedTurn, tool, secondStep, secondTurn] = spans;
    expect(failedTurn.status.message).toBe("Session execution failed");
    expect(failedTurn.attributes["sp.output"]).toContain("Invalid provider request");
    expect(firstStep.status.message).toBe("Model call failed");
    expect(firstStep.parentSpanId).toBe(failedTurn.spanContext().spanId);
    expect(retryStep.parentSpanId).toBe(failedTurn.spanContext().spanId);
    expect(secondTurn.attributes["sp.input"]).toContain("Search again");
    expect(secondTurn.attributes["sp.output"]).toContain("Found flights");
    expect(secondTurn.spanContext().traceId).not.toBe(failedTurn.spanContext().traceId);
    expect(secondStep.parentSpanId).toBe(secondTurn.spanContext().spanId);
    expect(tool.parentSpanId).toBe(secondStep.spanContext().spanId);
  } finally {
    await cleanup();
  }
});
