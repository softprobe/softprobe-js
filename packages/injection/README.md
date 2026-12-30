# @softprobe/injection

Choose how a dependency responds during a test and verify what the service
received. The Node driver runs your callback locally. It can return JSON,
raw text, a read timeout, or a failure. Each test gets its own session.

## Build and install

Use Node.js 24.15 or later and npm. Until the first release, build the driver and
its adapters together from this repository. The published
`@softprobe/e2e@0.3.0` lacks the attempt bindings.

Run these commands at the root of `softprobe-js`. Keep the same shell open.

```sh
npm ci
npm run build -w @softprobe/tracing -w @softprobe/e2e -w @softprobe/injection
packs=$(mktemp -d)
npm pack -w @softprobe/tracing -w @softprobe/e2e -w @softprobe/injection --pack-destination "$packs"
```

In your Node test project, install the driver as a development dependency.

```sh
npm install -D "$packs"/softprobe-injection-*.tgz
```

For Playwright, Twright, web, mobile, or Maestro, install the matching adapters too.

```sh
npm install -D "$packs"/softprobe-tracing-*.tgz "$packs"/softprobe-e2e-*.tgz
```

Playwright tests also need a single copy of `@playwright/test`. Install it
with `npm install -D @playwright/test@1.65.1` if your project lacks it.

## Try the fixtures

From the repository root, run the checks against a local test relay.
They need no account, credentials, or other repositories.

```sh
npm run typecheck -w @softprobe/injection
npm test -w @softprobe/injection
npm run control -w @softprobe/injection
npx playwright install chromium
npm run browser -w @softprobe/injection
npm run web -w @softprobe/injection
```

The control test exercises the local socket and MCP server directly.
The web test verifies a declined payment, then rejects an unexpected
notification even though the browser shows the same result.

## Playwright

For a live test, use a deployment with an Arex Inject v1 relay and an
instrumented service. Set `SP_API_URL` to the relay origin and `SP_TOKEN`
to the driver token in the Node test process. Keep credentials out of
the browser, mobile app, and source files.

Replace the example origin, operation, and payload with values for your
test deployment. Save the test under a suite with a `tsconfig.json`.

```ts
import { test } from "@playwright/test";
import { inject } from "@softprobe/injection/playwright";

test.use({ serviceWorkers: "block" });
test("declined payment", async ({ context }) => {
  const baseURL = "https://checkout.test";
  const { operations } = await inject.inspect({ baseURL });
  const authorize = operations.find(op => op.operation === "authorize");
  if (!authorize) throw new Error("Authorization unavailable");
  const run = await inject.start({
    context, baseURL, targets: { authorize },
    handle: ctx => ctx.reply(402, { code: "CARD_DECLINED" }),
  });
  try {
    await run.post(authorize.entry, { bookingId: "synthetic" });
    await run.verify([{ operation: "authorize", outcome: 402 }]);
  } finally {
    await run.stop();
  }
});
```

Start before navigation. Use `run.post(path, json)` for application
requests outside the browser. The worker checks the nearest suite
`tsconfig.json`. For a custom layout, pass `suiteRoot`. On failure, save
`run.history()` and preserve teardown errors.

## Twright

Put the [Twright executable](https://github.com/softprobe/blackbox/blob/main/twright/RELEASING.md)
on PATH and install `@softprobe/e2e` alongside the Playwright dependencies above. Use the
same relay credentials. Other adapters work without Twright.
Keep the user journey in Markdown. In the TypeScript scenario, name the
dependency and check what the service received.

```ts
import { runFlow } from "@softprobe/e2e/twright";
import { arex } from "@softprobe/injection/twright";

await runFlow({
  flow: "twright/flows/retry-payment.flow.md",
  mode: "strict",
  start: arex({
    targets: {
      authorize: { entry: "/checkout", service: "payments", path: "/authorize" },
    },
    handle(ctx) {
      return ctx.attempt === 1
        ? ctx.timeout("read")
        : ctx.reply(200, { authorized: true });
    },
    async verify(run) {
      await run.verify([
        { operation: "authorize", attempt: 1, outcome: "timeout" },
        { operation: "authorize", attempt: 2, outcome: 200 },
      ]);
    },
  }),
});
```

Replace the target and payload with your deployment's values. The same
`start` hook works with `runPlaywrightFlow` on an existing page. Twright
supplies the browser context and application URL before navigation. The
adapter checks the project's `tsconfig.json` or the directory specified by
`suiteRoot`. Each start registers one test session. A retry keeps that session
in W3C baggage and sends a fresh trace ID and replay ID. At verification,
Arex matches each dispatched replay ID to a completed request and checks its
delivery receipts. The runner stops the binding before reporting success.

Use `onStart(run)` to retain the session ID or save `run.history()` after
cleanup. Use `beforeStep(step, run)` to check side effects before a retry.
Inside `verify(run, { page })`, call `await run.verify(expected)` once.
The flow rejects early, missing, or failed verification even if the callback
catches the failure. For a negative control, pass a nonblank string as
`exactMessage` to `await run.verifyFailure(expected, exactMessage)`. It returns
the observed receipts only for a `FAIL` verdict with that exact message.
An invalid session or a successful verification fails this control.

## Runner-independent sessions

The registered application origin comes from the authenticated deployment.

```ts
import { inject } from "@softprobe/injection";

const baseURL = "https://classic.test";
const { operations } = await inject.inspect({ baseURL });
const target = operations.find(op => op.operation === "search");
if (!target) throw new Error("Search unavailable");
const run = await inject.start({
  baseURL, suiteRoot: process.cwd(), targets: { search: target },
  handle(ctx) { return ctx.reply(401, { code: "UNAUTHORIZED" }); },
});
try {
  // The transport calls run.dispatch({ traceId, origin, method: "POST", path }) locally
  // and sends the returned replay ID in tracestate alongside the trace ID.
  await submitSearch(run);
  await run.verify([{ operation: "search", outcome: 401 }]);
} finally {
  await run.stop();
}
```

Use `suiteRoot` for a TypeScript suite with its own tsconfig. JavaScript
callers can omit it. Supply local JSON under `samples` or map sample names
to handles listed by inspect under `recordings`. Start pins both before
registering. Each read returns a fresh copy.

`verify` seals once. It compares the exact sequence, including per-operation
attempts and absent calls. Incomplete evidence yields `INVALID`. A wrong
outcome, forbidden delivery or missed retry with complete evidence yields
`FAIL`. Read `history()` at any time, including after a failed check or
idempotent stop. Stop reports activity that the test did not verify.

## Worker callbacks

Import the handler and fixtures with static imports in the suite. The runner
loads these modules before session registration. Type-check the suite with
its own tsconfig before dispatch. A missing import or a dynamic import in
suite code fails the preflight. Use a synchronous callback. A thrown error,
promise or invalid decision terminates the attempt without a provider call.

Keep one callback engine per session. It snapshots the samples and counts
attempts per operation. A duplicate call returns the original selection.
The relay and agent own their timeouts because a blocked callback also
blocks the Node event loop. Keep handler code and fixture contents local.
Only decision bytes, call identifiers and digests cross the socket.

## CLI and MCP

The `@softprobe/injection/control` entry point exports `main` for the `sp inject`
CLI and its MCP server. The host loads handler modules before listening.
Use only trusted modules. A TypeScript module needs a `tsconfig.json` in
its directory and Node support for its syntax.

A session has a two-minute registration lease. The host retains that
session for one additional minute so failed tests can still fetch history.
An action has a 15-second HTTP budget. Each local socket waits at most 25 seconds between messages.

## Web tests

Import `inject` from `@softprobe/injection/web`. Pass the current
`@softprobe/e2e` browser fixture as `browser` alongside `baseURL`, the
suite root, targets and callback. Keep the same `app`, `screen` and
`trace` fixtures. Each bound request uses the trace ledger of that web
attempt. Compare `trace.window` results with the verified receipt trace ID.

## Native tests

Install the matching `@softprobe/e2e` peer. A compatible test build accepts
`api_base_url` on Android or `-API_BASE_URL` on iOS, preserves its path prefix,
and makes a successful GET request on a known startup path. The Node worker
keeps the handler and Arex credentials. Use the same launch arguments for
a restart and a new run for each retry.

```ts
import { inject } from "@softprobe/injection/mobile";

const run = await inject.start({
  platform: "android", serial, baseURL, startupPath: "/",
  targets: { authorize }, handle: ctx => ctx.reply(402, { code: "CARD_DECLINED" }),
});
try {
  await device.openApp(appId, { relaunch: true, launchArguments: run.launchArguments });
  await run.ready();
  await pay();
  await run.verify([{ operation: "authorize", outcome: 402 }]);
} finally {
  await run.stop();
}
```

The proxy accepts only the startup path and registered POST paths. A build
that ignores the URL fails readiness. Closing the run removes the Android
port mapping. A lost worker drops its socket and the relay expires its owner.

From `packages/injection`, run `bash test/mobile/install.sh ios "$UDID"` on a
disposable simulator or
`bash test/mobile/install.sh android "$SERIAL"` on a disposable emulator.
Use the same platform and device ID in `npm run mobile -- ios "$UDID"` or
`npm run mobile -- android "$SERIAL"`. These checks require Maestro 2.12.1.
The fixture sends a startup GET to the proxy and a POST when you tap Pay.
The default verification uses a loopback payment service. Keep the device
and proxy on a private test host.

## Maestro

The local Node companion owns the driver session while Maestro runs the flow.
Install Maestro 2.12.1 and the native test build. Import the trusted TypeScript
handler at startup and call `runMaestro` from `@softprobe/injection/maestro`.

```ts
import { runMaestro } from "@softprobe/injection/maestro";
import { decline } from "./payment.ts";

const receipts = await runMaestro({
  baseURL, platform: "android", serial, startupPath: "/",
  targets: { authorize }, name: "decline", handle: decline,
  flow: "decline.yaml", expected: [{ operation: "authorize", outcome: 402 }],
});
```

Pass `AREX_BASE_URL` as the test build's API base in
[launchApp](https://docs.maestro.dev/reference/commands-available/launchapp).
Use [Maestro's HTTP client](https://docs.maestro.dev/maestro-flows/javascript/make-http-requests)
to call the named readiness step before a tap. The example
[`ready.js`](https://github.com/softprobe/softprobe-js/blob/main/packages/injection/test/mobile/ready.js) contains no Node imports. Its only
request goes to the local companion.

The companion checks delivery independently when Maestro exits. A failed
assertion, a missing readiness check or a missing receipt fails the run.
Use an AbortSignal to interrupt the flow. Each launch gets a new binding.

Run `npm run maestro -- android "$SERIAL"` after installing the fixture.
The device check drives [the payment flow](https://github.com/softprobe/softprobe-js/blob/main/packages/injection/test/mobile/decline.yaml), verifies
a wrong target and a failed UI assertion separately, interrupts a live flow
and checks a fresh launch.

## Authenticated relay

The worker opens one WebSocket at `/api/ws/inject/v1` on the configured
Arex backend. It sends the driver bearer token only to that endpoint. The
backend assigns a generation with READY. The transport uses a fresh trace ID
and records a fresh replay ID with `run.dispatch` for each first-party root.
It sends `traceparent: 00-T-P-01`, `tracestate: sp=mode:replay;tid:T;rid:R`
and `baggage: sp.session.id=S`. Here T, P, R and S represent the trace ID,
parent span ID, replay ID and session ID. Only the session identifies the
registered owner. Dispatch needs no round trip to the relay.

The worker checks the exact entry, call
URL, client, request digest and active owner before calling the handler.

The relay and driver compute the plan digest over UTF-8 JSON with keys in
the order `targets`, `capabilities`, `sampleDigests`. Use compact JSON for
the request digest with keys `entry` and `call`. Keep the property order on
the wire. The worker sends only the sample digests in the plan.

The driver sends the set of dispatched replay IDs in SEAL. The relay checks
those IDs against the observed roots and confirms native deliveries and entry
completion before DRAINED.
Both sides reject missing receipts, mismatched digests and late work.
A disconnected driver cannot resume the old attempt. Close revokes the
session and releases the callback. Keep the sanitized history for reports.

## Frame schema

Use one UTF-8 JSON object per message, at most 1 MiB. Every frame has exactly `version` (1),
`type`, `sessionId` (attempt UUID), `requestId` (exchange ID), `deadlineMs`
(absolute Unix milliseconds) and `payload`. Include a positive safe-integer
`generation` after REGISTER, including on READY. The request and response
share a request ID. Do not use the request ID as the logical call ID.
Reject unknown fields and unsupported versions. Only structured error codes
and field paths belong in diagnostics.

| Type | Required payload fields | Response |
| --- | --- | --- |
| REGISTER | app, build, targets by operation, capabilities, planDigest, sampleDigests by name, ttlMs | READY with resolved targets |
| DECIDE | replayId, traceId, operation, requestDigest, budgetMs, entry, call | DECISION with replayId, traceId, callId, decision and selectedDigest |
| RECEIPT | replayId, traceId, callId, selectedDigest, deliveredDigest, outcome | ACK with forType RECEIPT |
| ENTRY_END | replayId, traceId, service, spanId, pending, gap | ACK with forType ENTRY_END |
| SEAL | replayIds (unique IDs of dispatched roots) | DRAINED with verdict |
| CLOSE | empty object | REVOKED with empty object |
| ERROR | code and path | terminal control failure, never a provider result |

Trace, replay and span IDs are nonzero lowercase W3C hex (32, 32 and 16 characters).
Target paths are relative to a catalog service. Methods default to POST for
the classic consumer. The catalog projects approved fields **before** encoding.
Only the lowercase headers `accept`, `accept-language` and `content-type`
can cross this boundary. Use positive safe integers for deadlines, budgets
and sequence numbers. Zero is valid for pending counts and for sealing an
empty session. Entry contains service, method, path, query and headers. Call contains id,
spanId, client, method, url, headers, present, bodyState and, only for
`bodyState: "json"`, json. Explicit JSON null is distinct from absent,
unsupported, truncated and redacted. Only approved presence paths may be
sent when values are withheld. Keep credentials and payment data out of
the projection. Session, trace and baggage alone confer no authority.

## Decisions and evidence

After validating the operation and trace against the active binding,
pass a decoded DECIDE frame, the one-based attempt and the driver's pinned
samples to `contextFor`. The handler can mutate its local copy of the
projection and each fresh sample without affecting future decisions.
`call.json` is undefined for unavailable bodies. Use `select` to validate
the synchronous return value and compute the selected digest. Encode JSON once as UTF-8 text on the driver. Raw text is
already the intended entity. The Java side uses these bytes verbatim.
For both, the selected digest is lowercase SHA-256 of
`http\n<status>\n<mediaType>\n<body>`, with LF separators and no extra newline.
JSON uses `application/json`. For a native read timeout hash `timeout\nread`.
For a blocked call hash `fail\n<reason>`. No provider status exists for these
two cases. The agent computes the delivered digest at native completion.
A missing delivery uses outcome `error` and a null delivered digest.
HTTP status, `timeout` and `blocked` are delivered outcomes. A digest
mismatch is a violation. A missing receipt, lost owner or gap invalidates
the run. DRAINED carries COMPLETE, INVALID or FAIL. No UI verdict changes.

Create a fresh request ledger per authenticated owner connection and generation.
Discard it on teardown. Pass only validated request frames to it. Check the
connection, deadline and scope before considering a duplicate. Same-ID retries
must have the same content. For a DECIDE retry with a fresh exchange ID,
compare the logical call's facts and request digest, excluding the remaining
budget. An application retry has a new call ID. Handler result caching,
root reconciliation, drain tracking and socket ownership belong to the relay and
driver. Never invoke a handler or fall back to a provider on a
protocol error.
