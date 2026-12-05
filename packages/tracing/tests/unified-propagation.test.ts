import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  context,
  propagation,
  ROOT_CONTEXT,
  trace,
  type Context,
  type ContextManager,
  type TextMapGetter,
  type TextMapPropagator,
  type TextMapSetter,
} from "@opentelemetry/api";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import {
  SP_REPLAY_SIG_HEADER,
  SoftprobeClient,
  buildOutgoingSoftprobeHeaders,
  createSoftprobeSpanProcessor,
  decodeSpTraceState,
  encodeSpTraceState,
  extractSpVendorEntry,
  getBaggageSessionId,
  injectTraceHeaders,
  isSpReplayMode,
  isValidW3cTraceId,
  mergeSpTraceState,
  upsertSpTraceStateHeader,
  withAttributes,
  withExtractedHeaders,
  wrapPropagator,
} from "../src/index.js";

class TestAsyncLocalStorageContextManager implements ContextManager {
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

const CONTRACT_PATH = resolve(
  import.meta.dirname,
  "../../../contracts/fixtures/propagation-v1.json",
);
const CONTRACT = JSON.parse(readFileSync(CONTRACT_PATH, "utf8"));

describe("sp-tracestate codec & W3C trimming contract vectors", () => {
  it("ts-01: preserves mode, rid, cs, sg, fl, dp, unknown sub-keys, and foreign vendors on merge", () => {
    const v = CONTRACT.vectors.tracestateCodec.find(
      (item: { id: string }) =>
        item.id === "ts-01-preserve-unknown-and-fulllink-keys",
    );
    expect(v).toBeDefined();

    const spRaw = extractSpVendorEntry(v.input.existingTracestate);
    expect(spRaw).toBeDefined();
    const decoded = decodeSpTraceState(spRaw);
    const merged = mergeSpTraceState(decoded, { sid: v.input.update.sid });
    const header = upsertSpTraceStateHeader(
      v.input.existingTracestate,
      encodeSpTraceState(merged),
    );

    expect(header.startsWith("sp=")).toBe(true);
    const reDecoded = decodeSpTraceState(extractSpVendorEntry(header));
    expect(reDecoded.mode).toBe("full-replay");
    expect(reDecoded.tid).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(reDecoded.rid).toBe("replay-42");
    expect(reDecoded.cs).toBe("1");
    expect(reDecoded.sid).toBe("2222222222222222");
    expect(reDecoded.sg).toBe("seg-99");
    expect(reDecoded.fl).toBe("1");
    expect(reDecoded.dp).toBe("2");
    expect(reDecoded.unknownEntries).toEqual([["x_new", "abc"]]);

    const parts = header.split(",");
    expect(parts.slice(1)).toEqual(v.expected.foreignEntriesOrder);
  });

  it("ts-02: trims >128-char foreign entries first to <=512 chars and NEVER drops sp=", () => {
    const v = CONTRACT.vectors.tracestateCodec.find(
      (item: { id: string }) =>
        item.id === "ts-02-trim-large-foreign-first-never-drop-sp",
    );
    expect(v).toBeDefined();

    const header = upsertSpTraceStateHeader(
      v.input.existingTracestate,
      v.input.spValue,
    );
    expect(header.startsWith(`sp=${v.input.spValue}`)).toBe(true);
    expect(header.length).toBeLessThanOrEqual(512);
    for (const retained of v.expected.mustRetain as string[]) {
      expect(header).toContain(retained);
    }
    for (const dropped of v.expected.droppedFirst as string[]) {
      expect(header).not.toContain(dropped);
    }
    // Verify trimming order directly: removing only v6 (698) and v5 (534) is still >512,
    // so v6, v5, v4 (>128 chars) are dropped BEFORE trailing short entry v7=short7,
    // and v2 (>128) is retained once total <=512 (370).
    expect(header.split(",").map((e) => e.split("=")[0])).toEqual([
      "sp",
      "v1",
      "v2",
      "v3",
      "v7",
    ]);
  });

  it("ts-03: caps total members at 32 by dropping tail foreign entry and retaining sp= first", () => {
    const v = CONTRACT.vectors.tracestateCodec.find(
      (item: { id: string }) =>
        item.id === "ts-03-trim-32-entries-cap-never-drop-sp",
    );
    expect(v).toBeDefined();
    const foreign = Array.from(
      { length: v.input.foreignEntryCount as number },
      (_, i) => `k${i}=v${i}`,
    ).join(",");
    const spValue = v.input.spValue as string;
    const header = upsertSpTraceStateHeader(foreign, spValue);
    const entries = header.split(",");
    expect(entries).toHaveLength(v.expected.totalEntries);
    expect(entries[0]).toBe(`sp=${spValue}`);
    expect(entries).not.toContain(`k${v.expected.droppedEntryIndex}=v${v.expected.droppedEntryIndex}`);
    expect(entries).toContain("k30=v30");
  });

  it("preserves valueless flag and empty-value unknown sub-keys inside sp=", () => {
    const decoded = decodeSpTraceState("mode:;mode:replay;xflag;xempty:;x_kv:123");
    const encoded = encodeSpTraceState(decoded);
    expect(encoded).toBe("mode:replay;xflag;xempty:;x_kv:123");
  });

  it("ts-04: absent mode strictly decodes as record mode", () => {
    const v = CONTRACT.vectors.tracestateCodec.find(
      (item: { id: string }) => item.id === "ts-04-absent-mode-means-record",
    );
    expect(v).toBeDefined();
    const decoded = decodeSpTraceState(extractSpVendorEntry(v.input.tracestate));
    expect(decoded.mode).toBeUndefined();
    expect(isSpReplayMode(decoded)).toBe(false);
    expect(decoded.tid).toBe(v.expected.tid);
    expect(decoded.sid).toBe(v.expected.sid);
  });

  it("tp-01 & tp-03: contract vectors for non-overwrite, baggage merge, and minting when absent", async () => {
    resetGlobalOtel();
    const tp01 = CONTRACT.vectors.traceparentAndBaggage.find(
      (item: { id: string }) =>
        item.id === "tp-01-preserve-existing-traceparent-and-merge-baggage",
    );
    const tp03 = CONTRACT.vectors.traceparentAndBaggage.find(
      (item: { id: string }) =>
        item.id === "tp-03-mint-traceparent-when-absent-and-valid-w3c",
    );
    expect(tp01).toBeDefined();
    expect(tp03).toBeDefined();

    const exporter = new InMemorySpanExporter();
    const client = new SoftprobeClient({
      ingestionKey: "spk_test_tp_vectors",
      otlp: { tracesEndpoint: "http://127.0.0.1:8091/v1/traces" },
      spanExporter: exporter,
      useSimpleProcessor: true,
    });
    await withAttributes(
      { sessionId: tp01.input.activeSoftprobeSpan.sessionId },
      async () => {
        await client.withObservation({ name: "tp.vectors" }, async (obs) => {
          const out01 = injectTraceHeaders({ ...tp01.input.existingHeaders });
          expect(out01.traceparent).toBe(tp01.expected.traceparent);
          expect(out01.tracestate?.startsWith(`sp=tid:${obs.traceId};sid:${obs.spanId}`)).toBe(true);
          for (const member of tp01.expected.baggageContains as string[]) {
            expect(out01.baggage).toContain(member);
          }

          const out03 = injectTraceHeaders({ ...tp03.input.existingHeaders });
          expect(out03.traceparent).toBe(`00-${obs.traceId}-${obs.spanId}-01`);
          expect(out03.tracestate).toBe(`sp=tid:${obs.traceId};sid:${obs.spanId}`);
        });
      },
    );

    // Also verify tp-03 directly with the exact inbound traceId/spanId from the fixture:
    let exactTp03: Record<string, string> = {};
    withExtractedHeaders(
      {
        traceparent: `00-${tp03.input.traceId}-${tp03.input.spanId}-01`,
      },
      () => {
        exactTp03 = injectTraceHeaders({ ...tp03.input.existingHeaders });
      },
    );
    expect(exactTp03.traceparent).toBe(tp03.expected.traceparent);
    expect(exactTp03.tracestate).toBe(tp03.expected.tracestate);
    await client.shutdown();
  });

  it("tp-04: rejects legacy SP-10-4-... and uppercase hex traceId from being minted into traceparent", () => {
    expect(isValidW3cTraceId("SP-10-4-202-26-4699332")).toBe(false);
    expect(isValidW3cTraceId("00000000000000000000000000000000")).toBe(false);
    expect(isValidW3cTraceId("4BF92F3577B34DA6A3CE929D0E0E4736")).toBe(false);
    let out: Record<string, string> = {};
    withExtractedHeaders(
      {
        tracestate: "sp=tid:SP-10-4-202-26-4699332;sid:00f067aa0ba902b7",
      },
      () => {
        out = injectTraceHeaders();
      },
    );
    expect(out.traceparent).toBeUndefined();
    expect(out.tracestate).toBe(
      "sp=tid:SP-10-4-202-26-4699332;sid:00f067aa0ba902b7",
    );
  });

  it("removes whitespace-only Traceparent key instead of leaving duplicate mixed-case keys", async () => {
    resetGlobalOtel();
    const exporter = new InMemorySpanExporter();
    const client = new SoftprobeClient({
      ingestionKey: "spk_test_blank_tp",
      otlp: { tracesEndpoint: "http://127.0.0.1:8091/v1/traces" },
      spanExporter: exporter,
      useSimpleProcessor: true,
    });
    await client.withObservation({ name: "blank.tp" }, async (obs) => {
      const out = injectTraceHeaders({ Traceparent: "   " });
      expect(out.Traceparent).toBeUndefined();
      expect(out.traceparent).toContain(obs.traceId);
    });
    await client.shutdown();
  });
});

describe("PR 1a unified propagation & OTel coexistence", () => {
  afterEach(() => {
    resetGlobalOtel();
  });

  it("SoftprobeClient does NOT hijack global TracerProvider, Propagator, or ContextManager by default", async () => {
    resetGlobalOtel();
    const spExporter = new InMemorySpanExporter();
    const spClient = new SoftprobeClient({
      ingestionKey: "spk_test_no_hijack",
      otlp: { tracesEndpoint: "http://127.0.0.1:8091/v1/traces" },
      spanExporter: spExporter,
      useSimpleProcessor: true,
    });

    // Customer initializes its own NodeTracerProvider AFTER SoftprobeClient.
    const customerExporter = new InMemorySpanExporter();
    const customerProvider = new NodeTracerProvider();
    customerProvider.addSpanProcessor(new SimpleSpanProcessor(customerExporter));
    const customerCm = new TestAsyncLocalStorageContextManager().enable();
    const customerPropagator: TextMapPropagator = {
      fields: () => ["x-b3-traceid"],
      inject: (_ctx, carrier, setter: TextMapSetter) => {
        setter.set(carrier, "x-b3-traceid", "customer-b3-id");
      },
      extract: (ctx, _carrier, _getter: TextMapGetter) => ctx,
    };

    const providerRegistered = trace.setGlobalTracerProvider(customerProvider);
    const cmRegistered = context.setGlobalContextManager(customerCm);
    const propRegistered = propagation.setGlobalPropagator(customerPropagator);

    expect(providerRegistered).toBe(true);
    expect(cmRegistered).toBe(true);
    expect(propRegistered).toBe(true);

    // Dual-package / multi-bundle guard: reloading `propagation.js` via `vi.resetModules()`
    // MUST share the exact same AsyncLocalStorage singleton so state written by module
    // instance #2 is visible to module instance #1.
    vi.resetModules();
    const reloaded = await import("../src/propagation.js");
    let visibleAcrossModuleReload: string | undefined;
    reloaded.withAttributes({ sessionId: "sess_cross_bundle_1" }, () => {
      visibleAcrossModuleReload = getBaggageSessionId();
    });
    expect(visibleAcrossModuleReload).toBe("sess_cross_bundle_1");

    // Shutting down SoftprobeClient must NOT disable customer's global TracerProvider.
    await spClient.shutdown();
    const customerSpan = trace.getTracer("customer-app").startSpan("customer.op");
    customerSpan.end();
    await customerProvider.forceFlush();

    expect(customerExporter.getFinishedSpans().map((s) => s.name)).toContain(
      "customer.op",
    );
    await customerProvider.shutdown();
  });

  it("Softprobe private spans do NOT pollute customer global OTel active context", async () => {
    resetGlobalOtel();
    const customerExporter = new InMemorySpanExporter();
    const customerProvider = new NodeTracerProvider();
    customerProvider.addSpanProcessor(new SimpleSpanProcessor(customerExporter));
    customerProvider.register({
      contextManager: new TestAsyncLocalStorageContextManager().enable(),
    });

    const spExporter = new InMemorySpanExporter();
    const spClient = new SoftprobeClient({
      ingestionKey: "spk_test_isolation",
      otlp: { tracesEndpoint: "http://127.0.0.1:8091/v1/traces" },
      spanExporter: spExporter,
      useSimpleProcessor: true,
    });

    const customerTracer = trace.getTracer("customer-apm");
    await customerTracer.startActiveSpan("customer.root", async (custRoot) => {
      await spClient.withObservation({ name: "sp.agent" }, async (spObs) => {
        // Customer global active span MUST still be customer.root, NOT sp.agent!
        expect(trace.getActiveSpan()?.spanContext().spanId).toBe(
          custRoot.spanContext().spanId,
        );
        // Customer auto-instrumented child span must parent to custRoot, not invisible spObs!
        const custChild = customerTracer.startSpan("customer.db");
        custChild.end();
        // Meanwhile Softprobe span still dynamically inherits customer's traceId!
        expect(spObs.traceId).toBe(custRoot.spanContext().traceId);
      });
      custRoot.end();
    });

    await customerProvider.forceFlush();
    await spClient.forceFlush();

    const custSpans = customerExporter.getFinishedSpans();
    const custRootSpan = custSpans.find((s) => s.name === "customer.root")!;
    const custDbSpan = custSpans.find((s) => s.name === "customer.db")!;
    expect(custDbSpan.parentSpanId).toBe(custRootSpan.spanContext().spanId);

    const spSpans = spExporter.getFinishedSpans();
    const spAgentSpan = spSpans.find((s) => s.name === "sp.agent")!;
    expect(spAgentSpan.spanContext().traceId).toBe(
      custRootSpan.spanContext().traceId,
    );

    await spClient.shutdown();
    await customerProvider.shutdown();
  });

  it("injectTraceHeaders NEVER overwrites existing traceparent, merges baggage, preserves unknown sp= keys, and passes through X-SP-Replay-Sig", async () => {
    resetGlobalOtel();
    const exporter = new InMemorySpanExporter();
    const client = new SoftprobeClient({
      ingestionKey: "spk_test_inject",
      otlp: { tracesEndpoint: "http://127.0.0.1:8091/v1/traces" },
      spanExporter: exporter,
      useSimpleProcessor: true,
    });

    const vTp01 = CONTRACT.vectors.traceparentAndBaggage.find(
      (v: { id: string }) =>
        v.id === "tp-01-preserve-existing-traceparent-and-merge-baggage",
    );
    expect(vTp01).toBeDefined();

    let out: Record<string, string> = {};
    await withExtractedHeaders(
      {
        traceparent: vTp01.input.existingHeaders.traceparent,
        tracestate:
          "dd=s:1;p:aabbccddeeff0011,sp=mode:full-replay;tid:4bf92f3577b34da6a3ce929d0e0e4736;rid:replay-42;cs:1;sid:1111111111111111;sg:seg-99;fl:1;dp:2;x_new:abc,nr=0",
        "X-SP-Replay-Sig": "v1.k1.1900000000.sig_payload_xyz",
      },
      async () => {
        await withAttributes({ sessionId: "sess_12345" }, async () => {
          await client.withObservation({ name: "node.hop" }, async (obs) => {
            out = injectTraceHeaders({
              traceparent: vTp01.input.existingHeaders.traceparent,
              baggage: vTp01.input.existingHeaders.baggage,
            });
            expect(out.traceparent).toBe(
              vTp01.input.existingHeaders.traceparent,
            );
            expect(out.tracestate).toContain(`sid:${obs.spanId}`);
            expect(out.tracestate).toContain(
              "tid:4bf92f3577b34da6a3ce929d0e0e4736",
            );
            expect(out.tracestate).toContain("mode:full-replay");
            expect(out.tracestate).toContain("rid:replay-42");
            expect(out.tracestate).toContain("sg:seg-99");
            expect(out.tracestate).toContain("fl:1");
            expect(out.tracestate).toContain("dp:2");
            expect(out.tracestate).toContain("x_new:abc");
            expect(out.tracestate).toContain("dd=s:1;p:aabbccddeeff0011");
            expect(out.tracestate).toContain("nr=0");
            expect(out.tracestate?.startsWith("sp=")).toBe(true);
            expect(out.baggage).toContain("tenant=acme");
            expect(out.baggage).toContain("region=us");
            expect(out.baggage).toContain("sp.session.id=sess_12345");
            expect(out[SP_REPLAY_SIG_HEADER]).toBe(
              "v1.k1.1900000000.sig_payload_xyz",
            );
          });
        });
      },
    );

    await client.forceFlush();
    const spSpan = exporter
      .getFinishedSpans()
      .find((s) => s.name === "node.hop")!;
    // Replay sp=tid MUST NOT hijack OTel traceId!
    expect(spSpan.spanContext().traceId).toBe(
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    );
    expect(spSpan.attributes["sp.record.trace_id"]).toBe(
      "4bf92f3577b34da6a3ce929d0e0e4736",
    );
    expect(spSpan.attributes["sp.replay.id"]).toBe("replay-42");
    expect(spSpan.attributes["sp.mode"]).toBe("full-replay");
    expect(spSpan.attributes["sp.upstream.sid"]).toBe("1111111111111111");

    await client.shutdown();
  });

  it("4-level parent resolution: inbound W3C beats customer B3/OTel active span without mutating customer context", async () => {
    resetGlobalOtel();
    const customerExporter = new InMemorySpanExporter();
    const customerProvider = new NodeTracerProvider();
    customerProvider.addSpanProcessor(new SimpleSpanProcessor(customerExporter));
    customerProvider.register({
      contextManager: new TestAsyncLocalStorageContextManager().enable(),
    });

    const spExporter = new InMemorySpanExporter();
    const spClient = new SoftprobeClient({
      ingestionKey: "spk_test_priority",
      otlp: { tracesEndpoint: "http://127.0.0.1:8091/v1/traces" },
      spanExporter: spExporter,
      useSimpleProcessor: true,
    });

    const inboundTraceId = "11111111111111111111111111111111";
    const inboundSpanId = "2222222222222222";

    const customerTracer = trace.getTracer("customer-b3");
    await customerTracer.startActiveSpan("customer.b3.root", async (custSpan) => {
      await withExtractedHeaders(
        {
          traceparent: `00-${inboundTraceId}-${inboundSpanId}-01`,
          baggage: "sp.session.id=sess_browser_1",
        },
        async () => {
          // Customer's global active span MUST remain untouched inside withExtractedHeaders!
          expect(trace.getActiveSpan()?.spanContext().spanId).toBe(
            custSpan.spanContext().spanId,
          );
          await spClient.withObservation({ name: "sp.root" }, async (spRoot) => {
            expect(spRoot.traceId).toBe(inboundTraceId);
            await spClient.withObservation(
              { name: "sp.child" },
              async (spChild) => {
                expect(spChild.traceId).toBe(inboundTraceId);
              },
            );
          });
        },
      );
      custSpan.end();
    });

    await spClient.forceFlush();
    const spSpans = spExporter.getFinishedSpans();
    const rootSpan = spSpans.find((s) => s.name === "sp.root")!;
    const childSpan = spSpans.find((s) => s.name === "sp.child")!;
    expect(rootSpan.spanContext().traceId).toBe(inboundTraceId);
    expect(rootSpan.parentSpanId).toBe(inboundSpanId);
    expect(rootSpan.attributes["sp.session.id"]).toBe("sess_browser_1");
    expect(childSpan.parentSpanId).toBe(rootSpan.spanContext().spanId);

    await spClient.shutdown();
    await customerProvider.shutdown();
  });

  it("wrapPropagator preserves replay state & X-SP-Replay-Sig via OTel Context even without withExtractedHeaders and across non-W3C B3 traceIds", async () => {
    resetGlobalOtel();
    const b3Propagator: TextMapPropagator = {
      fields: () => ["x-b3-traceid", "x-b3-spanid", "traceparent", "tracestate", "baggage"],
      inject: (ctx, carrier, setter) => {
        const sc = trace.getSpanContext(ctx);
        setter.set(carrier, "x-b3-traceid", sc?.traceId ?? "b3trace001");
        setter.set(carrier, "x-b3-spanid", sc?.spanId ?? "b3span001");
        setter.set(
          carrier,
          "traceparent",
          `00-${sc?.traceId ?? "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}-${sc?.spanId ?? "bbbbbbbbbbbbbbbb"}-01`,
        );
        setter.set(carrier, "tracestate", "dd=s:1");
        setter.set(carrier, "baggage", "tenant=acme");
      },
      extract: (ctx) => ctx,
    };

    const wrapped = wrapPropagator(b3Propagator);
    const inboundHeaders: Record<string, string> = {
      tracestate:
        "dd=s:1,sp=mode:full-replay;tid:4bf92f3577b34da6a3ce929d0e0e4736;rid:replay-ctx-1;sg:seg-b",
      baggage: "sp.session.id=sess_ctx_wrap",
      "X-SP-Replay-Sig": "v1.k1.1900000000.sig_ctx_only",
    };

    // Customer extracts inbound headers through wrapped propagator (NO withExtractedHeaders!).
    const extractedCtx = wrapped.extract(ROOT_CONTEXT, inboundHeaders, {
      keys: (c) => Object.keys(c),
      get: (c, k) => c[k] ?? c[k.toLowerCase()],
    });

    // Customer runs its own B3 span with a DIFFERENT traceId!
    const customerExporter = new InMemorySpanExporter();
    const customerProvider = new NodeTracerProvider();
    customerProvider.addSpanProcessor(createSoftprobeSpanProcessor());
    customerProvider.addSpanProcessor(new SimpleSpanProcessor(customerExporter));
    const customerTracer = customerProvider.getTracer("customer-b3");
    const customerSpan = customerTracer.startSpan(
      "b3.child",
      undefined,
      extractedCtx,
    );
    const childCtx = trace.setSpan(extractedCtx, customerSpan);

    const setLog: Array<[string, string]> = [];
    const carrier: Record<string, string> = {};
    wrapped.inject(childCtx, carrier, {
      set(c, k, v) {
        setLog.push([k, v]);
        c[k] = v;
      },
    });
    customerSpan.end();

    expect(carrier["x-b3-traceid"]).toBe(customerSpan.spanContext().traceId);
    expect(carrier.tracestate).toContain("mode:full-replay");
    expect(carrier.tracestate).toContain("tid:4bf92f3577b34da6a3ce929d0e0e4736");
    expect(carrier.tracestate).toContain("rid:replay-ctx-1");
    expect(carrier.tracestate).toContain("sg:seg-b");
    expect(carrier.tracestate).toContain(
      `sid:${customerSpan.spanContext().spanId}`,
    );
    expect(carrier.tracestate).toContain("dd=s:1");
    expect(carrier.baggage).toContain("tenant=acme");
    expect(carrier.baggage).toContain("sp.session.id=sess_ctx_wrap");
    expect(carrier[SP_REPLAY_SIG_HEADER]).toBe("v1.k1.1900000000.sig_ctx_only");
    expect(
      setLog.filter(([k]) => k.toLowerCase() === "tracestate"),
    ).toHaveLength(1);
    expect(
      setLog.filter(([k]) => k.toLowerCase() === "baggage"),
    ).toHaveLength(1);

    await customerProvider.shutdown();
  });

  it("registerProvider: true fails safely when customer already registered a global TracerProvider (never pollutes or disables customer provider)", async () => {
    resetGlobalOtel();
    const customerExporter = new InMemorySpanExporter();
    const customerProvider = new NodeTracerProvider();
    customerProvider.addSpanProcessor(new SimpleSpanProcessor(customerExporter));
    customerProvider.register({
      contextManager: new TestAsyncLocalStorageContextManager().enable(),
    });

    const spExporter = new InMemorySpanExporter();
    const spClient = new SoftprobeClient({
      ingestionKey: "spk_test_reg_fail",
      otlp: { tracesEndpoint: "http://127.0.0.1:8091/v1/traces" },
      spanExporter: spExporter,
      useSimpleProcessor: true,
      registerProvider: true,
    });

    const custTracer = trace.getTracer("customer-first");
    await custTracer.startActiveSpan("cust.root", async (custRoot) => {
      await spClient.withObservation({ name: "sp.inner" }, async () => {
        // Because registration did NOT succeed, Softprobe must NOT pollute global context!
        expect(trace.getActiveSpan()?.spanContext().spanId).toBe(
          custRoot.spanContext().spanId,
        );
      });
      custRoot.end();
    });

    // Shutting down Softprobe MUST NOT disable customer's global TracerProvider!
    await spClient.shutdown();
    const afterShutdown = trace.getTracer("customer-first").startSpan("cust.after");
    afterShutdown.end();
    await customerProvider.forceFlush();
    expect(customerExporter.getFinishedSpans().map((s) => s.name)).toContain(
      "cust.after",
    );
    await customerProvider.shutdown();
  });

  it("nested withExtractedHeaders replaces inbound boundary instead of leaking outer replay state", async () => {
    resetGlobalOtel();
    const exporter = new InMemorySpanExporter();
    const client = new SoftprobeClient({
      ingestionKey: "spk_test_nested_extract",
      otlp: { tracesEndpoint: "http://127.0.0.1:8091/v1/traces" },
      spanExporter: exporter,
      useSimpleProcessor: true,
    });

    let innerOut: Record<string, string> = {};
    await withExtractedHeaders(
      {
        traceparent: "00-11111111111111111111111111111111-2222222222222222-01",
        tracestate: "sp=mode:replay;tid:11111111111111111111111111111111;rid:outer-replay",
        "X-SP-Replay-Sig": "v1.k1.1900000000.outer_sig",
      },
      async () => {
        await withAttributes({ sessionId: "outer_sess_should_not_leak" }, async () => {
          await withExtractedHeaders(
            {
              traceparent:
                "00-33333333333333333333333333333333-4444444444444444-01",
            },
            async () => {
              await client.withObservation({ name: "inner.req" }, async () => {
                innerOut = injectTraceHeaders();
              });
            },
          );
        });
      },
    );

    expect(innerOut.tracestate).not.toContain("mode:replay");
    expect(innerOut.tracestate).not.toContain("outer-replay");
    expect(innerOut[SP_REPLAY_SIG_HEADER]).toBeUndefined();
    expect(innerOut.baggage).toBeUndefined();
    await client.shutdown();
  });

  it("withExtractedHeaders supports Web-standard Headers instances (e.g. Next.js / Fetch Request.headers)", async () => {
    resetGlobalOtel();
    const exporter = new InMemorySpanExporter();
    const client = new SoftprobeClient({
      ingestionKey: "spk_test_web_headers",
      otlp: { tracesEndpoint: "http://127.0.0.1:8091/v1/traces" },
      spanExporter: exporter,
      useSimpleProcessor: true,
    });

    const webHeaders = new Headers({
      traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
      tracestate: "sp=mode:replay;tid:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa;rid:replay-web-1;sid:1111111111111111",
      baggage: "tenant=acme,region=us,sp.session.id=sess_web_headers_1",
      "X-SP-Replay-Sig": "v1.k1.1900000000.sig_web",
    });

    let outbound: Record<string, string> = {};
    let outboundOverride: Record<string, string> = {};
    await withExtractedHeaders(webHeaders, async () => {
      await client.withObservation({ name: "nextjs.route" }, async () => {
        outbound = injectTraceHeaders();
        outboundOverride = injectTraceHeaders({ baggage: "tenant=override" });
      });
    });

    const rawArrayHeaders = [
      "Traceparent",
      "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
      "Tracestate",
      "sp=tid:4bf92f3577b34da6a3ce929d0e0e4736;sid:2222222222222222",
      "Baggage",
      "sp.session.id=sess_raw_arr",
    ];
    await withExtractedHeaders(rawArrayHeaders, async () => {
      await client.withObservation({ name: "raw.array.route" }, async (obs) => {
        expect(obs.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
      });
    });

    const tupleHeaders: Array<[string, string]> = [
      ["Traceparent", "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"],
      ["Tracestate", "sp=tid:4bf92f3577b34da6a3ce929d0e0e4736;sid:3333333333333333"],
      ["Baggage", "sp.session.id=sess_tuple_arr"],
    ];
    await withExtractedHeaders(tupleHeaders, async () => {
      await client.withObservation({ name: "tuple.array.route" }, async (obs) => {
        expect(obs.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
      });
    });

    await client.forceFlush();
    const span = exporter.getFinishedSpans().find((s) => s.name === "nextjs.route")!;
    expect(span.spanContext().traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(span.parentSpanId).toBe("00f067aa0ba902b7");
    expect(span.attributes["sp.session.id"]).toBe("sess_web_headers_1");
    expect(span.attributes["sp.replay.id"]).toBe("replay-web-1");
    expect(outbound[SP_REPLAY_SIG_HEADER]).toBe("v1.k1.1900000000.sig_web");
    // Inbound non-session customer baggage (tenant=acme, region=us) MUST be forwarded
    // by `injectTraceHeaders()` with exact members, while explicit outbound headers take precedence.
    const outboundMembers = (outbound.baggage ?? "").split(",");
    expect(outboundMembers).toContain("sp.session.id=sess_web_headers_1");
    expect(outboundMembers).toContain("tenant=acme");
    expect(outboundMembers).toContain("region=us");
    const overrideMembers = (outboundOverride.baggage ?? "").split(",");
    expect(overrideMembers).toContain("tenant=override");
    expect(overrideMembers).not.toContain("tenant=acme");
    expect(overrideMembers).toContain("region=us");
    expect(overrideMembers).toContain("sp.session.id=sess_web_headers_1");

    // Percent-encoded non-ASCII / space / double-encoded keys MUST decode once & re-encode to
    // pure ASCII (never crashing Node http.request with ERR_INVALID_CHAR or double-decoding),
    // and W3C 180-member / 4096B-per-member / 8192B-total limits MUST retain `sp.session.id` first.
    let encodedOut: Record<string, string> = {};
    let truncatedBytesOut: Record<string, string> = {};
    let truncatedCountOut: Record<string, string> = {};
    let traceOnlyWrapOut: Record<string, string> = {};
    let deletedCtxInjectOut: Record<string, string> = {};
    let activeCtxBaggageOut: Record<string, string> = {};
    let defaultAutoPatchOut: ReturnType<typeof buildOutgoingSoftprobeHeaders> = {};
    const hugeList = Array.from({ length: 200 }, (_, i) => `k${i}=${"v".repeat(60)}`).join(",");
    const shortList200 = Array.from({ length: 200 }, (_, i) => `s${i}=1`).join(",");
    const oversizedMember = `huge=${"x".repeat(4200)}`;
    await withExtractedHeaders(
      {
        baggage: `%E7%A7%9F=1,a%20b=2,a%2541=3,tenant=acme,sp.session.id=sess_enc_1`,
      },
      async () => {
        encodedOut = injectTraceHeaders();
        defaultAutoPatchOut = buildOutgoingSoftprobeHeaders();

        // 2类 ①: Trace-only customer propagator wrapped with `wrapPropagator` MUST NOT leak
        // customer's in-process OTel baggage (`secret=xyz`) even when present on `ctx`.
        const wrappedTraceOnly = wrapPropagator({
          fields: () => ["traceparent"],
          extract: (c) => c,
          inject: () => {},
        });
        const ctxWithSecret = propagation.setBaggage(
          ROOT_CONTEXT,
          propagation.createBaggage({ secret: { value: "xyz" } }),
        );
        wrappedTraceOnly.inject(ctxWithSecret, traceOnlyWrapOut, {
          set(c, k, v) {
            c[k] = v;
          },
        });

        // Explicit `deleteBaggage` on `ctx` passed to `injectTraceHeaders(h, ctx)` MUST NOT
        // resurrect deleted customer baggage (`tenant=acme`) from ALS.
        const deletedCtx = propagation.deleteBaggage(ctxWithSecret);
        deletedCtxInjectOut = injectTraceHeaders(undefined, deletedCtx);

        // 2类 ②: `injectTraceHeaders()` without explicit `ctx` merges `context.active()` baggage
        // on top of ALS (parity with origin/main).
        const cm = new TestAsyncLocalStorageContextManager().enable();
        context.setGlobalContextManager(cm);
        try {
          const activeWithOverride = propagation.setBaggage(
            ROOT_CONTEXT,
            propagation.createBaggage({
              tenant: { value: "from_active" },
              activeOnly: { value: "ok" },
            }),
          );
          context.with(activeWithOverride, () => {
            activeCtxBaggageOut = injectTraceHeaders();
          });
        } finally {
          context.disable();
        }
      },
    );
    const encMembers = (encodedOut.baggage ?? "").split(",");
    expect(encMembers).toEqual([
      "sp.session.id=sess_enc_1",
      "%E7%A7%9F=1",
      "a%20b=2",
      "a%2541=3",
      "tenant=acme",
    ]);
    // Pure ASCII check (all bytes <= 0x7f)
    expect(/^[\x20-\x7e]+$/.test(encodedOut.baggage ?? "")).toBe(true);
    // Global auto-patch (`forwardAllBaggage: false` default) only emits `sp.session.id`
    expect(defaultAutoPatchOut.baggage).toBe("sp.session.id=sess_enc_1");
    // Trace-only wrapped propagator only emits `sp.session.id`, never leaking `secret=xyz`
    expect(traceOnlyWrapOut.baggage).toBe("sp.session.id=sess_enc_1");
    // Deleted customer baggage on explicit `ctx` is NOT resurrected from ALS
    expect(deletedCtxInjectOut.baggage).toBe("sp.session.id=sess_enc_1");
    // `context.active()` baggage merges on top of ALS when `ctx` omitted
    const activeMembers = (activeCtxBaggageOut.baggage ?? "").split(",");
    expect(activeMembers).toContain("sp.session.id=sess_enc_1");
    expect(activeMembers).toContain("tenant=from_active");
    expect(activeMembers).toContain("activeOnly=ok");
    expect(activeMembers).not.toContain("tenant=acme");

    // W3C 8192-byte total limit & 4096-byte single-member limit
    await withExtractedHeaders(
      {
        baggage: `${oversizedMember},${hugeList},sp.session.id=sess_keep_first`,
      },
      async () => {
        truncatedBytesOut = injectTraceHeaders();
      },
    );
    const truncHeader = truncatedBytesOut.baggage ?? "";
    const truncMembers = truncHeader.split(",");
    expect(truncMembers[0]).toBe("sp.session.id=sess_keep_first");
    expect(truncMembers.length).toBeLessThanOrEqual(180);
    expect(Buffer.byteLength(truncHeader, "utf8")).toBeLessThanOrEqual(8192);
    expect(truncHeader).not.toContain("huge=");

    // W3C 180-member count limit (200 short entries well under 8192 bytes)
    await withExtractedHeaders(
      {
        baggage: `${shortList200},sp.session.id=sess_keep_180`,
      },
      async () => {
        truncatedCountOut = injectTraceHeaders();
      },
    );
    const countMembers = (truncatedCountOut.baggage ?? "").split(",");
    expect(countMembers).toHaveLength(180);
    expect(countMembers[0]).toBe("sp.session.id=sess_keep_180");
    const rawArrSpan = exporter
      .getFinishedSpans()
      .find((s) => s.name === "raw.array.route")!;
    expect(rawArrSpan.attributes["sp.session.id"]).toBe("sess_raw_arr");
    expect(rawArrSpan.attributes["sp.upstream.sid"]).toBe("2222222222222222");
    const tupleArrSpan = exporter
      .getFinishedSpans()
      .find((s) => s.name === "tuple.array.route")!;
    expect(tupleArrSpan.attributes["sp.session.id"]).toBe("sess_tuple_arr");
    expect(tupleArrSpan.attributes["sp.upstream.sid"]).toBe("3333333333333333");
    await client.shutdown();
  });

  it("detached root: true span does NOT inherit inbound replay tracestate or X-SP-Replay-Sig, and malformed traceparent with trailing junk is ignored", async () => {
    resetGlobalOtel();
    const exporter = new InMemorySpanExporter();
    const client = new SoftprobeClient({
      ingestionKey: "spk_test_root_isolation",
      otlp: { tracesEndpoint: "http://127.0.0.1:8091/v1/traces" },
      spanExporter: exporter,
      useSimpleProcessor: true,
    });

    // 1. Detached root: true span must not leak inbound replay state or X-SP-Replay-Sig.
    let rootOut: Record<string, string> = {};
    await withExtractedHeaders(
      {
        traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
        tracestate: "dd=s:1,sp=mode:replay;tid:4bf92f3577b34da6a3ce929d0e0e4736;rid:replay-bg-1",
        "X-SP-Replay-Sig": "v1.k1.1900000000.sig_bg",
      },
      async () => {
        await client.withObservation(
          { name: "bg.detached", root: true },
          async (obs) => {
            expect(obs.traceId).not.toBe("4bf92f3577b34da6a3ce929d0e0e4736");
            rootOut = injectTraceHeaders({
              baggage: ["a=1", "b=2"] as unknown as string,
            });
          },
        );
      },
    );
    expect(rootOut.tracestate).not.toContain("mode:replay");
    expect(rootOut.tracestate).not.toContain("rid:replay-bg-1");
    expect(rootOut.tracestate).not.toContain("dd=s:1");
    expect(rootOut[SP_REPLAY_SIG_HEADER]).toBeUndefined();
    expect(rootOut.baggage).toContain("a=1");
    expect(rootOut.baggage).toContain("b=2");

    // 2. Explicit `parent` pointing to a detached `root: true` span inherits
    //    detachment transitively even outside the root's `withObservation` scope!
    let detachedChildOut: Record<string, string> = {};
    let detachedGrandchildOut: Record<string, string> = {};
    await withExtractedHeaders(
      {
        traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
        tracestate: "sp=mode:replay;tid:4bf92f3577b34da6a3ce929d0e0e4736;rid:replay-parent-leak",
        "X-SP-Replay-Sig": "v1.k1.1900000000.sig_parent_leak",
      },
      async () => {
        const bgRoot = client.startAgent({ name: "bg.explicit-root", root: true });
        await client.withObservation(
          { name: "bg.explicit-child", parent: bgRoot },
          async (childObs) => {
            expect(childObs.traceId).toBe(bgRoot.traceId);
            detachedChildOut = injectTraceHeaders();
            await client.withObservation(
              { name: "bg.explicit-grandchild", parent: childObs },
              async () => {
                detachedGrandchildOut = injectTraceHeaders();
              },
            );
          },
        );
        // When both `parent` and `root: true` are passed, explicit `parent` takes precedence.
        const normalParent = client.startAgent({ name: "normal.parent" });
        const explicitParentWins = client.startObservation({
          name: "explicit.parent.wins",
          parent: normalParent,
          root: true,
        });
        expect(explicitParentWins.traceId).toBe(normalParent.traceId);
        explicitParentWins.end();
        normalParent.end();
        bgRoot.end();
      },
    );
    expect(detachedChildOut.tracestate).not.toContain("mode:replay");
    expect(detachedChildOut[SP_REPLAY_SIG_HEADER]).toBeUndefined();
    expect(detachedGrandchildOut.tracestate).not.toContain("mode:replay");
    expect(detachedGrandchildOut[SP_REPLAY_SIG_HEADER]).toBeUndefined();

    // 3. Detached root: true span inside tracestate-only inbound (no traceparent)
    //    must also NOT receive inbound replay attributes.
    await withExtractedHeaders(
      {
        tracestate: "sp=mode:replay;rid:replay-ts-only",
      },
      async () => {
        const tsOnlyRoot = client.startObservation({
          name: "bg.ts-only-root",
          root: true,
        });
        tsOnlyRoot.end();
      },
    );

    // 4. Invalid all-zero traceparent is replaced, while valid future W3C version `01-...` is preserved.
    let replacedInvalidOut: Record<string, string> = {};
    await client.withObservation({ name: "replace.invalid.tp" }, async (obs) => {
      replacedInvalidOut = injectTraceHeaders({
        Traceparent: "00-00000000000000000000000000000000-0000000000000000-00",
      });
      expect(replacedInvalidOut.traceparent).toBe(
        `00-${obs.traceId}-${obs.spanId}-01`,
      );
      expect(replacedInvalidOut.Traceparent).toBeUndefined();

      const futureTp =
        "01-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01-ext1";
      const futureOut = injectTraceHeaders({ traceparent: futureTp });
      expect(futureOut.traceparent).toBe(futureTp);

      const ffInvalid = injectTraceHeaders({
        traceparent: "ff-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01",
      });
      expect(ffInvalid.traceparent).toBe(`00-${obs.traceId}-${obs.spanId}-01`);
    });

    // 5. Malformed v00 traceparent with trailing junk must be rejected.
    await withExtractedHeaders(
      {
        traceparent:
          "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-junk",
      },
      async () => {
        await client.withObservation({ name: "junk.tp" }, async (obs) => {
          expect(obs.traceId).not.toBe("4bf92f3577b34da6a3ce929d0e0e4736");
        });
      },
    );

    await client.forceFlush();
    const bgSpan = exporter
      .getFinishedSpans()
      .find((s) => s.name === "bg.detached")!;
    expect(bgSpan.attributes["sp.replay.id"]).toBeUndefined();
    expect(bgSpan.attributes["sp.mode"]).toBeUndefined();
    const explicitChildSpan = exporter
      .getFinishedSpans()
      .find((s) => s.name === "bg.explicit-child")!;
    expect(explicitChildSpan.attributes["sp.replay.id"]).toBeUndefined();
    expect(explicitChildSpan.attributes["sp.mode"]).toBeUndefined();
    const tsOnlySpan = exporter
      .getFinishedSpans()
      .find((s) => s.name === "bg.ts-only-root")!;
    expect(tsOnlySpan.attributes["sp.replay.id"]).toBeUndefined();
    expect(tsOnlySpan.attributes["sp.mode"]).toBeUndefined();

    await client.shutdown();
  });

  it("createSoftprobeSpanProcessor enriches spans on a customer-owned NodeTracerProvider", async () => {
    resetGlobalOtel();
    const customerExporter = new InMemorySpanExporter();
    const customerProvider = new NodeTracerProvider();
    customerProvider.addSpanProcessor(createSoftprobeSpanProcessor());
    customerProvider.addSpanProcessor(new SimpleSpanProcessor(customerExporter));
    const customerTracer = customerProvider.getTracer("customer-owned");

    withExtractedHeaders(
      {
        tracestate:
          "sp=mode:replay;tid:4bf92f3577b34da6a3ce929d0e0e4736;rid:replay-9;sid:00f067aa0ba902b7",
        baggage: "sp.session.id=sess_customer_proc",
      },
      () => {
        const s = customerTracer.startSpan("customer.work");
        s.end();
      },
    );

    await customerProvider.forceFlush();
    const finished = customerExporter.getFinishedSpans();
    expect(finished).toHaveLength(1);
    expect(finished[0]!.attributes["sp.session.id"]).toBe("sess_customer_proc");
    expect(finished[0]!.attributes["sp.record.trace_id"]).toBe(
      "4bf92f3577b34da6a3ce929d0e0e4736",
    );
    expect(finished[0]!.attributes["sp.replay.id"]).toBe("replay-9");
    expect(finished[0]!.attributes["sp.mode"]).toBe("replay");
    expect(finished[0]!.attributes["sp.upstream.sid"]).toBe("00f067aa0ba902b7");
    await customerProvider.shutdown();
  });
});
