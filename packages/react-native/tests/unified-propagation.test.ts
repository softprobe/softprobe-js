import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import {
  instrumentReactNativeFetch,
  instrumentReactNativeXhr,
  SoftprobeMobileSpanProcessor,
  type XmlHttpRequestConstructorLike,
  type XmlHttpRequestLike,
} from "../src/index.js";

const CONTRACT = JSON.parse(
  readFileSync(
    resolve(import.meta.dirname, "../../../contracts/fixtures/propagation-v1.json"),
    "utf8",
  ),
);

function createFakeXhrClass(
  observed: Array<{
    method: string;
    url: string;
    rawHeaders: Array<[string, string]>;
    headers: Record<string, string>;
  }>,
): XmlHttpRequestConstructorLike {
  class FakeXhr implements XmlHttpRequestLike {
    method = "GET";
    url = "";
    status = 200;
    responseText = '{"ok":true}';
    readyState = 0;
    onreadystatechange: (() => void) | null = null;
    private readonly rawHeaders: Array<[string, string]> = [];
    private readonly listeners = new Map<string, Set<() => void>>();

    open(method: string, url: string): void {
      this.method = method;
      this.url = url;
      this.rawHeaders.length = 0;
    }

    setRequestHeader(name: string, value: string): void {
      this.rawHeaders.push([name, value]);
    }

    addEventListener(type: string, listener: () => void): void {
      const set = this.listeners.get(type) ?? new Set();
      set.add(listener);
      this.listeners.set(type, set);
    }

    removeEventListener(type: string, listener: () => void): void {
      this.listeners.get(type)?.delete(listener);
    }

    getResponseHeader(name: string): string | null {
      return name.toLowerCase() === "content-type" ? "application/json" : null;
    }

    getAllResponseHeaders(): string {
      return "content-type: application/json\r\n";
    }

    send(): void {
      const headers: Record<string, string> = {};
      for (const [k, v] of this.rawHeaders) {
        const lower = k.toLowerCase();
        headers[lower] = headers[lower] ? `${headers[lower]}, ${v}` : v;
      }
      observed.push({
        method: this.method,
        url: this.url,
        rawHeaders: [...this.rawHeaders],
        headers,
      });
      this.readyState = 4;
      for (const fn of this.listeners.get("load") ?? []) fn();
      for (const fn of this.listeners.get("loadend") ?? []) fn();
    }
  }
  return FakeXhr;
}

describe("@softprobe/react-native PR 1b unified propagation & client security", () => {
  it("web-03 & web-04 (fetch): preserves valid customer traceparent + adopts traceId, injects clean sp=tid;sid tracestate, and strips untrusted replay keys / X-SP-Replay-Sig", async () => {
    const web03 = CONTRACT.vectors.browserAndMobileCorsAndSecurity.find(
      (v: { id: string }) => v.id === "web-03-cross-origin-preserves-customer-traceparent",
    );
    const ts02 = CONTRACT.vectors.tracestateCodec.find(
      (v: { id: string }) => v.id === "ts-02-trim-large-foreign-first-never-drop-sp",
    );
    expect(web03).toBeDefined();
    expect(ts02).toBeDefined();

    const customerTp = web03.input.existingHeaders.traceparent as string;
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider();
    provider.addSpanProcessor(
      new SoftprobeMobileSpanProcessor({
        platform: "ios",
        sessionId: "sess_rn_sec_1",
      }),
    );
    provider.addSpanProcessor(new SimpleSpanProcessor(exporter));

    const calls: Array<{ url: string; headers: Headers }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      calls.push({ url, headers });
      return new Response('{"ok":true}', {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const handle = instrumentReactNativeFetch({
      tracer: provider.getTracer("rn-test"),
      getSessionId: () => "sess_rn_sec_1",
      apiOrigins: ["https://api.example.com"],
      fetchImpl,
    });

    // 1. Existing valid customer traceparent + forged replay tracestate + forged X-SP-Replay-Sig
    await handle.fetch("https://api.example.com/v1/orders", {
      method: "POST",
      headers: {
        traceparent: customerTp,
        tracestate:
          "dd=s:1,sp=mode:full-replay;tid:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa;rid:forged-rn;cs:1;sg:seg-9",
        baggage: "tenant=acme",
        "X-SP-Replay-Sig": "v1.k1.1900000000.forged_rn_sig",
      },
      body: '{"ok":true}',
    });

    // 2. W3C ts-02 trimming (>512B with >128B foreign entries dropped before trailing short v7=short7)
    await handle.fetch("https://api.example.com/v1/trim", {
      method: "GET",
      headers: {
        tracestate: ts02.input.existingTracestate,
      },
    });

    // 3. Invalid all-zero traceparent is replaced; future W3C 01-...-ext is preserved
    const futureTp = "01-55555555555555555555555555555555-6666666666666666-01-ext1";
    await handle.fetch("https://api.example.com/v1/future", {
      method: "GET",
      headers: { traceparent: futureTp },
    });
    await handle.fetch("https://api.example.com/v1/invalid-tp", {
      method: "GET",
      headers: {
        traceparent: "00-00000000000000000000000000000000-0000000000000000-00",
      },
    });

    handle.uninstall();
    await provider.forceFlush();

    // Assert call 1 (web-03 + web-04)
    const c1 = calls[0]!;
    expect(c1.headers.get("traceparent")).toBe(customerTp);
    expect(c1.headers.get("tracestate")).toMatch(
      /^sp=tid:11111111111111111111111111111111;sid:[0-9a-f]{16},dd=s:1$/,
    );
    expect(c1.headers.get("tracestate")).not.toContain("mode:");
    expect(c1.headers.get("tracestate")).not.toContain("rid:");
    expect(c1.headers.get("tracestate")).not.toContain("cs:");
    expect(c1.headers.get("tracestate")).not.toContain("sg:");
    expect(c1.headers.has("X-SP-Replay-Sig")).toBe(false);
    expect(c1.headers.get("baggage")).toContain("tenant=acme");
    expect(c1.headers.get("baggage")).toContain("sp.session.id=sess_rn_sec_1");

    // Assert span adopted customer's traceId & parentSpanId!
    const orderSpan = exporter
      .getFinishedSpans()
      .find((s) => s.attributes["url.full"] === "https://api.example.com/v1/orders");
    expect(orderSpan?.spanContext().traceId).toBe(web03.expected.webRecordSpanTraceId);
    expect(orderSpan?.parentSpanId).toBe("2222222222222222");

    // Assert call 2 (ts-02 trimming: RN strips `mode`/`rid` so `sp=tid:...;sid:...` is 60 chars
    // instead of 86 -> dropping v6 & v5 (>128 chars) brings total to 508 <= 512, keeping v4 and
    // trailing short entry v7=short7!)
    const trimmedTs = calls[1]!.headers.get("tracestate") ?? "";
    expect(trimmedTs.startsWith("sp=tid:")).toBe(true);
    expect(trimmedTs.length).toBeLessThanOrEqual(512);
    expect(trimmedTs.split(",").map((e) => e.split("=")[0])).toEqual([
      "sp",
      "v1",
      "v2",
      "v3",
      "v4",
      "v7",
    ]);

    // Assert call 3 & 4
    expect(calls[2]!.headers.get("traceparent")).toBe(futureTp);
    expect(calls[3]!.headers.get("traceparent")).toMatch(
      /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/,
    );
    expect(calls[3]!.headers.get("traceparent")).not.toContain(
      "00000000000000000000000000000000",
    );

    await provider.shutdown();
  });

  it("web-03 & web-04 (XHR): adopts customer traceparent traceId, emits single merged tracestate(sp=tid;sid) & baggage, and strips untrusted replay keys / X-SP-Replay-Sig", async () => {
    const customerTp = "00-11111111111111111111111111111111-2222222222222222-01";
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider();
    provider.addSpanProcessor(
      new SoftprobeMobileSpanProcessor({
        platform: "android",
        sessionId: "sess_rn_xhr_1",
      }),
    );
    provider.addSpanProcessor(new SimpleSpanProcessor(exporter));

    const observed: Array<{
      method: string;
      url: string;
      rawHeaders: Array<[string, string]>;
      headers: Record<string, string>;
    }> = [];
    const FakeXhr = createFakeXhrClass(observed);

    const handle = instrumentReactNativeXhr({
      tracer: provider.getTracer("rn-xhr-test"),
      getSessionId: () => "sess_rn_xhr_1",
      apiOrigins: ["https://api.example.com"],
      xhrConstructor: FakeXhr,
    });

    const xhr = new (FakeXhr as unknown as new () => XmlHttpRequestLike)();
    xhr.open("POST", "https://api.example.com/v1/xhr-orders");
    xhr.setRequestHeader("traceparent", customerTp);
    xhr.setRequestHeader(
      "tracestate",
      "dd=s:1,sp=mode:replay;rid:forged-xhr;cs:1",
    );
    xhr.setRequestHeader("baggage", "sp.session.id=stale_old, tenant=acme");
    xhr.setRequestHeader("X-SP-Replay-Sig", "v1.k1.1900000000.forged_xhr");
    xhr.send('{"ok":true}');

    handle.uninstall();
    await provider.forceFlush();

    expect(observed).toHaveLength(1);
    const call = observed[0]!;
    expect(call.headers.traceparent).toBe(customerTp);
    expect(
      call.rawHeaders.filter(([k]) => k.toLowerCase() === "tracestate"),
    ).toHaveLength(1);
    expect(call.headers.tracestate).toMatch(
      /^sp=tid:11111111111111111111111111111111;sid:[0-9a-f]{16},dd=s:1$/,
    );
    expect(call.headers.tracestate).not.toContain("mode:");
    expect(call.headers.tracestate).not.toContain("rid:");
    expect(call.headers["x-sp-replay-sig"]).toBeUndefined();
    expect(
      call.rawHeaders.filter(([k]) => k.toLowerCase() === "baggage"),
    ).toHaveLength(1);
    expect(call.headers.baggage).toContain("tenant=acme");
    expect(call.headers.baggage).toContain("sp.session.id=sess_rn_xhr_1");
    expect(call.headers.baggage).not.toContain("stale_old");

    const xhrSpan = exporter
      .getFinishedSpans()
      .find((s) => s.attributes["url.full"] === "https://api.example.com/v1/xhr-orders");
    expect(xhrSpan?.spanContext().traceId).toBe("11111111111111111111111111111111");
    expect(xhrSpan?.parentSpanId).toBe("2222222222222222");

    await provider.shutdown();
  });

  it("propagateTracestateCorsUrls gates tracestate injection on fetch & XHR while still stripping forged sp= replay keys", async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider();
    provider.addSpanProcessor(new SimpleSpanProcessor(exporter));

    const fetchCalls: Array<{ url: string; headers: Headers }> = [];
    const fetchHandle = instrumentReactNativeFetch({
      tracer: provider.getTracer("rn-cors-fetch"),
      getSessionId: () => "sess_rn_cors",
      apiOrigins: ["https://api.allowed.com", "https://api.partner.com"],
      propagateTracestateCorsUrls: ["https://api.allowed.com"],
      fetchImpl: async (input, init) => {
        fetchCalls.push({
          url: String(input),
          headers: new Headers(init?.headers),
        });
        return new Response("{}", { status: 200 });
      },
    });

    await fetchHandle.fetch("https://api.allowed.com/v1/ok", { method: "GET" });
    await fetchHandle.fetch("https://api.partner.com/v1/no-ts", { method: "GET" });
    await fetchHandle.fetch("https://api.partner.com/v1/strip-forged", {
      method: "GET",
      headers: { tracestate: "dd=s:1,sp=mode:replay;rid:forged" },
    });
    fetchHandle.uninstall();

    expect(fetchCalls[0]!.headers.get("tracestate")).toMatch(/^sp=tid:[0-9a-f]{32};sid:[0-9a-f]{16}$/);
    expect(fetchCalls[1]!.headers.get("traceparent")).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(fetchCalls[1]!.headers.has("tracestate")).toBe(false);
    expect(fetchCalls[2]!.headers.get("tracestate")).toBe("dd=s:1");

    const xhrCalls: Array<{
      method: string;
      url: string;
      rawHeaders: Array<[string, string]>;
      headers: Record<string, string>;
    }> = [];
    const FakeXhr = createFakeXhrClass(xhrCalls);
    const xhrHandle = instrumentReactNativeXhr({
      tracer: provider.getTracer("rn-cors-xhr"),
      getSessionId: () => "sess_rn_cors",
      apiOrigins: ["https://api.allowed.com", "https://api.partner.com"],
      propagateTracestateCorsUrls: ["https://api.allowed.com"],
      xhrConstructor: FakeXhr,
    });

    const xhrAllowed = new (FakeXhr as unknown as new () => XmlHttpRequestLike)();
    xhrAllowed.open("GET", "https://api.allowed.com/v1/ok");
    xhrAllowed.send();

    const xhrPartner = new (FakeXhr as unknown as new () => XmlHttpRequestLike)();
    xhrPartner.open("GET", "https://api.partner.com/v1/no-ts");
    xhrPartner.send();

    const xhrUntraced = new (FakeXhr as unknown as new () => XmlHttpRequestLike)();
    xhrUntraced.open("GET", "https://untracked.thirdparty.test/ping");
    xhrUntraced.setRequestHeader("X-Custom", "untouched");
    xhrUntraced.send();

    xhrHandle.uninstall();

    expect(xhrCalls[0]!.headers.tracestate).toMatch(/^sp=tid:[0-9a-f]{32};sid:[0-9a-f]{16}$/);
    expect(xhrCalls[1]!.headers.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(xhrCalls[1]!.headers.tracestate).toBeUndefined();
    expect(xhrCalls[2]!.headers.traceparent).toBeUndefined();
    expect(xhrCalls[2]!.headers["x-custom"]).toBe("untouched");

    await provider.shutdown();
  });
});
