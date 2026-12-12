import { afterEach, describe, expect, it, vi } from "vitest";
import { context, propagation, trace } from "@opentelemetry/api";
import { RecordSdk } from "../src/sdk.js";

const COLLECTOR_URL = new URL("/v1/traces", location.origin).href;

function setVisibilityState(state: "visible" | "hidden"): void {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => state,
  });
}

afterEach(() => {
  trace.disable();
  context.disable();
  propagation.disable();
  sessionStorage.clear();
  setVisibilityState("visible");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("RecordSdk multi-page unload and sessionStorage spill integration", () => {
  it("dispatches small spans synchronously with keepalive=true on pagehide, spills >28 KiB spans to sessionStorage, and drains them on next page init", async () => {
    const collectorRequests: Array<{ keepalive: boolean | undefined; byteLength: number }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === COLLECTOR_URL) {
          const body = init?.body as Uint8Array;
          collectorRequests.push({
            keepalive: init?.keepalive,
            byteLength: body.byteLength,
          });
        }
        return new Response(null, { status: 200 });
      }),
    );

    const page1 = RecordSdk.init({
      ingestionKey: "spk_test",
      otlpEndpoint: COLLECTOR_URL,
      serviceName: "travel-ota-web",
      sessionId: "session-mpa-1",
      manual: true,
    });

    const tracer = (page1 as unknown as { browserRuntime: { tracer: ReturnType<typeof trace.getTracer> } }).browserRuntime.tracer;
    const uiSpan = tracer.startSpan("softprobe.ui.action");
    uiSpan.setAttribute("sp.ui.action.summary", 'tap button "Search"');
    uiSpan.end();

    const searchFetchSpan = tracer.startSpan("POST");
    searchFetchSpan.setAttribute("http.request.method", "POST");
    searchFetchSpan.setAttribute("http.response.body", "f".repeat(42 * 1024));
    searchFetchSpan.end();

    window.dispatchEvent(new Event("pagehide"));

    // Small UI span must be dispatched synchronously with keepalive=true before any await.
    expect(collectorRequests).toHaveLength(1);
    expect(collectorRequests[0]?.keepalive).toBe(true);
    expect(collectorRequests[0]?.byteLength).toBeLessThanOrEqual(28 * 1024);

    // Oversized search span must be spilled synchronously into sessionStorage.
    const storedRaw = sessionStorage.getItem("_sp_unload_queue:travel-ota-web");
    expect(storedRaw).toBeTruthy();
    const storedEntries = JSON.parse(storedRaw!);
    expect(storedEntries).toHaveLength(1);
    expect(storedEntries[0].byteLength).toBeGreaterThan(28 * 1024);

    // Second pagehide / hidden visibilitychange must not duplicate anything.
    setVisibilityState("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(collectorRequests).toHaveLength(1);

    // Simulate a fresh page load resetting OTel globals while preserving sessionStorage.
    trace.disable();
    context.disable();
    propagation.disable();
    setVisibilityState("visible");
    RecordSdk.init({
      ingestionKey: "spk_test",
      otlpEndpoint: COLLECTOR_URL,
      serviceName: "travel-ota-web",
      manual: true,
    });

    await vi.waitFor(() => expect(collectorRequests).toHaveLength(2));
    expect(collectorRequests[1]?.keepalive).toBe(false);
    expect(collectorRequests[1]?.byteLength).toBeGreaterThan(28 * 1024);
    await vi.waitFor(() =>
      expect(sessionStorage.getItem("_sp_unload_queue:travel-ota-web")).toBeNull(),
    );
  });

  it("hands an in-flight cross-origin export to the next document when navigation interrupts it", async () => {
    let finishOriginalUpload: (response: Response) => void = () => undefined;
    const originalUpload = new Promise<Response>(resolve => { finishOriginalUpload = resolve; });
    const upload = vi.fn()
      .mockReturnValueOnce(originalUpload)
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", upload);
    const endpoint = "https://collector.example.test/v1/traces";
    const options = { ingestionKey: "spk_test", otlpEndpoint: endpoint, serviceName: "travel-ota-web", manual: true };
    const recorder = RecordSdk.init(options);
    const tracer = (recorder as unknown as { browserRuntime: { tracer: ReturnType<typeof trace.getTracer> } }).browserRuntime.tracer;
    tracer.startSpan("POST").end();
    let flush: Promise<boolean> | undefined;
    try {
      flush = recorder.flush();
      await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
      window.dispatchEvent(new Event("pagehide"));
      setVisibilityState("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      const queueKey = "_sp_unload_queue:travel-ota-web";
      const queue = JSON.parse(sessionStorage.getItem(queueKey) ?? "[]");
      expect(queue).toHaveLength(1);
      expect(upload).toHaveBeenCalledTimes(1);

      RecordSdk.init(options);
      await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
      expect(upload.mock.calls[1]?.[1].body).toEqual(upload.mock.calls[0]?.[1].body);
      await vi.waitFor(() => expect(sessionStorage.getItem(queueKey)).toBeNull());
    } finally {
      finishOriginalUpload(new Response(null, { status: 400 }));
      await flush;
    }
  });

  it("sends cold cross-origin spans after the same page becomes visible", async () => {
    const upload = vi.fn(async (_url: RequestInfo | URL, _options?: RequestInit) =>
      new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", upload);
    const recorder = RecordSdk.init({
      ingestionKey: "spk_test",
      otlpEndpoint: "https://collector.example.test/v1/traces",
      serviceName: "travel-ota-web",
      manual: true,
    });
    const tracer = (recorder as unknown as { browserRuntime: { tracer: ReturnType<typeof trace.getTracer> } }).browserRuntime.tracer;
    tracer.startSpan("POST").end();
    await Promise.resolve();

    setVisibilityState("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(sessionStorage.getItem("_sp_unload_queue:travel-ota-web")).toBeTruthy();
    expect(upload).not.toHaveBeenCalled();

    setVisibilityState("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(sessionStorage.getItem("_sp_unload_queue:travel-ota-web")).toBeNull());
    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload.mock.calls[0]?.[1]?.keepalive).toBe(false);
  });
});
