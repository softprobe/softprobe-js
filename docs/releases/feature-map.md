# SDK release feature map

The next GitHub Release publishes all eleven workspaces together.
The registry check accepts packages with a prerelease tag and stops if any
package is missing. The [initial publish](../../README.md#release) of
`@softprobe/injection` set both `bootstrap` and `latest` to `0.3.1-bootstrap.0`.
Verify that the first stable release moves `latest` to its version.

| User-visible result | Implementation | Evidence to check |
| --- | --- | --- |
| A published GitHub Release starts the release | `.github/workflows/release.yml` trigger: `release.published` | Workflow run is associated with the requested release tag |
| The tag sets a consistent version | `Validate and extract version` and `Set package versions` in `release.yml` | Tag is `vX.Y.Z`; the publish logs show that version for every package |
| These eleven packages are published | `packages/tracing`, `packages/langchain`, `packages/vercel-ai-sdk`, `packages/opencode-plugin`, `packages/pi`, `packages/opencode-blackbox`, `packages/blackbox`, `packages/react-native`, `packages/web-record`, `packages/e2e`, and `packages/injection` in `release.yml` | Each package has the release version in npm |
| Dependent SDKs install the matching core SDK | `Set package versions` pins `@softprobe/tracing` to the release version; publish order starts with tracing | Published package metadata declares the same `@softprobe/tracing` version |
| The browser session recorder ships as one package | `packages/web-record/package.json`; there is no `packages/web` workspace | `@softprobe/web-record` tarball and npm metadata exist; no `@softprobe/web` publish step exists |
| An embedded OpenCode V2 host controls session capture | `observeOpenCodeV2` in `packages/opencode-plugin/src/v2.ts` and `SoftprobeClient` in `packages/tracing/src/client.ts` | The npm package exports the observer. A subagent shares the root session and links to its spawning tool, metadata-only capture omits content, and explicit unauthenticated HTTP ingest reaches the configured endpoint. |
| Production browser setup omits the OTLP URL and origin list | shared OTLP config in `packages/web-record/src/sdk.ts`; `resolveEffectiveOrigins` in `packages/web-record/src/http-body-capture.ts` | An init without `otlp.tracesEndpoint` posts to `https://blackbox.softprobe.ai/v1/traces`; an init without `apiOrigins` traces `window.location.origin` plus any origin declared on `httpBodyCapture.routes` |
| Minimal browser init captures redacted same-origin JSON bodies, keeps OTel low-cardinality client span names, injects same-origin W3C `baggage` (`sp.session.id`), and adopts host session IDs by default; route allowlists support `*` wildcards and scope JSON body cloning without suppressing `traceparent` on unlisted routes | `RecordSdk.init` and `discoverHostSessionId` in `packages/web-record/src/sdk.ts`; `createHttpBodyCaptureHooks` in `packages/web-record/src/http-body-capture.ts`; `createUrlFilter` in `packages/web-record/src/browser-runtime.ts` | An init with only `ingestionKey` captures redacted same-origin JSON bodies up to 64 KiB on `softprobe.http.body.capture`, keeps standard low-cardinality OTel Fetch and XHR client `span.name` (`{method}` with `url.template` attribute attached when a configured wildcard route pattern matched, never raw `url.pathname` with high-cardinality IDs), merges `sp.session.id` into same-origin `baggage` headers without cross-origin preflights, and adopts session IDs from `sessionStorage`, `/sessions/:id` paths, and `/sessions` JSON responses; passing `httpBodyCapture.routes` restricts JSON body cloning to matched route paths while preserving lightweight HTTP client spans and `traceparent` propagation across allowed origins |
| Pre-bundled browser script auto-initializes from `<script data-ingestion-key="...">` | `autoInitFromScript` in `packages/web-record/src/browser.ts`; `dist/browser.js` in `packages/web-record/package.json` | `dist/browser.js` is built into the package and calls `RecordSdk.init` when loaded from a `<script data-ingestion-key="...">` element |
| Browser capture can send protobuf to an explicit same-origin gateway without a client key | `RecordSdk.init` and `BrowserOtlpProtoSpanExporter` in `packages/web-record/src/` | Browser requests reach the same-origin OTLP endpoint without a workspace bearer header, and the gateway adds the workspace key on the server. Direct cross-origin export still needs a key. |
| Fast navigation preserves pending telemetry for a cross-origin collector | `BrowserOtlpProtoSpanExporter` and `UnloadSpillQueue` in `packages/web-record/src/` | A departing page buffers pending spans in session storage, and the next page sends those spans with their original trace and span IDs |
| Vercel AI integration maps operation spans to `agent`, automatically extracts incoming HTTP `traceparent` and `session.id`, propagates outgoing `traceparent` / `tracestate(sp=)` / `baggage` / `X-SP-Replay-Sig` to downstream services without overwriting customer `traceparent` or hijacking customer OTel SDKs (`registerProvider: false` by default), omits `gen_ai.conversation.id` when no session ID exists, and supports one-call init (pass `telemetry.tracer` for AI SDK v6 `experimental_telemetry`, or opt into `registerProvider: true` for greenfield apps) | `createSoftprobeObservationAttributes`, `installIncomingHttpContextPropagation`, and `initVercelAiTelemetry` in `packages/vercel-ai-sdk/src/integration.ts`; `SoftprobeClient` in `packages/tracing/src/client.ts` | Top-level operation spans emit `sp.observation.type="agent"` and set `session.id` / `sp.session.id` / `gen_ai.conversation.id` only when an explicit or propagated session ID is present (never falling back to `traceId` in `gen_ai.conversation.id`); outgoing Node `fetch` and `http`/`https` client calls propagate active context without overwriting customer `traceparent` or tagging Softprobe OTLP trace uploads; `SoftprobeClient` defaults to `registerProvider: false` so customer OTel SDKs are never hijacked |
| Vercel AI reports provider-visible reasoning under the model call | `SoftprobeVercelAiSpanProcessor` in `packages/vercel-ai-sdk/src/integration.ts` | The generation retains its approved output. Each visible reasoning part has one child `vercel-ai.generation.reasoning` with the same trace and session. Omitted, empty, or disabled output creates no reasoning child. |
| npm verifies the GitHub workflow identity | `permissions.id-token: write`; npm Trusted Publishing; no `NODE_AUTH_TOKEN` or `setup-node` `registry-url` | Successful publish logs show npm provenance; no token is added to the job |
| `main` records the released versions | `Sync package versions to main` in `release.yml` | A workflow commit sets all eleven package versions and restores `@softprobe/tracing` dependency ranges to `*` where configured |

## Package set

| Workspace | npm package | Published by release workflow |
| --- | --- | --- |
| `packages/tracing` | `@softprobe/tracing` | Yes; first |
| `packages/langchain` | `@softprobe/langchain` | Yes |
| `packages/vercel-ai-sdk` | `@softprobe/vercel-ai-sdk` | Yes |
| `packages/opencode-plugin` | `@softprobe/opencode-plugin` | Yes |
| `packages/pi` | `@softprobe/pi` | Yes |
| `packages/opencode-blackbox` | `@softprobe/opencode-blackbox` | Yes |
| `packages/blackbox` | `@softprobe/blackbox` | Yes |
| `packages/react-native` | `@softprobe/react-native` | Yes |
| `packages/web-record` | `@softprobe/web-record` | Yes |
| `packages/e2e` | `@softprobe/e2e` | Yes |
| `packages/injection` | `@softprobe/injection` | Yes, after `@softprobe/e2e` |

The former `packages/web` workspace was removed in PR #17. Do not restore it
to the publish loop: the v0.1.8 workflow published the five-package set that
existed then, then failed with `ENEEDAUTH` when it tried to publish the removed
package.

### Replay-marked browser requests

The Playwright entry point shares one trace ledger for bound browser
and API POSTs. [The replay check](../../packages/e2e/test/integration/replay.test.ts)
covers retries, redirects, conflicting context, W3C propagation and teardown.
Tracing works without installing `@softprobe/injection`.

### Shared web trace windows

The root web fixture exposes its current browser attempt to
`bindWebAttempt`. Browser taps and API requests share that attempt's
ledger, including inside a trace window. The [web integration
test](../../packages/e2e/test/integration/headless-chromium.test.ts)
checks the outbound trace ID and isolated cleanup. This public package
has no dependency on a callback engine.

### Twright Markdown tests

[`@softprobe/e2e/twright`](../../packages/e2e/README.md#twright) exposes the
flow lifecycle, planners, Watch and suite runners from the installed executable.
The [SDK checks](../../packages/e2e/test/unit/twright.test.ts) exercise runtime
discovery and the missing-binary error. After building, run
`npm test -w @softprobe/e2e -- twright`. To verify the packaged SDK,
put the real `twright` executable on PATH in a clean consumer, run
`twright init` and use `loadWorkspace` to read its starter case.
Run the same case with `runPlaywrightFlow` and check that hooks receive the
caller’s browser context. All other SDK entry points work without the executable.

### Twright browser journeys

[`@softprobe/injection/twright`](../../packages/injection/README.md#twright)
binds the Twright browser context before navigation. The scenario chooses
responses synchronously and checks delivery receipts before the flow passes.
The [browser fixture](../../packages/injection/test/suite/twright.spec.ts)
retries a failed payment in one session. Each submission gets a fresh trace
and replay ID. Verification reconciles both replay IDs with the completed
requests and their delivery receipts. The fixture also checks missing or
failed verification, exact failure messages and cleanup after a failed start.
Negative controls reject missing, blank or non-string messages.
Run `npm run browser -w @softprobe/injection` after building. The fixture
imports the package subpath without installing Twright. Applications
use the Twright executable and `@softprobe/e2e/twright` to run Markdown flows.

### Reused mobile devices

`@softprobe/e2e/mobile` supplies app launch arguments for one attempt.
Run the mobile proxy tests to check startup, stale binding rejection and
a fresh replay ID per bound POST. A restart with the same arguments retains the owner.

### Dependency injection

[`@softprobe/injection`](../../packages/injection) verifies the response a service
received for a test request. The Node entry point works without browser or
mobile packages. The adapters use `@softprobe/e2e` from the same release.
The Playwright, web and native fixtures compare a selected response with
the delivery receipt and reject missing or unexpected deliveries.
[Session checks](../../packages/injection/test/channel.test.ts) verify a single registration,
per-request replay IDs and reconciliation of dispatched roots at seal time.
