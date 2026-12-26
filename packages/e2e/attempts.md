# Admitted Playwright requests

Use bindPlaywrightAttempt from the Playwright entry point in a context
created with serviceWorkers set to block. Pass the authenticated origin,
exact entry paths and a registration callback. Registration receives a
fresh attempt UUID and returns the session's admission and close operations.
The relay client owns generation and deadlines. Send its ADMIT payload and
wait for the matching ACK before dispatch. Admission failure aborts the
request. Registration, browser routing and teardown are context scoped.

POSTs to those exact paths and attempt.post share the existing trace ledger.
Each root gets a fresh traceparent. Preserve unrelated baggage and tracestate,
reject conflicting context, never follow bound redirects and release only
this attempt on stop. Use post for Playwright API requests since browser
routing does not intercept them. An independent API client remains unbound.
The tracking and callback APIs stay separate. Use [`@softprobe/injection`](../injection) to supply callbacks and verify delivery.

The classic suite exercises retries (S14, P15), API posts (C02–C08),
concurrent owners (X01), forged baggage (X02) and browser reuse (X03).

On each approved browser or API POST the adapter adds
`X-SP-Inject-Entry: 1` after the authenticated admission response.
The Java agent uses this marker to reject requests with stripped context.
It grants no authority. The relay still checks the one-use trace, parent
span, origin, method and path. Caller-supplied markers are rejected.
Other traffic, redirects and requests after teardown carry no marker from
the adapter.

## Web engine

In an `@softprobe/e2e` test, call `bindWebAttempt(browser, options)`
before `app.open()`. It uses the current web engine context and shared
trace ledger. Wrap `screen` actions in `trace.window(...)` and compare
the resulting outbound HTTP trace ID with the admitted trace. Release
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
