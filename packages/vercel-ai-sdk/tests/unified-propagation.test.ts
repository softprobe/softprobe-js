import diagnosticsChannel from "node:diagnostics_channel";
import http from "node:http";
import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, describe, expect, it } from "vitest";
import {
  DiagLogLevel,
  ROOT_CONTEXT,
  context,
  diag,
  propagation,
  trace,
  type Context,
  type ContextManager,
} from "@opentelemetry/api";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import {
  SoftprobeClient,
  createSoftprobePropagator,
  withAttributes,
  withExtractedHeaders,
} from "@softprobe/tracing";
import {
  initVercelAiTelemetry,
  installIncomingHttpContextPropagation,
} from "../src/integration.js";

class TestAlsContextManager implements ContextManager {
  private readonly als = new AsyncLocalStorage<Context>();
  active(): Context {
    return this.als.getStore() ?? ROOT_CONTEXT;
  }
  with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(
    ctx: Context,
    fn: F,
    thisArg?: ThisParameterType<F>,
    ...args: A
  ): ReturnType<F> {
    return this.als.run(ctx, () => Reflect.apply(fn, thisArg, args));
  }
  bind<T>(ctx: Context, target: T): T {
    if (typeof target !== "function") return target;
    return ((...args: unknown[]) =>
      this.with(ctx, target as (...inner: unknown[]) => unknown, undefined, ...args)) as unknown as T;
  }
  enable(): this {
    return this;
  }
  disable(): this {
    this.als.disable();
    return this;
  }
}

function resetGlobalOtel(): void {
  trace.disable();
  context.disable();
  propagation.disable();
}

describe("vercel-ai-sdk outbound propagation non-overwrite & baggage/replay passthrough", () => {
  afterEach(() => {
    resetGlobalOtel();
  });

  it("uses the active Vercel tool span as the outbound parent inside an inbound browser request", async () => {
    context.setGlobalContextManager(new TestAlsContextManager());
    const exporter = new InMemorySpanExporter();
    const telemetry = initVercelAiTelemetry({
      ingestionKey: "spk_test_vercel_tool",
      spanExporter: exporter,
      useSimpleProcessor: true,
    });
    let downstreamParent: string | undefined;
    const downstream = http.createServer((req, res) => {
      downstreamParent = req.headers.traceparent;
      res.end("ok");
    });
    await new Promise<void>((resolve) => downstream.listen(0, "127.0.0.1", resolve));
    const address = downstream.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const browserTraceId = "0123456789abcdef0123456789abcdef";
    const browserParent = `00-${browserTraceId}-0123456789abcdef-01`;
    try {
      await withExtractedHeaders({ traceparent: browserParent }, async () => {
        const tool = telemetry.tracer!.startSpan("execute_tool travel_search");
        try {
          const toolContext = trace.setSpan(context.active(), tool);
          await context.with(toolContext, () => telemetry.executeTool({
            callId: "turn",
            toolCallId: "search",
            execute: async () => {
              const response = await fetch(`http://127.0.0.1:${port}/api/flights/search`);
              await response.text();
            },
          }));
          expect(downstreamParent).toBe(`00-${browserTraceId}-${tool.spanContext().spanId}-01`);
        } finally {
          tool.end();
        }
      });
    } finally {
      await new Promise<void>((resolve) => downstream.close(() => resolve()));
      await telemetry.shutdown();
    }
  });

  it("fetch and http.request (object + flat string[] + Request bodyless/stream) preserve existing traceparent without mutating reusable Request objects", async () => {
    resetGlobalOtel();
    const received: Array<{
      path: string;
      traceparent?: string;
      tracestate?: string;
      baggage?: string;
      replaySig?: string;
    }> = [];

    const downstream = http.createServer((req, res) => {
      received.push({
        path: req.url ?? "",
        traceparent:
          typeof req.headers.traceparent === "string"
            ? req.headers.traceparent
            : undefined,
        tracestate:
          typeof req.headers.tracestate === "string"
            ? req.headers.tracestate
            : undefined,
        baggage:
          typeof req.headers.baggage === "string"
            ? req.headers.baggage
            : undefined,
        replaySig:
          typeof req.headers["x-sp-replay-sig"] === "string"
            ? req.headers["x-sp-replay-sig"]
            : undefined,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok":true}');
    });

    await new Promise<void>((resolve) =>
      downstream.listen(0, "127.0.0.1", resolve),
    );
    const addr = downstream.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    const exporter = new InMemorySpanExporter();
    const client = new SoftprobeClient({
      ingestionKey: "spk_test_vercel_outbound",
      spanExporter: exporter,
      useSimpleProcessor: true,
    });
    installIncomingHttpContextPropagation();

    const customerTraceparent =
      "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01";
    const replaySig = "v1.k1.1900000000.sig_abc";

    try {
      // 0. No-context path: fetch & malformed /sessions/%2Z URI must NOT throw or inject headers.
      await fetch(`http://127.0.0.1:${port}/no-context`, { method: "GET" });
      const malformedRes = await fetch(
        `http://127.0.0.1:${port}/sessions/%2Z/messages`,
        { method: "GET" },
      );
      expect(malformedRes.status).toBe(200);
      expect(received).toHaveLength(2);
      expect(received[0]!.traceparent).toBeUndefined();
      expect(received[0]!.tracestate).toBeUndefined();
      expect(received[0]!.baggage).toBeUndefined();
      expect(received[0]!.replaySig).toBeUndefined();
      received.length = 0;

      // Reusable bodyless Request constant must NOT be mutated by patchedFetch.
      const reusableReq = new Request(`http://127.0.0.1:${port}/reusable-req`, {
        method: "GET",
      });

      await withExtractedHeaders(
        {
          traceparent: customerTraceparent,
          tracestate:
            "dd=s:1,sp=mode:full-replay;tid:4bf92f3577b34da6a3ce929d0e0e4736;rid:replay-77;sg:seg-1;fl:1;dp:1",
          "X-SP-Replay-Sig": replaySig,
        },
        async () => {
          await withAttributes({ sessionId: "ses_keep_baggage" }, async () => {
            await client.withObservation({ name: "ai.turn" }, async (obs) => {
              // 1. fetch with pre-existing customer traceparent
              await fetch(`http://127.0.0.1:${port}/from-fetch`, {
                method: "POST",
                headers: {
                  traceparent: customerTraceparent,
                  baggage: "tenant=acme",
                },
                body: "{}",
              });

              // 2. http.request with object headers + pre-existing customer traceparent
              await new Promise<void>((resolve, reject) => {
                const req = http.request(
                  `http://127.0.0.1:${port}/from-http-obj`,
                  {
                    method: "POST",
                    headers: {
                      traceparent: customerTraceparent,
                      baggage: "tenant=acme",
                    },
                  },
                  (resp) => {
                    resp.resume();
                    resp.on("end", () => resolve());
                  },
                );
                req.on("error", reject);
                req.end("{}");
              });

              // 3. http.request with raw flat string[] array headers (includes Host per HTTP/1.1)
              await new Promise<void>((resolve, reject) => {
                const req = http.request(
                  `http://127.0.0.1:${port}/from-http-array`,
                  {
                    method: "POST",
                    headers: [
                      "Host",
                      `127.0.0.1:${port}`,
                      "traceparent",
                      customerTraceparent,
                      "baggage",
                      "tenant=acme",
                    ] as unknown as http.OutgoingHttpHeaders,
                  },
                  (resp) => {
                    resp.resume();
                    resp.on("end", () => resolve());
                  },
                );
                req.on("error", reject);
                req.end("{}");
              });

              // 4. fetch(new Request(...)) with ReadableStream body and no init
              const stream = new ReadableStream({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode('{"stream":true}'));
                  controller.close();
                },
              });
              const streamReq = new Request(
                `http://127.0.0.1:${port}/from-fetch-stream`,
                {
                  method: "POST",
                  headers: {
                    traceparent: customerTraceparent,
                    baggage: "tenant=acme",
                  },
                  body: stream,
                  duplex: "half",
                } as RequestInit,
              );
              const streamRes = await fetch(streamReq);
              expect(streamRes.status).toBe(200);

              expect(received).toHaveLength(4);
              for (const call of received) {
                expect(call.traceparent).toBe(customerTraceparent);
                expect(call.baggage).toContain("tenant=acme");
                expect(call.baggage).toContain("sp.session.id=ses_keep_baggage");
                expect(call.tracestate?.startsWith("sp=")).toBe(true);
                expect(call.tracestate).toContain(`sid:${obs.spanId}`);
                expect(call.tracestate).toContain("mode:full-replay");
                expect(call.tracestate).toContain("rid:replay-77");
                expect(call.tracestate).toContain("sg:seg-1");
                expect(call.tracestate).toContain("dd=s:1");
                expect(call.replaySig).toBe(replaySig);
              }

              // 5. Reusable bodyless Request is never mutated!
              await fetch(reusableReq);
              expect(reusableReq.headers.get("traceparent")).toBeNull();
              expect(reusableReq.headers.get("tracestate")).toBeNull();
              expect(reusableReq.headers.get("x-sp-replay-sig")).toBeNull();
            });
          });
        },
      );
    } finally {
      await new Promise<void>((resolve) => downstream.close(() => resolve()));
      await client.shutdown();
    }
  });

  it("detects undici instrumentation via diagnostics_channel and wrapped global propagator to avoid both missing and duplicate headers", async () => {
    resetGlobalOtel();
    const received: Array<{
      path: string;
      traceparent?: string;
      tracestate?: string;
      baggage?: string;
      replaySig?: string;
    }> = [];
    const downstream = http.createServer((req, res) => {
      received.push({
        path: req.url ?? "",
        traceparent:
          typeof req.headers.traceparent === "string"
            ? req.headers.traceparent
            : undefined,
        tracestate:
          typeof req.headers.tracestate === "string"
            ? req.headers.tracestate
            : undefined,
        baggage:
          typeof req.headers.baggage === "string"
            ? req.headers.baggage
            : undefined,
        replaySig:
          typeof req.headers["x-sp-replay-sig"] === "string"
            ? req.headers["x-sp-replay-sig"]
            : undefined,
      });
      res.writeHead(200);
      res.end("ok");
    });
    await new Promise<void>((resolve) =>
      downstream.listen(0, "127.0.0.1", resolve),
    );
    const addr = downstream.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    const customerExporter = new InMemorySpanExporter();
    const customerProvider = new NodeTracerProvider();
    customerProvider.addSpanProcessor(new SimpleSpanProcessor(customerExporter));
    customerProvider.register({
      contextManager: new TestAlsContextManager().enable(),
    });

    installIncomingHttpContextPropagation();
    const custTracer = trace.getTracer("customer-app");
    const fakeUndiciSubscriber = (): void => {};
    let customerShutDown = false;

    try {
      // Case B: Foreign customer OTel WITH active span, but NO undici subscriber ->
      // Softprobe MUST still inject traceparent (never emit tracestate without traceparent!).
      await custTracer.startActiveSpan("cust.req", async (custSpan) => {
        await withAttributes({ sessionId: "ses_no_undici" }, async () => {
          await fetch(`http://127.0.0.1:${port}/no-undici`, { method: "GET" });
        });
        custSpan.end();
      });

      expect(received).toHaveLength(1);
      expect(received[0]!.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/);
      expect(received[0]!.tracestate?.startsWith("sp=")).toBe(true);
      expect(received[0]!.baggage).toContain("sp.session.id=ses_no_undici");

      // Case A: Foreign customer OTel + undici:request:create subscriber WITHOUT an active customer span
      // (e.g. timer/queue) -> Softprobe omits traceparent so undici never appends a duplicate line,
      // while still merging tracestate(sp=), baggage, and X-SP-Replay-Sig.
      received.length = 0;
      diagnosticsChannel.subscribe("undici:request:create", fakeUndiciSubscriber);
      await withExtractedHeaders(
        {
          traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
          tracestate: "sp=mode:replay;tid:4bf92f3577b34da6a3ce929d0e0e4736;rid:r-undici",
          "X-SP-Replay-Sig": "v1.k1.1900000000.sig_undici",
        },
        async () => {
          await withAttributes({ sessionId: "ses_with_undici" }, async () => {
            await fetch(`http://127.0.0.1:${port}/with-undici`, { method: "GET" });
          });
        },
      );
      expect(received).toHaveLength(1);
      expect(received[0]!.traceparent).toBeUndefined();
      expect(received[0]!.tracestate?.startsWith("sp=")).toBe(true);
      expect(received[0]!.baggage).toContain("sp.session.id=ses_with_undici");
      expect(received[0]!.replaySig).toBe("v1.k1.1900000000.sig_undici");

      // Case C: Foreign customer OTel + undici subscriber + Softprobe-wrapped global propagator ->
      // patchedFetch bypasses all 4 headers so the wrapped propagator injects each header cleanly ONCE.
      received.length = 0;
      propagation.disable();
      propagation.setGlobalPropagator(createSoftprobePropagator());
      await withExtractedHeaders(
        {
          traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
          tracestate: "sp=mode:replay;tid:4bf92f3577b34da6a3ce929d0e0e4736;rid:r-wrapped",
          "X-SP-Replay-Sig": "v1.k1.1900000000.sig_wrapped",
        },
        async () => {
          await fetch(`http://127.0.0.1:${port}/with-wrapped-prop`, { method: "GET" });
        },
      );
      expect(received).toHaveLength(1);
      expect(received[0]!.traceparent).toBeUndefined();
      expect(received[0]!.tracestate).toBeUndefined();
      expect(received[0]!.baggage).toBeUndefined();
      expect(received[0]!.replaySig).toBeUndefined();

      // Case D: Explicit `registerProvider: true` + non-OTel `undici:request:create` observer ->
      // Softprobe MUST NOT silently drop its 4 headers just because a non-OTel observer
      // (e.g. diagnostic listener / non-OTel APM) subscribed to `undici:request:create`.
      await customerProvider.shutdown();
      customerShutDown = true;
      resetGlobalOtel();
      received.length = 0;
      const spExporter = new InMemorySpanExporter();
      const spClient = new SoftprobeClient({
        ingestionKey: "spk_test_reg_undici",
        spanExporter: spExporter,
        useSimpleProcessor: true,
        registerProvider: true,
      });
      try {
        await withExtractedHeaders(
          {
            traceparent:
              "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
            tracestate:
              "sp=mode:replay;tid:4bf92f3577b34da6a3ce929d0e0e4736;rid:r-reg-undici",
            "X-SP-Replay-Sig": "v1.k1.1900000000.sig_reg_undici",
          },
          async () => {
            await withAttributes({ sessionId: "ses_reg_undici" }, async () => {
              await fetch(`http://127.0.0.1:${port}/with-reg-undici`, {
                method: "GET",
              });
            });
          },
        );
        expect(received).toHaveLength(1);
        expect(received[0]!.traceparent).toBe(
          "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
        );
        expect(received[0]!.tracestate?.startsWith("sp=")).toBe(true);
        expect(received[0]!.tracestate).toContain("rid:r-reg-undici");
        expect(received[0]!.baggage).toContain("sp.session.id=ses_reg_undici");
        expect(received[0]!.replaySig).toBe("v1.k1.1900000000.sig_reg_undici");
      } finally {
        await spClient.shutdown();
      }
    } finally {
      diagnosticsChannel.unsubscribe("undici:request:create", fakeUndiciSubscriber);
      await new Promise<void>((resolve) => downstream.close(() => resolve()));
      if (!customerShutDown) {
        await customerProvider.shutdown();
      }
    }
  });

  it("with explicit registerProvider: true, global trace.getTracer('ai') stays linked to incoming HTTP traceparent", async () => {
    resetGlobalOtel();
    const exporter = new InMemorySpanExporter();
    const telemetry = initVercelAiTelemetry({
      ingestionKey: "spk_test_v6_global",
      serviceName: "ai-v6-app",
      spanExporter: exporter,
      useSimpleProcessor: true,
      registerProvider: true,
    });

    const server = http.createServer((_req, res) => {
      const aiTracer = trace.getTracer("ai");
      aiTracer.startActiveSpan("ai.generateText", (span) => {
        span.end();
      });
      res.writeHead(200);
      res.end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const inboundTraceId = "5bf92f3577b34da6a3ce929d0e0e4736";
      const inboundSpanId = "11f067aa0ba902b7";
      const res = await fetch(`http://127.0.0.1:${port}/chat`, {
        method: "POST",
        headers: {
          traceparent: `00-${inboundTraceId}-${inboundSpanId}-01`,
        },
      });
      expect(res.status).toBe(200);
      await telemetry.forceFlush();

      const aiSpan = exporter
        .getFinishedSpans()
        .find((s) => s.name === "ai.generateText")!;
      expect(aiSpan.spanContext().traceId).toBe(inboundTraceId);
      expect(aiSpan.parentSpanId).toBe(inboundSpanId);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await telemetry.shutdown();
    }
  });

  it("with default registerProvider: false, emits a diag.warn when ai.registerTelemetry is unavailable, global trace.getTracer('ai') stays noop, and explicit telemetry.tracer stays linked to incoming HTTP traceparent", async () => {
    resetGlobalOtel();
    const warnings: string[] = [];
    diag.setLogger(
      {
        error: () => {},
        warn: (msg) => warnings.push(msg),
        info: () => {},
        debug: () => {},
        verbose: () => {},
      },
      DiagLogLevel.WARN,
    );
    const exporter = new InMemorySpanExporter();
    let telemetry: ReturnType<typeof initVercelAiTelemetry>;
    try {
      telemetry = initVercelAiTelemetry({
        ingestionKey: "spk_test_v6_default",
        serviceName: "ai-v6-default",
        spanExporter: exporter,
        useSimpleProcessor: true,
      });
    } finally {
      diag.disable();
    }
    expect(warnings.some((w) => w.includes("registerProvider: false"))).toBe(true);

    const server = http.createServer((_req, res) => {
      // Global tracer remains noop under default non-intrusive mode:
      const globalAiSpan = trace.getTracer("ai").startSpan("ai.global.noop");
      expect(globalAiSpan.isRecording()).toBe(false);
      globalAiSpan.end();

      // Passing `telemetry.tracer` (recommended for AI SDK v6/v7) records & links cleanly:
      telemetry.tracer.startActiveSpan("ai.explicit.tracer", (span) => {
        span.end();
      });
      res.writeHead(200);
      res.end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const inboundTraceId = "6bf92f3577b34da6a3ce929d0e0e4736";
      const inboundSpanId = "22f067aa0ba902b7";
      const res = await fetch(`http://127.0.0.1:${port}/chat`, {
        method: "POST",
        headers: {
          traceparent: `00-${inboundTraceId}-${inboundSpanId}-01`,
        },
      });
      expect(res.status).toBe(200);
      await telemetry.forceFlush();

      const spans = exporter.getFinishedSpans();
      expect(spans.find((s) => s.name === "ai.global.noop")).toBeUndefined();
      const explicitSpan = spans.find((s) => s.name === "ai.explicit.tracer")!;
      expect(explicitSpan.spanContext().traceId).toBe(inboundTraceId);
      expect(explicitSpan.parentSpanId).toBe(inboundSpanId);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await telemetry.shutdown();
    }
  });
});
