import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ROOT_CONTEXT,
  context,
  propagation,
  trace,
  type Context,
  type ContextManager,
  type TextMapPropagator,
} from "@opentelemetry/api";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import { createBrowserRuntime, type BrowserRuntime } from "../src/browser-runtime.js";
import { createWebSessionState } from "../src/session-state.js";

const CONTRACT = JSON.parse(
  readFileSync(
    resolve(import.meta.dirname, "../../../contracts/fixtures/propagation-v1.json"),
    "utf8",
  ),
);

function createSimpleContextManager(): ContextManager {
  let current: Context = ROOT_CONTEXT;
  return {
    active: () => current,
    with: (ctx, fn, thisArg, ...args) => {
      const prev = current;
      current = ctx;
      try {
        return Reflect.apply(fn, thisArg, args);
      } finally {
        current = prev;
      }
    },
    bind: <T>(_ctx: Context, target: T): T => target,
    enable() {
      return this;
    },
    disable() {
      current = ROOT_CONTEXT;
      return this;
    },
  };
}

class MockXHR extends EventTarget {
  status = 200;
  responseType: XMLHttpRequestResponseType = "";
  responseText = '{"ok":true}';
  sentBody: XMLHttpRequestBodyInit | null | undefined;
  readonly rawHeaderLog: Array<[string, string]> = [];
  readonly headers = new Headers();
  method = "GET";
  url = "";

  open(method: string, url: string | URL): void {
    this.method = method;
    this.url = String(url);
  }

  setRequestHeader(name: string, value: string): void {
    this.rawHeaderLog.push([name, value]);
    this.headers.append(name, value);
  }

  getResponseHeader(name: string): string | null {
    return name.toLowerCase() === "content-type" ? "application/json" : null;
  }

  send(body?: XMLHttpRequestBodyInit | null): void {
    this.sentBody = body;
    this.dispatchEvent(new Event("load"));
    this.dispatchEvent(new Event("loadend"));
  }
}

let runtime: BrowserRuntime | null = null;

afterEach(async () => {
  await runtime?.shutdown();
  runtime = null;
  trace.disable();
  context.disable();
  propagation.disable();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("@softprobe/web-record PR 1b unified propagation & OTel JS 2.x coexistence", () => {
  it("does NOT hijack global OTel TracerProvider/Propagator/ContextManager when initialized BEFORE customer OTel SDK", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response('{"ok":true}', { status: 200 })),
    );
    const spExporter = new InMemorySpanExporter();
    runtime = createBrowserRuntime(
      {
        ingestionKey: "spk_web_no_hijack",
        otlpEndpoint: "https://collector.example.test/v1/traces",
        serviceName: "web-coexist-1",
      },
      createWebSessionState("sess_web_1"),
      spExporter,
    );

    // Customer browser OTel JS 2.x SDK initializes AFTER web-record.
    const customerExporter = new InMemorySpanExporter();
    const customerProvider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter: customerExporter })],
    });
    const customerPropagator: TextMapPropagator = {
      fields: () => ["x-b3-traceid"],
      inject: () => {},
      extract: (ctx) => ctx,
    };
    const customerCm = createSimpleContextManager().enable();

    expect(trace.setGlobalTracerProvider(customerProvider)).toBe(true);
    expect(propagation.setGlobalPropagator(customerPropagator)).toBe(true);
    expect(context.setGlobalContextManager(customerCm)).toBe(true);

    // Softprobe spans go ONLY to spExporter, customer spans go ONLY to customerExporter.
    runtime.tracer.startSpan("sp.private.span").end();
    trace.getTracer("customer-rum").startSpan("customer.rum.span").end();

    await runtime.forceFlush();
    await customerProvider.forceFlush();

    expect(spExporter.getFinishedSpans().map((s) => s.name)).toContain("sp.private.span");
    expect(spExporter.getFinishedSpans().map((s) => s.name)).not.toContain("customer.rum.span");
    expect(customerExporter.getFinishedSpans().map((s) => s.name)).toContain("customer.rum.span");
    expect(customerExporter.getFinishedSpans().map((s) => s.name)).not.toContain("sp.private.span");

    // Shutting down web-record MUST NOT disable customer's global TracerProvider!
    await runtime.shutdown();
    runtime = null;
    trace.getTracer("customer-rum").startSpan("customer.after.sp.shutdown").end();
    await customerProvider.forceFlush();
    expect(customerExporter.getFinishedSpans().map((s) => s.name)).toContain(
      "customer.after.sp.shutdown",
    );
    await customerProvider.shutdown();
  });

  it("captures its own spans into private exporter when initialized AFTER customer OTel JS 2.x SDK (never drops to 0)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response('{"ok":true}', { status: 200 })),
    );

    // Customer browser OTel JS 2.x SDK registers globally FIRST.
    const customerExporter = new InMemorySpanExporter();
    const customerProvider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter: customerExporter })],
    });
    expect(trace.setGlobalTracerProvider(customerProvider)).toBe(true);

    const spExporter = new InMemorySpanExporter();
    runtime = createBrowserRuntime(
      {
        ingestionKey: "spk_web_after_cust",
        otlpEndpoint: "https://collector.example.test/v1/traces",
        serviceName: "web-coexist-2",
        httpBodyCapture: false,
      },
      createWebSessionState("sess_web_2"),
      spExporter,
    );

    runtime.tracer.startSpan("sp.after.customer").end();
    await fetch(`${window.location.origin}/api/ping`, { method: "GET" });
    await runtime.waitForIdle();
    await runtime.forceFlush();
    await customerProvider.forceFlush();

    const spNames = spExporter.getFinishedSpans().map((s) => s.name);
    expect(spNames).toContain("sp.after.customer");
    expect(spNames).toContain("GET");
    // Zero Softprobe spans leaked into customer's exporter!
    expect(customerExporter.getFinishedSpans()).toHaveLength(0);
    await customerProvider.shutdown();
  });

  it("web-01 & web-02: same-origin fetch & XHR inject traceparent + tracestate(sp=) + baggage; cross-origin omits tracestate & baggage by default unless in propagateTracestateCorsUrls", async () => {
    const web01 = CONTRACT.vectors.browserAndMobileCorsAndSecurity.find(
      (v: { id: string }) => v.id === "web-01-same-origin-injects-tracestate-and-baggage",
    );
    const web02 = CONTRACT.vectors.browserAndMobileCorsAndSecurity.find(
      (v: { id: string }) => v.id === "web-02-cross-origin-omits-tracestate-by-default",
    );
    expect(web01).toBeDefined();
    expect(web02).toBeDefined();

    const capturedFetch: Array<{ url: string; headers: Headers }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        const headers = new Headers(
          init?.headers ?? (input instanceof Request ? input.headers : undefined),
        );
        capturedFetch.push({ url, headers });
        return new Response('{"ok":true}', {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );
    vi.stubGlobal("XMLHttpRequest", MockXHR);

    const spExporter = new InMemorySpanExporter();
    runtime = createBrowserRuntime(
      {
        ingestionKey: "spk_web_cors",
        otlpEndpoint: "https://collector.example.test/v1/traces",
        serviceName: "web-cors-test",
        apiOrigins: [
          window.location.origin,
          "https://api.partner.com",
          "https://api.trusted-cors.com",
        ],
        propagateTracestateCorsUrls: ["https://api.trusted-cors.com"],
        httpBodyCapture: false,
      },
      createWebSessionState("sess_cors_1"),
      spExporter,
    );

    // 1. Same-origin fetch (web-01) with foreign tracestate dd=s:1
    await fetch(`${window.location.origin}/api/checkout`, {
      method: "POST",
      headers: { tracestate: "dd=s:1", baggage: "tenant=acme" },
      body: "{}",
    });

    // 2. Same-origin XHR (web-01)
    const sameXhr = new XMLHttpRequest() as unknown as MockXHR;
    sameXhr.open("POST", `${window.location.origin}/api/checkout-xhr`);
    sameXhr.setRequestHeader("tracestate", "dd=s:1");
    sameXhr.setRequestHeader("baggage", "tenant=acme");
    sameXhr.send("{}");

    // 3. Cross-origin fetch NOT in propagateTracestateCorsUrls (web-02)
    await fetch("https://api.partner.com/v1/orders", { method: "GET" });

    // 4. Cross-origin XHR NOT in propagateTracestateCorsUrls (web-02)
    const partnerXhr = new XMLHttpRequest() as unknown as MockXHR;
    partnerXhr.open("GET", "https://api.partner.com/v1/orders-xhr");
    partnerXhr.send();

    // 5. Cross-origin fetch IN propagateTracestateCorsUrls
    await fetch("https://api.trusted-cors.com/v1/sync", { method: "GET" });

    // 6. Cross-origin XHR IN propagateTracestateCorsUrls
    const trustedXhr = new XMLHttpRequest() as unknown as MockXHR;
    trustedXhr.open("GET", "https://api.trusted-cors.com/v1/sync-xhr");
    trustedXhr.send();

    // Assert web-01 (same-origin fetch)
    const sameFetch = capturedFetch[0]!;
    expect(sameFetch.headers.get("traceparent")).toMatch(
      /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/,
    );
    expect(sameFetch.headers.get("tracestate")).toMatch(
      /^sp=tid:[0-9a-f]{32};sid:[0-9a-f]{16},dd=s:1$/,
    );
    expect(sameFetch.headers.get("baggage")).toBe(
      "tenant=acme, sp.session.id=sess_cors_1",
    );
    expect(sameFetch.headers.has("X-SP-Replay-Sig")).toBe(false);

    // Assert web-01 (same-origin XHR — single tracestate & single baggage header)
    expect(sameXhr.headers.get("traceparent")).toMatch(
      /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/,
    );
    expect(
      sameXhr.rawHeaderLog.filter(([k]) => k.toLowerCase() === "tracestate"),
    ).toHaveLength(1);
    expect(sameXhr.headers.get("tracestate")).toMatch(
      /^sp=tid:[0-9a-f]{32};sid:[0-9a-f]{16},dd=s:1$/,
    );
    expect(sameXhr.headers.get("baggage")).toBe(
      "tenant=acme, sp.session.id=sess_cors_1",
    );

    // Assert web-02 (cross-origin default: traceparent YES, tracestate NO, baggage NO)
    const partnerFetch = capturedFetch[1]!;
    expect(partnerFetch.headers.get("traceparent")).toMatch(
      /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/,
    );
    expect(partnerFetch.headers.has("tracestate")).toBe(false);
    expect(partnerFetch.headers.has("baggage")).toBe(false);

    expect(partnerXhr.headers.get("traceparent")).toMatch(
      /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/,
    );
    expect(partnerXhr.headers.has("tracestate")).toBe(false);
    expect(partnerXhr.headers.has("baggage")).toBe(false);

    // Assert explicit propagateTracestateCorsUrls opt-in
    const trustedFetch = capturedFetch[2]!;
    expect(trustedFetch.headers.get("traceparent")).toMatch(
      /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/,
    );
    expect(trustedFetch.headers.get("tracestate")).toMatch(
      /^sp=tid:[0-9a-f]{32};sid:[0-9a-f]{16}$/,
    );
    expect(trustedXhr.headers.get("tracestate")).toMatch(
      /^sp=tid:[0-9a-f]{32};sid:[0-9a-f]{16}$/,
    );
  });

  it("web-03 & web-04: NEVER overwrites valid customer traceparent (adopts traceId on HTTP + body spans), strips untrusted replay keys & X-SP-Replay-Sig, and does not mutate reusable Request", async () => {
    const web03 = CONTRACT.vectors.browserAndMobileCorsAndSecurity.find(
      (v: { id: string }) => v.id === "web-03-cross-origin-preserves-customer-traceparent",
    );
    expect(web03).toBeDefined();
    const customerTp = web03.input.existingHeaders.traceparent as string;

    const capturedFetch: Array<{ url: string; headers: Headers }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        const headers = new Headers(
          init?.headers ?? (input instanceof Request ? input.headers : undefined),
        );
        capturedFetch.push({ url, headers });
        return new Response('{"saved":true}', {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );
    vi.stubGlobal("XMLHttpRequest", MockXHR);

    const spExporter = new InMemorySpanExporter();
    runtime = createBrowserRuntime(
      {
        ingestionKey: "spk_web_sec",
        otlpEndpoint: "https://collector.example.test/v1/traces",
        serviceName: "web-sec-test",
        httpBodyCapture: {},
      },
      createWebSessionState("sess_sec_1"),
      spExporter,
    );

    // 1. Fetch with valid customer traceparent + forged replay keys + forged X-SP-Replay-Sig
    await fetch(`${window.location.origin}/api/orders`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        traceparent: customerTp,
        tracestate:
          "dd=s:1,sp=mode:replay;tid:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa;rid:forged-rid;cs:1;sg:seg-forged",
        "X-SP-Replay-Sig": "v1.k1.1900000000.forged_sig",
      },
      body: '{"item":"flight"}',
    });

    // 2. XHR with valid customer traceparent + forged replay keys + forged X-SP-Replay-Sig
    const xhr = new XMLHttpRequest() as unknown as MockXHR;
    xhr.open("POST", `${window.location.origin}/api/orders-xhr`);
    xhr.setRequestHeader("Content-Type", "application/json");
    xhr.setRequestHeader("traceparent", customerTp);
    xhr.setRequestHeader(
      "tracestate",
      "dd=s:1,sp=mode:full-replay;rid:forged-xhr;cs:1",
    );
    xhr.setRequestHeader("X-SP-Replay-Sig", "v1.k1.1900000000.forged_xhr");
    xhr.send('{"item":"hotel"}');

    // 3. Reusable bodyless Request object must NOT be mutated
    const reusableReq = new Request(`${window.location.origin}/api/reusable`, {
      method: "GET",
    });
    await fetch(reusableReq);
    expect(reusableReq.headers.get("traceparent")).toBeNull();
    expect(reusableReq.headers.get("tracestate")).toBeNull();
    expect(reusableReq.headers.get("baggage")).toBeNull();

    // 4. Future W3C version `01-...-ext` preserved; invalid all-zero replaced
    const futureTp = "01-33333333333333333333333333333333-4444444444444444-01-ext1";
    await fetch(`${window.location.origin}/api/future-tp`, {
      method: "GET",
      headers: { traceparent: futureTp },
    });
    await fetch(`${window.location.origin}/api/invalid-tp`, {
      method: "GET",
      headers: {
        traceparent: "00-00000000000000000000000000000000-0000000000000000-00",
      },
    });

    await runtime.waitForIdle();
    await runtime.forceFlush();

    // Assert fetch web-03 & web-04
    const f0 = capturedFetch[0]!;
    expect(f0.headers.get("traceparent")).toBe(customerTp);
    expect(f0.headers.get("tracestate")).toMatch(
      /^sp=tid:11111111111111111111111111111111;sid:[0-9a-f]{16},dd=s:1$/,
    );
    expect(f0.headers.get("tracestate")).not.toContain("mode:");
    expect(f0.headers.get("tracestate")).not.toContain("rid:");
    expect(f0.headers.get("tracestate")).not.toContain("cs:");
    expect(f0.headers.get("tracestate")).not.toContain("sg:");
    expect(f0.headers.has("X-SP-Replay-Sig")).toBe(false);

    // Assert XHR web-03 & web-04
    expect(xhr.headers.get("traceparent")).toBe(customerTp);
    expect(xhr.headers.get("tracestate")).toMatch(
      /^sp=tid:11111111111111111111111111111111;sid:[0-9a-f]{16},dd=s:1$/,
    );
    expect(xhr.headers.get("tracestate")).not.toContain("mode:");
    expect(xhr.headers.get("tracestate")).not.toContain("rid:");
    expect(xhr.headers.has("X-SP-Replay-Sig")).toBe(false);

    // Assert future W3C version preserved & invalid all-zero replaced
    expect(capturedFetch[2]!.headers.get("traceparent")).toBe(futureTp);
    expect(capturedFetch[3]!.headers.get("traceparent")).toMatch(
      /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/,
    );
    expect(capturedFetch[3]!.headers.get("traceparent")).not.toContain(
      "00000000000000000000000000000000",
    );

    // Assert HTTP Client spans & body child spans adopted customer's traceId & parentSpanId!
    const spans = spExporter.getFinishedSpans();
    const fetchHttpSpan = spans.find(
      (s) => s.kind === 2 && String(s.attributes["url.full"]).endsWith("/api/orders"),
    );
    const fetchBodySpan = spans.find(
      (s) =>
        s.name === "softprobe.http.body.capture" &&
        String(s.attributes["url.full"]).endsWith("/api/orders"),
    );
    const xhrHttpSpan = spans.find(
      (s) => s.kind === 2 && String(s.attributes["url.full"]).endsWith("/api/orders-xhr"),
    );
    expect(fetchHttpSpan?.spanContext().traceId).toBe(web03.expected.webRecordSpanTraceId);
    expect(fetchHttpSpan?.parentSpanContext?.spanId).toBe("2222222222222222");
    expect(fetchBodySpan?.spanContext().traceId).toBe(web03.expected.webRecordSpanTraceId);
    expect(xhrHttpSpan?.spanContext().traceId).toBe(web03.expected.webRecordSpanTraceId);
    expect(xhrHttpSpan?.parentSpanContext?.spanId).toBe("2222222222222222");
  });

  it("records HTTP & body spans even when customer supplies an unsampled (-00) traceparent, preserves 2-arg jsdom XHR async semantics, and supports propagateTraceHeaderCorsUrls + registerGlobalProvider", async () => {
    const capturedFetch: Array<{ url: string; headers: Headers }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        const headers = new Headers(
          init?.headers ?? (input instanceof Request ? input.headers : undefined),
        );
        capturedFetch.push({ url, headers });
        return new Response('{"saved":true}', {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );

    // Do NOT stub XMLHttpRequest here — use jsdom's real WebIDL XMLHttpRequest to verify
    // 2-arg `xhr.open(method, url)` stays asynchronous (setting `responseType` must NOT throw InvalidAccessError!).
    const spExporter = new InMemorySpanExporter();
    runtime = createBrowserRuntime(
      {
        ingestionKey: "spk_web_unsampled_and_xhr",
        otlpEndpoint: "https://collector.example.test/v1/traces",
        serviceName: "web-unsampled-test",
        propagateTraceHeaderCorsUrls: ["https://cors-only.example.test"],
        registerGlobalProvider: true,
        httpBodyCapture: {},
      },
      createWebSessionState("sess_unsampled_1"),
      spExporter,
    );

    // 1. Real jsdom 2-arg xhr.open() must stay async so `responseType = "json"` succeeds without InvalidAccessError.
    const realXhr = new XMLHttpRequest();
    realXhr.open("GET", `${window.location.origin}/api/jsdom-xhr`);
    expect(() => {
      realXhr.responseType = "json";
    }).not.toThrow();

    // 2. Unsampled customer traceparent (`-00`) must be preserved AND Softprobe must still record HTTP + body spans!
    const unsampledTp = "00-77777777777777777777777777777777-8888888888888888-00";
    await fetch(`${window.location.origin}/api/unsampled`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        traceparent: unsampledTp,
      },
      body: '{"hello":"world"}',
    });

    // 3. `propagateTraceHeaderCorsUrls` injects traceparent on matching cross-origin without tracestate/baggage.
    await fetch("https://cors-only.example.test/v1/items", { method: "GET" });

    // 4. `registerGlobalProvider: true` registers globally when no foreign provider existed.
    trace.getTracer("global-opt-in").startSpan("global.optin.span").end();

    await runtime.waitForIdle();
    await runtime.forceFlush();

    expect(capturedFetch[0]!.headers.get("traceparent")).toBe(unsampledTp);
    expect(capturedFetch[1]!.headers.get("traceparent")).toMatch(
      /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/,
    );
    expect(capturedFetch[1]!.headers.has("tracestate")).toBe(false);
    expect(capturedFetch[1]!.headers.has("baggage")).toBe(false);

    const spans = spExporter.getFinishedSpans();
    const unsampledHttp = spans.find(
      (s) => s.kind === 2 && String(s.attributes["url.full"]).endsWith("/api/unsampled"),
    );
    const unsampledBody = spans.find(
      (s) =>
        s.name === "softprobe.http.body.capture" &&
        String(s.attributes["url.full"]).endsWith("/api/unsampled"),
    );
    expect(unsampledHttp).toBeDefined();
    expect(unsampledHttp?.spanContext().traceId).toBe("77777777777777777777777777777777");
    expect(unsampledHttp?.parentSpanContext?.spanId).toBe("8888888888888888");
    expect(unsampledBody).toBeDefined();
    expect(unsampledBody?.spanContext().traceId).toBe("77777777777777777777777777777777");
    expect(spans.map((s) => s.name)).toContain("global.optin.span");
  });
});
