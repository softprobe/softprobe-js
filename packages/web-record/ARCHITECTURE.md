# Browser telemetry architecture

## Goal

`@softprobe/web-record` captures rrweb recordings, standard browser HTTP spans, and optional route-scoped HTTP bodies. OpenTelemetry owns HTTP spans, context propagation, batching, and OTLP protobuf encoding. Softprobe owns the product configuration, session value, recording behavior, body privacy policy, and browser OTLP HTTP export transport.

## Consumer boundary

The application imports only the Softprobe package:

```ts
import { RecordSdk } from "@softprobe/web-record";

const recorder = RecordSdk.init({
  ingestionKey: agentIngestionKey,
  httpBodyCapture: {
    routes: [{
      method: "POST",
      path: "/api/orders",
      redactJsonPaths: ["$.payment.billingPostcode"],
    }],
  },
});

recorder.setSessionId(nextSessionId);
await recorder.flush();
recorder.stop();
```

`@opentelemetry/api`, `@opentelemetry/core`, `@opentelemetry/otlp-transformer`, `@opentelemetry/resources`, and `@opentelemetry/sdk-trace` are runtime dependencies of `@softprobe/web-record`. Consumers do not import OTel packages or configure a provider, instrumentation, or exporter.

## OpenTelemetry API reuse

`RecordSdk.init()` is the Softprobe facade around the official OpenTelemetry browser API. It translates the package's stable, product-level options into OTel resources, trace processors, Fetch/XHR instrumentation, and an OTLP exporter. This keeps OTel's provider and package versions bundled and compatible while the application has one import and one initialization point.

| `RecordSdk.init()` option | OpenTelemetry setup |
| --- | --- |
| `serviceName` | Resource `service.name` |
| `environment` | Resource `deployment.environment.name` |
| `httpBodyCapture.routes` / `apiOrigins` | Official Fetch/XHR `ignoreUrls` and `propagateTraceHeaderCorsUrls` (defaults to `window.location.origin` plus route origins) |
| `ingestionKey`, `otlp.tracesEndpoint` / `otlp.endpoint` | `BrowserOtlpProtoSpanExporter` endpoint and authorization header |
| generated or supplied session ID | Official session span processor; Softprobe adds `sp.session.id` for compatibility |
| `httpBodyCapture` | Softprobe extension, attached through official instrumentation hooks |

The SDK uses a private `@opentelemetry/sdk-trace` `TracerProvider` (with `AlwaysOnSampler`) for spans, batching, and OTLP protobuf encoding without registering global OTel APIs by default (`registerGlobalProvider: false`), ensuring conflict-free coexistence with customer browser OTel/RUM SDKs regardless of load order. `http-body-capture.ts` owns URL-aware `fetch` and `XMLHttpRequest` instrumentation directly so it can preserve existing valid customer `traceparent` headers, gate cross-origin `tracestate(sp=tid:...;sid:...)` injection via `propagateTracestateCorsUrls`, strip untrusted replay control keys / `X-SP-Replay-Sig`, merge same-origin `baggage(sp.session.id)`, and capture redacted JSON payloads.

## Ownership and data flow

- `RecordSdk` resolves the Agent key and managed OTLP destination, persists the tab session ID, collects and masks rrweb events, applies route privacy rules, and exposes `record()`, `flush()`, `stop()`, and `setSessionId()`.
- `browser-runtime.ts` creates a private `TracerProvider` (`@opentelemetry/sdk-trace`) with `AlwaysOnSampler`, `SoftprobeSessionAttributeProcessor`, `SpanLifecycleProcessor`, `BrowserSpanBatcher`, and `BrowserOtlpProtoSpanExporter` (encoding spans with `@opentelemetry/otlp-transformer`'s `ProtobufTraceSerializer`), without registering global OTel providers/propagators/context managers by default (`registerGlobalProvider: false`). `http-body-capture.ts` wraps `fetch` and `XMLHttpRequest` directly with URL-aware non-overwriting `traceparent` propagation, CORS-gated `tracestate(sp=tid:...;sid:...)`, same-origin `baggage(sp.session.id)`, strict client security stripping of replay keys / `X-SP-Replay-Sig`, and redacted JSON body capture. The protobuf exporter matches TheLake's supported OTLP wire format.
- `resolveEffectiveOrigins` derives exact-origin filters from `window.location.origin` plus any origin declared on `httpBodyCapture.routes` (or from `apiOrigins` when explicitly provided). Traced origins (and explicit `propagateTraceHeaderCorsUrls`) receive W3C `traceparent` (never overwriting an existing valid `traceparent`, adopting its `traceId` instead). Same-origin requests (and explicit `propagateTracestateCorsUrls`) receive `tracestate(sp=tid:...;sid:...)` preserving foreign vendors; same-origin requests within allowed origins also merge `sp.session.id` into W3C `baggage`. Requests outside traced origins and the collector endpoint are ignored. URL attributes omit query strings and fragments.
- `SoftprobeSessionAttributeProcessor` writes both `session.id` and `sp.session.id` when each span starts. The session provider reads the current tab session ID at span start, so an in-flight HTTP span keeps its original session.
- rrweb batches are internal OTel spans named `softprobe.web.recording` with `sp.observation.type=recording`, `sp.recording.batch_index`, and a `sp.recording.batch` event containing the batch. OTel generates IDs and encodes the OTLP payload.
- `SpanLifecycleProcessor` tracks active HTTP and body spans. `flush()` ends a pending rrweb batch, waits for already-started requests and body children, then calls `BrowserSpanBatcher.forceFlush()`. `setSessionId()` drains that work before changing the provider's current value.

## HTTP body capture

`http-body-capture.ts` wraps `globalThis.fetch` and `XMLHttpRequest.prototype.{open, setRequestHeader, send}` to own HTTP client spans, URL-aware header propagation, and redacted JSON body capture:

- Existing valid `traceparent` headers are preserved verbatim and adopted as the HTTP client span's parent context (`traceId` + `parentSpanId`).
- `tracestate` emits only `sp=tid:<traceId>;sid:<spanId>` (never `mode`/`rid`/`cs`/`sg`/`fl`/`dp`), placed first per W3C §3.5 with 32/512/>128 trimming, gated to same-origin + `propagateTracestateCorsUrls`. `X-SP-Replay-Sig` is never read, minted, or forwarded.
- Only JSON responses (`application/json` / `+json`) are cloned for async body reading (non-JSON streams like SSE/binary are never cloned). Default cap is 64 KiB (256 KiB max), with built-in and JSONPath redaction before attaching to the child `softprobe.http.body.capture` span.
- The child `softprobe.http.body.capture` span is started before the HTTP client span ends so `waitForIdle()` always waits for streaming response capture to settle.

The child span is needed because the official instrumentation hooks are synchronous, while reading a Fetch response body completes asynchronously. The child preserves parentage without delaying the application's response or trying to modify an already-ended OTel HTTP span. The XHR path uses the same child-span shape so body capture has one consistent representation across Fetch and XHR.

## Removed implementation

`http-interceptor.ts` and the hand-built JSON `otlp.ts` serializer are removed. There is one HTTP-span owner: the official OTel Fetch/XHR instrumentation. Trace IDs, propagation, semantic HTTP attributes, batching, and OTLP protobuf encoding come from OpenTelemetry.

## Tradeoffs

- The official browser packages currently use experimental package versions. `@softprobe/web-record` pins the browser SDK, instrumentation, OTel API, trace SDK, and protobuf transformer to compatible exact versions.
- Bodies appear on a child span so OTel's HTTP span stays owned by the official instrumentation. Explorer should display child spans with their parents.
- `otlp-exporter.ts` sends protobuf payloads via `fetch` with `keepalive: false` while the page is visible, drains response bodies immediately, and reserves `keepalive: true` (with automatic `keepalive: false` fallback on `TypeError`) for small hidden-page unload flushes so Chromium's 64 KiB cumulative renderer `keepalive` quota is never exhausted during active sessions. `pagehide` flushing still remains best-effort; upload status can report `incomplete` during navigation.
- On exporter failure, the SDK restores the rrweb event batch for retry. A transport failure can occur after a collector accepted data, so retrying that batch can produce a duplicate recording span, as with any ambiguous HTTP export result.

## References

- [OpenTelemetry Browser SDK](https://github.com/open-telemetry/opentelemetry-browser/tree/main/packages/sdk)
- [OpenTelemetry browser Fetch/XHR instrumentations](https://github.com/open-telemetry/opentelemetry-browser/tree/main/packages/instrumentation)
- [OpenTelemetry HTTP semantic conventions](https://github.com/open-telemetry/semantic-conventions/blob/main/docs/http/http-spans.md)
