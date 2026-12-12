import { AsyncResource } from "node:async_hooks";
import { CallbackManager } from "@langchain/core/callbacks/manager";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace-base";
import { afterEach, describe, expect, it } from "vitest";
import { SoftprobeClient } from "@softprobe/tracing";
import {
  autoInstrumentFromEnv,
  instrument,
  isInstrumented,
  uninstrument,
} from "../src/instrument.js";

function makeClient() {
  const exporter = new InMemorySpanExporter();
  const client = new SoftprobeClient({
    ingestionKey: "test-key",
    baseUrl: "http://127.0.0.1:8091",
    otlpEndpoint: "http://127.0.0.1:8091/v1/traces",
    spanExporter: exporter,
    scoreTransport: { async createScore() {} },
    useSimpleProcessor: true,
    registerProvider: false,
    disableGlobalTracerOnShutdown: false,
  });
  return { client, exporter };
}

describe("instrument()", () => {
  afterEach(() => {
    uninstrument();
  });

  it("injects Softprobe into CallbackManager.configure", async () => {
    const { client } = makeClient();
    const handler = instrument({ softprobeClient: client });
    expect(isInstrumented()).toBe(true);
    const manager = await CallbackManager.configure([]);
    expect(manager?.handlers.some((h) => h.name === "SoftprobeCallbackHandler")).toBe(
      true,
    );
    expect(handler.name).toBe("SoftprobeCallbackHandler");
    await client.shutdown();
  });

  it("keeps the startup handler available to an independent request", async () => {
    const request = new AsyncResource("request-created-before-instrumentation");
    const { client } = makeClient();
    const handler = instrument({ softprobeClient: client });
    const applicationCallbacks = CallbackManager.fromHandlers({});
    try {
      const manager = request.runInAsyncScope(() => CallbackManager.configure(applicationCallbacks));
      expect(manager?.handlers).toEqual([...applicationCallbacks.handlers, handler]);
      const inherited = request.runInAsyncScope(() => CallbackManager.configure(manager));
      expect(inherited?.handlers.filter((callback) => callback === handler)).toHaveLength(1);

      uninstrument();
      const afterDisable = request.runInAsyncScope(() => CallbackManager.configure(applicationCallbacks));
      expect(afterDisable?.handlers).toEqual(applicationCallbacks.handlers);
    } finally {
      request.emitDestroy();
      await client.shutdown();
    }
  });

  it("autoInstrumentFromEnv no-ops without credentials", () => {
    uninstrument();
    expect(autoInstrumentFromEnv({}, {})).toBeNull();
  });

  it("autoInstrumentFromEnv respects SOFTPROBE_LANGCHAIN=0", () => {
    uninstrument();
    expect(
      autoInstrumentFromEnv(
        {},
        {
          INGESTION_KEY: "pk",
          SOFTPROBE_BASE_URL: "http://127.0.0.1:8091",
          SOFTPROBE_LANGCHAIN: "0",
        },
      ),
    ).toBeNull();
  });

  it("auto-instruments from standard OTLP environment settings", async () => {
    const { client } = makeClient();
    const handler = autoInstrumentFromEnv(
      { softprobeClient: client },
      {
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT:
          "https://explorer-staging.softprobe.ai/api/thelake/v1/traces",
        OTEL_EXPORTER_OTLP_TRACES_HEADERS: "Authorization=Bearer staging-key",
        OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: "http/protobuf",
        OTEL_RESOURCE_ATTRIBUTES: "deployment.environment.name=staging",
      },
    );

    expect(handler?.name).toBe("SoftprobeCallbackHandler");
    expect(isInstrumented()).toBe(true);
    await client.shutdown();
  });
});
