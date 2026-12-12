# Softprobe Pi integration

The Pi extension records agent turns, model responses, and tool calls in Blackbox. It uses the Pi session ID to group observations and the standard Softprobe OTLP configuration. Pi extensions have access to session content. Review what the integration captures before enabling it.

Install the package in Pi with `pi install npm:@softprobe/pi` after it is published. Configure `OTEL_EXPORTER_OTLP_TRACES_HEADERS` with an Explorer Workspace Ingestion Key. Set `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` when using a destination other than the production Explorer endpoint.

Pi's provider request hook is transport-dependent and can expose incremental requests. The extension records Pi's observed request and final assistant message, not guaranteed raw HTTP bytes. It captures tool arguments and results. Structured fields with sensitive key names are redacted by the tracing SDK; secrets embedded in free text are not guaranteed to be removed.

The extension records a response ID and response model when Pi supplies them. A failed tool execution is marked with Blackbox tool status `error`. When Pi returns a visible thinking block, the integration records a reasoning observation under its generation. Providers can omit these fields.

For a coding-agent tool, pass the session manager and call ID from Pi's `execute` handler to `withPiExtensionToolContext`. The same helper works when you embed the coding-agent extension.

```ts
import { withPiExtensionToolContext } from "@softprobe/pi";

async function execute(toolCallId, input, signal, _onUpdate, ctx) {
  return withPiExtensionToolContext(ctx.sessionManager, toolCallId, injectHeaders =>
    fetch(new URL("/api/flights/search", travelApiUrl), {
      method: "POST",
      headers: injectHeaders({ "content-type": "application/json" }),
      body: JSON.stringify(input),
      signal,
    }),
  );
}
```

## Embedded Pi agent core

For an application using `@earendil-works/pi-agent-core` 0.80.10 directly, install `@softprobe/pi` and `@softprobe/tracing`, then import `attachPiAgent` from `@softprobe/pi/core`. Attach it to an idle `Agent` with a `SoftprobeClient` and the application's stable conversation ID before prompting. Detach after the agent is idle, then shut down the client when the application no longer needs it. The core adapter records model context, responses, and tool calls; it does not require the Pi coding-agent extension.

Generation duration ends when the model response completes; tool execution is measured separately. Token and cost values come from Pi, and costs depend on the configured model rates.

When an `Agent` tool calls your REST service, pass the call ID from Pi's `execute` callback to `withPiToolContext` from `@softprobe/pi/core`. Run the outbound request inside its callback. A client instrumented by OpenTelemetry propagates the current context. For an uninstrumented client, use the callback's `injectHeaders` function.

```ts
import { withPiToolContext } from "@softprobe/pi/core";

async function searchFlights(toolCallId: string, input: object) {
  return withPiToolContext(agent, toolCallId, injectHeaders =>
    fetch(new URL("/api/flights/search", travelApiUrl), {
      method: "POST",
      headers: injectHeaders({ "content-type": "application/json" }),
      body: JSON.stringify(input),
    }),
  );
}
```

With the OpenTelemetry preload that instruments `fetch`, supply the content type directly. The HTTP instrumenter then propagates the tool context once. Call the helper while Pi is executing the tool. If there is no matching active tool, the callback runs with its headers unchanged.

## Zero-code Pi agent core tracing

For an unbundled Node.js application using Pi agent core 0.80.10, make `@softprobe/pi` and `@opentelemetry/auto-instrumentations-node` available to the Node.js process. Configure the OpenTelemetry exporter and load both registrations before your application:

```sh
export INGESTION_KEY="<Ingestion Key>"
export OTEL_SERVICE_NAME="my-agent"
export OTEL_RESOURCE_ATTRIBUTES="agent.name=my-agent"
export OTEL_TRACES_EXPORTER=otlp
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="https://explorer.softprobe.ai/api/thelake/v1/traces"
export OTEL_EXPORTER_OTLP_TRACES_HEADERS="Authorization=Bearer%20${INGESTION_KEY}"
export NODE_OPTIONS="--import @opentelemetry/auto-instrumentations-node/register --import @softprobe/pi/register"
node app.js
```

For `AgentHarness`, the adapter groups turns using the ID in Pi's `Session` metadata. Pi generates session IDs by default. Application-supplied IDs must be unique within the Blackbox workspace.

For a lower-level `Agent`, the adapter automatically groups turns using `agent.sessionId`. Pi passes this optional ID to the model provider and does not guarantee that it identifies a chat. To group chats correctly, the application must use the same nonempty ID for every turn in a chat and a different ID for each chat within the Blackbox workspace. Reusing an ID for separate chats combines their traces. If the ID is missing or invalid, the adapter skips tracing and reports the invalid ID.

The OpenTelemetry SDK owns exporting and shutdown. This entry point does not instrument bundled copies of Pi or direct calls to the low-level `agentLoop` functions.
