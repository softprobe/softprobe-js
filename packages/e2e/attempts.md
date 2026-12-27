# Replay-marked Playwright requests

Use bindPlaywrightAttempt from the Playwright entry point in a context
created with serviceWorkers set to block. Pass the authenticated origin,
exact entry paths and a registration callback. Registration receives a
fresh attempt UUID and returns the session's synchronous `dispatch` function
and an asynchronous `close`. Each dispatch records the root locally and
returns a fresh 32-character lowercase hex replay ID. The driver sends the
list of IDs once at verification so missing or extra roots invalidate the run.

POSTs to those exact paths and attempt.post share the existing trace ledger.
Each root gets a fresh traceparent. Preserve unrelated baggage and tracestate,
reject conflicting context, never follow bound redirects and release only
this attempt on stop. Use post for Playwright API requests since browser
routing does not intercept them. An independent API client remains unbound.
The tracking and callback APIs stay separate. Use [`@softprobe/injection`](../injection) to supply callbacks and verify delivery.

The classic suite exercises retries (S14, P15), API posts (C02–C08),
concurrent owners (X01), ordinary session baggage (X02) and browser reuse (X03).

Each bound POST carries `traceparent`, `tracestate` with
`sp=mode:replay;tid:T;rid:R` and `sp.session.id=S` in `baggage`.
`T` and `R` identify the trace and execution. `S` is the session already
registered by the driver. Unrelated vendor entries and user headers survive.
Session baggage alone leaves the request outside replay.

## Web engine

In an `@softprobe/e2e` test, call `bindWebAttempt(browser, options)`
before `app.open()`. It uses the current web engine context and shared
trace ledger. Wrap `screen` actions in `trace.window(...)` and compare
the resulting outbound HTTP trace ID with the trace in the delivery receipt. Release
the attempt in `finally`. The fixture releases remaining bindings at
teardown. This API accepts the same options as the Playwright binder.

## Native attempts

`bindMobileAttempt` from `@softprobe/e2e/mobile` assigns a fresh loopback URL
for a compatible test build. Use `launchArguments` in `device.openApp` on
iOS and Android. The app must append its paths to the complete supplied URL.
A successful GET on the declared startup path resolves `ready()`. Wait for
it before tapping. Reuse the arguments to restart during the same attempt.
Call `stop()` in teardown to revoke the registration and release ADB reverse.
A later attempt rejects requests addressed to the previous URL.
