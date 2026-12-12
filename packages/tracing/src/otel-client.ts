import { trace } from "@opentelemetry/api";
import { startGenerationSpan, startObservationSpan, type ObservationRuntime } from "./observation.js";
import { defaultRedactKeys } from "./redaction.js";
import { toolSpanAttributes } from "./tools.js";
import type { SoftprobeClient } from "./client.js";

/** Use the application's OTel provider. The application owns export and shutdown. */
export function createOpenTelemetryTraceClient(): Pick<SoftprobeClient, "startAgent" | "startEvent" | "startGeneration" | "startTool"> {
  const runtime: ObservationRuntime = {
    tracer: trace.getTracer("@softprobe/pi"),
    redactKeys: defaultRedactKeys(),
  };
  return {
    startAgent(options) {
      return startObservationSpan(runtime, { ...options, asType: "agent" });
    },
    startEvent(options) {
      return startObservationSpan(runtime, { ...options, asType: "event" });
    },
    startGeneration(options) {
      return startGenerationSpan(runtime, { ...options, asType: "generation" });
    },
    startTool(options) {
      const { toolName, toolCallId, kind, status, index, mcpServer, mcpTool, attributes, ...rest } = options;
      return startObservationSpan(runtime, {
        ...rest,
        asType: "tool",
        attributes: { ...attributes, ...toolSpanAttributes({
          toolName: toolName ?? options.name, toolCallId, kind: kind ?? "function",
          status: status ?? "ok", index, mcpServer, mcpTool,
        }) },
      });
    },
  };
}
