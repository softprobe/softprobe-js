# Softprobe Pi integration

The Pi extension records agent turns, model responses, and tool calls in Blackbox. It uses the Pi session ID to group observations and the standard Softprobe OTLP configuration. Pi extensions have access to session content. Review what the integration captures before enabling it.

Install the package in Pi with `pi install npm:@softprobe/pi` after it is published. Configure `OTEL_EXPORTER_OTLP_TRACES_HEADERS` with an Explorer Workspace Ingestion Key. Set `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` when using a destination other than the production Explorer endpoint.

Pi's provider request hook is transport-dependent and can expose incremental requests. The extension records Pi's observed request and final assistant message, not guaranteed raw HTTP bytes. It captures tool arguments and results. Structured fields with sensitive key names are redacted by the tracing SDK; secrets embedded in free text are not guaranteed to be removed.

The extension records a response ID and response model when Pi supplies them. A failed tool execution is marked with Blackbox tool status `error`. Reasoning is recorded when Pi includes thinking blocks in an assistant message. Providers can omit these fields.

## Embedded Pi agent core

For an application using `@earendil-works/pi-agent-core` 0.80.10 directly, install `@softprobe/pi` and `@softprobe/tracing`, then import `attachPiAgent` from `@softprobe/pi/core`. Attach it to an idle `Agent` with a `SoftprobeClient` and the application's stable conversation ID before prompting. Detach after the agent is idle, then shut down the client when the application no longer needs it. The core adapter records model context, responses, and tool calls; it does not require the Pi coding-agent extension.

Generation duration ends when the model response completes; tool execution is measured separately. Token and cost values come from Pi, and costs depend on the configured model rates.
