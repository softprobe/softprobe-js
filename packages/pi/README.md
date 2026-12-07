# Softprobe Pi integration

The Pi extension records agent turns, model responses, and tool calls in Blackbox. It uses the Pi session ID to group observations and the standard Softprobe OTLP configuration. Pi extensions have access to session content. Review what the integration captures before enabling it.

Install the package in Pi with `pi install npm:@softprobe/pi` after it is published. Configure `OTEL_EXPORTER_OTLP_TRACES_HEADERS` with an Explorer Workspace Ingestion Key. Set `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` when using a destination other than the production Explorer endpoint.

Pi's provider request hook is transport-dependent and can expose incremental requests. The extension records Pi's observed request and final assistant message, not guaranteed raw HTTP bytes. It captures tool arguments and results. Structured fields with sensitive key names are redacted by the tracing SDK; secrets embedded in free text are not guaranteed to be removed.

The extension records a response ID and response model when Pi supplies them. A failed tool execution is marked with Blackbox tool status `error`. Reasoning is recorded when Pi includes thinking blocks in an assistant message. Providers can omit these fields.
