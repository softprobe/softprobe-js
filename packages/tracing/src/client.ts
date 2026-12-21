import {
  context,
  diag,
  DiagConsoleLogger,
  DiagLogLevel,
  ROOT_CONTEXT,
  trace,
  type Context,
  type Span,
  type SpanOptions,
  type Tracer,
} from "@opentelemetry/api";
import { suppressTracing } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { Resource } from "@opentelemetry/resources";
import {
  BatchSpanProcessor,
  SimpleSpanProcessor,
  type BufferConfig,
  type SpanExporter,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import {
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from "@opentelemetry/semantic-conventions";
import {
  Generation,
  Observation,
  startGenerationSpan,
  startObservationSpan,
  withObservationContext,
  type ObservationRuntime,
} from "./observation.js";
import {
  createSoftprobePropagator,
  createSoftprobeSpanProcessor,
  getGlobalTracerProviderDelegate,
  isNoopGlobalTracerProvider,
  registerSoftprobeGlobalProviderMarker,
  resolveSoftprobeSpanParentContext,
  unregisterSoftprobeGlobalProviderMarker,
  withAttributes as withAttributesFn,
  withSoftprobeSpan,
} from "./propagation.js";
import {
  defaultIngestBaseUrl,
  deriveOtlpEndpoint,
  mergeOtlpHeaders,
  MissingSoftprobeCredentialsError,
  resolveSoftprobeConfigFromEnv,
  validateOtlpProtocol,
} from "./config.js";
import {
  createSpanAttributeRedactor,
  defaultRedactKeys,
  type SpanAttributeRedactor,
} from "./redaction.js";
import { buildScoreRequest, HttpScoreTransport } from "./scores.js";
import { RetryingSpanExporter } from "./retrying-exporter.js";
import { toolSpanAttributes } from "./tools.js";
import type {
  CreateScoreOptions,
  ObservationType,
  ScoreTransport,
  SoftprobeConfig,
  StartGenerationOptions,
  StartObservationOptions,
  StartToolOptions,
} from "./types.js";

function createSoftprobeTracer(
  delegate: Tracer,
  propagateToGlobalContext: boolean,
): Tracer {
  function startSpan(
    name: string,
    options?: SpanOptions,
    explicitCtx?: Context,
  ): Span {
    const parentCtx = options?.root
      ? resolveSoftprobeSpanParentContext({
          root: true,
          explicitContext: explicitCtx,
        })
      : resolveSoftprobeSpanParentContext({ explicitContext: explicitCtx });
    return delegate.startSpan(name, options, parentCtx);
  }

  function startActiveSpan<F extends (span: Span) => unknown>(
    name: string,
    fn: F,
  ): ReturnType<F>;
  function startActiveSpan<F extends (span: Span) => unknown>(
    name: string,
    options: SpanOptions,
    fn: F,
  ): ReturnType<F>;
  function startActiveSpan<F extends (span: Span) => unknown>(
    name: string,
    options: SpanOptions,
    ctx: Context,
    fn: F,
  ): ReturnType<F>;
  function startActiveSpan<F extends (span: Span) => unknown>(
    name: string,
    arg2: SpanOptions | F,
    arg3?: Context | F,
    arg4?: F,
  ): ReturnType<F> {
    let options: SpanOptions | undefined;
    let explicitCtx: Context | undefined;
    let fn: F;

    if (typeof arg2 === "function") {
      fn = arg2;
    } else if (typeof arg3 === "function") {
      options = arg2;
      fn = arg3;
    } else {
      options = arg2;
      explicitCtx = arg3;
      fn = arg4 as F;
    }

    const span = startSpan(name, options, explicitCtx);
    return withSoftprobeSpan(
      span,
      () => fn(span),
      propagateToGlobalContext,
      Boolean(options?.root),
    ) as ReturnType<F>;
  }

  return {
    startSpan,
    startActiveSpan,
  };
}

export interface SoftprobeClientOptions extends SoftprobeConfig {
  /** Ingestion Key (`spk_...`). */
  ingestionKey?: string;
  /** Permit traces without an Ingestion Key at an explicitly configured HTTP(S) endpoint. */
  allowUnauthenticatedIngest?: boolean;
  /**
   * Score API base. Defaults to `https://blackbox-ingest.softprobe.ai`.
   * It does not change the OTLP trace destination.
   */
  baseUrl?: string;
  /** Injected exporter for tests (skips OTLP setup). */
  spanExporter?: SpanExporter;
  /** Additional span processors registered before the exporter processor. */
  spanProcessors?: SpanProcessor[];
  /** Injected score transport for tests. */
  scoreTransport?: ScoreTransport;
  /** Use simple processor (tests) instead of batch. */
  useSimpleProcessor?: boolean;
  /** Batch processor tuning when `useSimpleProcessor` is false. */
  batchProcessor?: BufferConfig;
  /**
   * Retry transient OTLP export failures. Default true for real OTLP;
   * skipped when `spanExporter` is injected (tests).
   */
  retryExport?: boolean;
  /** Optional diagnostics. */
  enableDiag?: boolean;
  /**
   * Register this client's provider as the global OTEL provider.
   * Defaults to `false` so Softprobe never hijacks or conflicts with a
   * customer-owned OpenTelemetry SDK / tracer / propagator.
   */
  registerProvider?: boolean;
  /** Disable the global tracer API on shutdown (only if this client registered it). */
  disableGlobalTracerOnShutdown?: boolean;
}

export class SoftprobeClient {
  private readonly provider: NodeTracerProvider;
  private readonly runtime: ObservationRuntime;
  private readonly scoreTransport?: ScoreTransport;
  private readonly registeredProvider: boolean;
  private readonly disableGlobalTracerOnShutdown: boolean;
  private shutDown = false;

  /** Build from standard OTLP variables and Softprobe environment settings. */
  static fromEnv(
    overrides: Partial<SoftprobeClientOptions> = {},
  ): SoftprobeClient {
    const ingestionKey = overrides.ingestionKey?.trim();
    const baseUrl =
      overrides.baseUrl?.trim() ||
      process.env.SOFTPROBE_BASE_URL?.trim();
    const cfg = resolveSoftprobeConfigFromEnv({
      ...process.env,
      ...(baseUrl ? { SOFTPROBE_BASE_URL: baseUrl } : {}),
      ...(ingestionKey ? { INGESTION_KEY: ingestionKey } : {}),
    });
    if (!cfg) {
      throw new MissingSoftprobeCredentialsError(
        "Set OTEL_EXPORTER_OTLP_HEADERS or OTEL_EXPORTER_OTLP_TRACES_HEADERS with the Ingestion Key, or pass ingestionKey",
      );
    }

    const explicitOtlp = overrides.otlp ?? {};
    const tracesEndpoint =
      explicitOtlp.tracesEndpoint ??
      overrides.otlpEndpoint ??
      (explicitOtlp.endpoint
        ? deriveOtlpEndpoint(explicitOtlp.endpoint)
        : cfg.otlp.tracesEndpoint);
    const otlp = {
      ...cfg.otlp,
      ...explicitOtlp,
      tracesEndpoint,
      protocol: explicitOtlp.protocol ?? cfg.otlp.protocol,
      headers: mergeOtlpHeaders(
        cfg.otlp.headers,
        explicitOtlp.headers,
        overrides.headers,
      ),
    };
    const resourceAttributes = {
      ...(cfg.resourceAttributes ?? {}),
      ...(overrides.resourceAttributes ?? {}),
    };
    if (
      overrides.serviceName &&
      overrides.resourceAttributes?.[ATTR_SERVICE_NAME] === undefined
    ) {
      resourceAttributes[ATTR_SERVICE_NAME] = overrides.serviceName;
    }
    if (
      overrides.agentName &&
      overrides.resourceAttributes?.["agent.name"] === undefined
    ) {
      resourceAttributes["agent.name"] = overrides.agentName;
    }
    if (
      overrides.environment &&
      overrides.resourceAttributes?.["deployment.environment.name"] === undefined
    ) {
      resourceAttributes["deployment.environment.name"] = overrides.environment;
    }

    return new SoftprobeClient({
      ...cfg,
      ...overrides,
      ingestionKey: ingestionKey ?? cfg.ingestionKey,
      baseUrl,
      otlp,
      otlpEndpoint: tracesEndpoint,
      resourceAttributes: Object.keys(resourceAttributes).length
        ? resourceAttributes
        : undefined,
    });
  }

  constructor(options: SoftprobeClientOptions) {
    const ingestionKey = options.ingestionKey?.trim();
    const explicitEndpoint = options.otlp?.tracesEndpoint?.trim() || options.otlpEndpoint?.trim();
    if (!ingestionKey) {
      if (!options.allowUnauthenticatedIngest) throw new Error("ingestionKey is required");
      const url = explicitEndpoint && URL.canParse(explicitEndpoint) ? new URL(explicitEndpoint) : null;
      if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
        throw new Error("Unauthenticated ingest requires an explicit HTTP(S) traces endpoint");
      }
    }
    const taggedEnvironment = options.resourceAttributes?.["deployment.environment.name"];
    const defaultBaseUrl = defaultIngestBaseUrl(
      typeof taggedEnvironment === "string" ? taggedEnvironment : options.environment,
    );
    const rawBaseUrl = options.baseUrl === undefined ? defaultBaseUrl : options.baseUrl;
    if (!rawBaseUrl?.trim()) {
      throw new Error("baseUrl is required");
    }
    const baseUrl = rawBaseUrl.trim();
    validateOtlpProtocol(options.otlp?.protocol);
    const otlpEndpoint =
      explicitEndpoint ||
      deriveOtlpEndpoint(options.otlp?.endpoint ?? defaultBaseUrl);
    if (!options.spanExporter && !otlpEndpoint) {
      throw new Error("otlpEndpoint is required");
    }

    if (options.enableDiag) {
      diag.setLogger(new DiagConsoleLogger(), DiagLogLevel.INFO);
    }

    const serviceName = options.serviceName ?? "softprobe-app";
    const agentName = options.agentName?.trim();
    const resourceAttrs = {
      "telemetry.sdk.name": "softprobe",
      [ATTR_SERVICE_NAME]: serviceName,
      ...(agentName ? { "agent.name": agentName } : {}),
      ...(options.serviceVersion
        ? { [ATTR_SERVICE_VERSION]: options.serviceVersion }
        : {}),
      ...(options.environment
        ? { "deployment.environment.name": options.environment }
        : {}),
      ...(options.resourceAttributes ?? {}),
    };

    const baseExporter =
      options.spanExporter ??
      new OTLPTraceExporter({
        url: otlpEndpoint,
        headers: mergeOtlpHeaders(
          options.otlp?.headers,
          options.headers,
          ingestionKey ? { Authorization: `Bearer ${ingestionKey}` } : undefined,
        ),
        timeoutMillis: options.timeoutMs ?? 10_000,
      });
    const rawExporter: SpanExporter = {
      export(spans, resultCallback) {
        context.with(suppressTracing(ROOT_CONTEXT), () => {
          baseExporter.export(spans, resultCallback);
        });
      },
      shutdown: () => baseExporter.shutdown(),
      ...(typeof baseExporter.forceFlush === "function"
        ? { forceFlush: () => baseExporter.forceFlush!() }
        : {}),
    };
    // Real OTLP to thelake often times out once under load; retry instead of
    // dropping generations/tools while smaller event spans happen to land.
    const retryExport =
      options.retryExport ?? options.spanExporter === undefined;
    const exporter: SpanExporter = retryExport
      ? new RetryingSpanExporter(rawExporter, {
          // Keep retries inside BatchSpanProcessor exportTimeoutMillis.
          budgetMs: Math.max(5_000, (options.timeoutMs ?? 30_000) - 5_000),
        })
      : rawExporter;

    const processor: SpanProcessor = options.useSimpleProcessor
      ? new SimpleSpanProcessor(exporter)
      : new BatchSpanProcessor(exporter, {
          // Prefer fewer larger POSTs over one HTTP call per span end.
          scheduledDelayMillis: 500,
          maxExportBatchSize: 64,
          maxQueueSize: 2048,
          exportTimeoutMillis: options.timeoutMs ?? 30_000,
          ...(options.batchProcessor ?? {}),
        });

    const redactKeys =
      options.redactKeys !== undefined
        ? [...options.redactKeys]
        : defaultRedactKeys();
    const spanRedactor = createSpanAttributeRedactor(redactKeys);
    const extraProcessors = options.spanProcessors ?? [];
    const makeRedactingProcessor = (
      redactor: SpanAttributeRedactor,
    ): SpanProcessor => ({
      onStart() {},
      onEnd(span) {
        redactor.redactSpan({
          attributes: span.attributes as Record<string, unknown> | undefined,
          events: span.events as
            | readonly { readonly attributes?: Record<string, unknown> }[]
            | undefined,
        });
      },
      forceFlush: () => Promise.resolve(),
      shutdown: () => Promise.resolve(),
    });

    this.provider = new NodeTracerProvider({
      resource: new Resource(resourceAttrs),
    });
    this.provider.addSpanProcessor(createSoftprobeSpanProcessor());
    if (!spanRedactor.isEmpty) {
      // Run BEFORE user-supplied spanProcessors so custom exporters/inspectors
      // receive already-redacted span attributes and events.
      this.provider.addSpanProcessor(makeRedactingProcessor(spanRedactor));
    }
    for (const extraProcessor of extraProcessors) {
      this.provider.addSpanProcessor(extraProcessor);
    }
    if (!spanRedactor.isEmpty && extraProcessors.length > 0) {
      // Run AFTER user-supplied spanProcessors (using the per-span cache so
      // unchanged strings are skipped in O(1)) to catch any attributes added
      // during custom processor `onEnd`.
      this.provider.addSpanProcessor(makeRedactingProcessor(spanRedactor));
    }
    this.provider.addSpanProcessor(processor);
    // Default false: never hijack or race with a customer's global OTel SDK.
    const requestedRegister = options.registerProvider ?? false;
    let actuallyRegistered = false;
    if (requestedRegister && isNoopGlobalTracerProvider()) {
      this.provider.register({
        propagator: createSoftprobePropagator(),
      });
      actuallyRegistered = getGlobalTracerProviderDelegate() === this.provider;
      if (actuallyRegistered) {
        registerSoftprobeGlobalProviderMarker(this.provider);
      }
    }
    this.registeredProvider = actuallyRegistered;
    this.disableGlobalTracerOnShutdown = actuallyRegistered
      ? (options.disableGlobalTracerOnShutdown ?? true)
      : false;

    const rawGetTracer = this.provider.getTracer.bind(this.provider);
    if (actuallyRegistered) {
      // Wrap provider.getTracer so global `trace.getTracer("ai")` in explicit
      // `registerProvider: true` greenfield mode also reads Softprobe ALS while
      // preserving all SDK Tracer properties.
      this.provider.getTracer = (
        name: string,
        version?: string,
        tracerOptions?: { schemaUrl?: string },
      ) => {
        const sdkTracer = rawGetTracer(name, version, tracerOptions);
        const softprobeTracer = createSoftprobeTracer(sdkTracer, true);
        return new Proxy(sdkTracer, {
          get(target, prop, receiver) {
            if (prop === "startSpan") return softprobeTracer.startSpan;
            if (prop === "startActiveSpan") return softprobeTracer.startActiveSpan;
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      };
    }

    const rawTracer = rawGetTracer("@softprobe/tracing", "0.1.0");
    this.runtime = {
      tracer: createSoftprobeTracer(rawTracer, this.registeredProvider),
      redactKeys,
      sessionId: options.sessionId,
      userId: options.userId,
      release: options.release,
      tags: options.tags,
      propagateToGlobalContext: this.registeredProvider,
    };

    this.scoreTransport =
      options.scoreTransport ??
      (ingestionKey
        ? new HttpScoreTransport(baseUrl, ingestionKey, options.headers ?? {}, options.timeoutMs ?? 10_000)
        : undefined);
  }

  get tracer(): Tracer {
    return this.runtime.tracer;
  }

  startObservation(options: StartObservationOptions): Observation {
    this.assertActive();
    return startObservationSpan(this.runtime, options);
  }

  startGeneration(options: StartGenerationOptions): Generation {
    this.assertActive();
    return startGenerationSpan(this.runtime, {
      ...options,
      asType: "generation",
    });
  }

  startAgent(options: Omit<StartObservationOptions, "asType">): Observation {
    return this.startObservation({ ...options, asType: "agent" });
  }

  startTool(options: StartToolOptions): Observation {
    const {
      toolName,
      toolCallId,
      kind,
      status,
      index,
      mcpServer,
      mcpTool,
      attributes,
      ...rest
    } = options;
    return this.startObservation({
      ...rest,
      asType: "tool",
      attributes: {
        ...(attributes ?? {}),
        ...toolSpanAttributes({
          toolName: toolName ?? options.name,
          toolCallId,
          kind: kind ?? "function",
          status: status ?? "ok",
          index,
          mcpServer,
          mcpTool,
        }),
      },
    });
  }

  startChain(options: Omit<StartObservationOptions, "asType">): Observation {
    return this.startObservation({ ...options, asType: "chain" });
  }

  startRetriever(
    options: Omit<StartObservationOptions, "asType">,
  ): Observation {
    return this.startObservation({ ...options, asType: "retriever" });
  }

  startEvaluator(
    options: Omit<StartObservationOptions, "asType">,
  ): Observation {
    return this.startObservation({ ...options, asType: "evaluator" });
  }

  startEmbedding(
    options: Omit<StartObservationOptions, "asType">,
  ): Observation {
    return this.startObservation({ ...options, asType: "embedding" });
  }

  startGuardrail(
    options: Omit<StartObservationOptions, "asType">,
  ): Observation {
    return this.startObservation({ ...options, asType: "guardrail" });
  }

  startEvent(options: Omit<StartObservationOptions, "asType">): Observation {
    return this.startObservation({ ...options, asType: "event" });
  }

  async withObservation<T>(
    options: StartObservationOptions,
    fn: (observation: Observation) => Promise<T> | T,
  ): Promise<T> {
    const observation = this.startObservation(options);
    return withObservationContext(observation, fn);
  }

  async withGeneration<T>(
    options: StartGenerationOptions,
    fn: (generation: Generation) => Promise<T> | T,
  ): Promise<T> {
    const generation = this.startGeneration(options);
    return withObservationContext(
      generation,
      fn as (observation: Observation) => Promise<T> | T,
    );
  }

  withAttributes<T>(
    attributes: Parameters<typeof withAttributesFn>[0],
    fn: () => Promise<T> | T,
  ): Promise<T> | T {
    return withAttributesFn(attributes, fn);
  }

  observationType(type: ObservationType): ObservationType {
    return type;
  }

  async createScore(options: CreateScoreOptions): Promise<void> {
    this.assertActive();
    if (!this.scoreTransport) throw new Error("ingestionKey is required to create scores");
    const request = buildScoreRequest(options);
    await this.scoreTransport.createScore(request);
  }

  async forceFlush(): Promise<void> {
    await this.provider.forceFlush();
  }

  /** Alias for {@link forceFlush}. */
  async flush(): Promise<void> {
    await this.forceFlush();
  }

  async shutdown(): Promise<void> {
    if (this.shutDown) return;
    this.shutDown = true;
    await this.provider.shutdown();
    unregisterSoftprobeGlobalProviderMarker(this.provider);
    if (
      this.disableGlobalTracerOnShutdown &&
      getGlobalTracerProviderDelegate() === this.provider
    ) {
      trace.disable();
    }
  }

  private assertActive(): void {
    if (this.shutDown) {
      throw new Error("SoftprobeClient has been shut down");
    }
  }
}
