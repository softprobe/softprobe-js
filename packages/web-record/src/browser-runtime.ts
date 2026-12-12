import { ProxyTracerProvider, SpanKind, trace, type Tracer } from "@opentelemetry/api";
import { defaultResource, resourceFromAttributes } from "@opentelemetry/resources";
import {
  AlwaysOnSampler,
  TracerProvider,
  type ReadableSpan,
  type Span,
  type SpanExporter,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace";
import type { ResourceAttributes } from "@softprobe/tracing";
import type { CausedHttpTrace, HttpBodyCaptureOptions } from "./types.js";
import { createHttpBodyCaptureHooks } from "./http-body-capture.js";
import { BrowserOtlpProtoSpanExporter } from "./otlp-exporter.js";
import type { SessionProvider, WebSessionState } from "./session-state.js";
import { SpanLifecycleProcessor } from "./span-lifecycle.js";

const SCOPE_NAME = "softprobe.web.record";
const SCOPE_VERSION = "0.1.0";
const SESSION_ID = "session.id";
const SOFTPROBE_SESSION_ID = "sp.session.id";

const NOOP_TRACER_PROVIDER_REF = new ProxyTracerProvider().getDelegate();

function getGlobalTracerProviderDelegate(): unknown {
  const tp = trace.getTracerProvider() as { getDelegate?: () => unknown };
  if (typeof tp?.getDelegate === "function") {
    return tp.getDelegate();
  }
  return tp;
}

function isNoopGlobalTracerProvider(): boolean {
  const delegate = getGlobalTracerProviderDelegate();
  if (!delegate) return true;
  if (delegate === NOOP_TRACER_PROVIDER_REF) return true;
  const ctorName = (delegate as { constructor?: { name?: string } })?.constructor?.name;
  return ctorName === "NoopTracerProvider";
}

export type BrowserRuntimeOptions = {
  ingestionKey?: string;
  /** @deprecated Legacy alias accepted in older tests; prefer `ingestionKey`. */
  apiKey?: string;
  otlpEndpoint: string;
  otlpHeaders?: Record<string, string>;
  resourceAttributes?: ResourceAttributes;
  serviceName?: string;
  agentName?: string;
  environment?: string;
  apiOrigins?: string[];
  propagateTraceHeaderCorsUrls?: Array<string | RegExp>;
  propagateTracestateCorsUrls?: Array<string | RegExp>;
  registerGlobalProvider?: boolean;
  httpBodyCapture?: boolean | HttpBodyCaptureOptions;
  onSessionId?: (sessionId: string) => void;
  onHttpSpanStart?: (info: {
    readonly traceId: string;
    readonly spanId: string;
    readonly method?: string;
    readonly url?: string;
    readonly urlTemplate?: string;
  }) => void;
  onHttpSpan?: (info: CausedHttpTrace) => void;
};

export type BrowserRuntime = {
  tracer: Tracer;
  hasPendingTelemetry: () => boolean;
  waitForIdle: () => Promise<void>;
  forceFlush: () => Promise<void>;
  flushUnloadSync: (
    spill: (bytes: Uint8Array) => boolean,
    discardSpill: (bytes: Uint8Array) => void,
  ) => void;
  sendSerializedBytes: (bytes: Uint8Array) => Promise<boolean>;
  setSessionId: (sessionId: string) => void;
  shutdown: () => Promise<void>;
};

/**
 * Starts a private OpenTelemetry `TracerProvider` and URL-aware Fetch/XHR
 * instrumentation without hijacking customer global OTel providers, propagators,
 * or context managers.
 */
export function createBrowserRuntime(
  options: BrowserRuntimeOptions,
  sessionState: WebSessionState,
  exporterOverride?: SpanExporter,
): BrowserRuntime {
  const lifecycle = new SpanLifecycleProcessor();
  const softprobeSessionProcessor = new SoftprobeSessionAttributeProcessor(sessionState);
  const collectorUrl = new URL(options.otlpEndpoint);
  const otlpExporter = exporterOverride
    ? null
    : new BrowserOtlpProtoSpanExporter({
        url: collectorUrl.toString(),
        ingestionKey: options.ingestionKey ?? options.apiKey ?? "",
        headers: options.otlpHeaders,
      });
  const exporter = exporterOverride ?? otlpExporter!;
  const batchProcessor = new BrowserSpanBatcher(exporter, {
    scheduledDelayMillis: 1000,
    maxExportBatchSize: 512,
  });
  const processors: SpanProcessor[] = [
    softprobeSessionProcessor,
    ...(options.onHttpSpanStart || options.onHttpSpan
      ? [new HttpSpanObserverProcessor(options.onHttpSpanStart, options.onHttpSpan)]
      : []),
    lifecycle,
    batchProcessor,
  ];

  const resourceAttrs: Record<string, string | number | boolean> = {
    ...(options.serviceName ? { "service.name": options.serviceName } : {}),
    ...(options.agentName?.trim()
      ? { "agent.name": options.agentName.trim() }
      : {}),
    ...(options.environment
      ? { "deployment.environment.name": options.environment }
      : {}),
    ...(options.resourceAttributes ?? {}),
  };
  const resource = defaultResource().merge(resourceFromAttributes(resourceAttrs));
  // Use AlwaysOnSampler explicitly so adopting an unsampled (`-00`) customer `traceparent`
  // still records Softprobe's private HTTP & body spans without changing the customer's header.
  const provider = new TracerProvider({
    resource,
    spanProcessors: processors,
    sampler: new AlwaysOnSampler(),
  });

  // Never hijack customer global OTel providers/propagators/contextManagers by default.
  let registeredGlobal = false;
  if (options.registerGlobalProvider === true && isNoopGlobalTracerProvider()) {
    trace.setGlobalTracerProvider(provider);
    registeredGlobal = getGlobalTracerProviderDelegate() === provider;
  }

  const tracer = provider.getTracer(SCOPE_NAME, SCOPE_VERSION);

  const bodyHooks = createHttpBodyCaptureHooks({
    apiOrigins: options.apiOrigins,
    propagateTraceHeaderCorsUrls: options.propagateTraceHeaderCorsUrls,
    propagateTracestateCorsUrls: options.propagateTracestateCorsUrls,
    httpBodyCapture: options.httpBodyCapture,
    collectorUrl: options.otlpEndpoint,
    getTracer: () => tracer,
    getSessionId: () => sessionState.getSessionId(),
    onSessionId: options.onSessionId,
  });
  bodyHooks.install();

  const runtime: BrowserRuntime = {
    tracer,
    hasPendingTelemetry: () => lifecycle.hasPendingSpans(),
    waitForIdle: () => lifecycle.waitForIdle(),
    forceFlush: async () => {
      try {
        await batchProcessor.forceFlush();
      } finally {
        lifecycle.markFlushed();
      }
    },
    flushUnloadSync: (spill, discardSpill) => {
      const pending = batchProcessor.drainSync();
      if (otlpExporter) {
        otlpExporter.exportUnloadSync(pending, spill, discardSpill);
      } else if (pending.length > 0) {
        exporter.export(pending, () => undefined);
      }
      if (pending.length > 0) lifecycle.markFlushed();
    },
    sendSerializedBytes: async (bytes) => {
      if (!otlpExporter) return true;
      return otlpExporter.sendSerialized(bytes);
    },
    setSessionId: (sessionId) => sessionState.setSessionId(sessionId),
    shutdown: async () => {
      bodyHooks.dispose();
      await provider.shutdown();
      if (registeredGlobal && getGlobalTracerProviderDelegate() === provider) {
        trace.disable();
      }
    },
  };
  return runtime;
}

class SoftprobeSessionAttributeProcessor implements SpanProcessor {
  constructor(private readonly sessionProvider: SessionProvider) {}

  onStart(span: Span): void {
    const sessionId = this.sessionProvider.getSessionId();
    if (sessionId) {
      span.setAttribute(SESSION_ID, sessionId);
      span.setAttribute(SOFTPROBE_SESSION_ID, sessionId);
    }
  }

  onEnd(_span: ReadableSpan): void {}

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

class HttpSpanObserverProcessor implements SpanProcessor {
  constructor(
    private readonly onHttpSpanStart?: (info: {
      readonly traceId: string;
      readonly spanId: string;
      readonly method?: string;
      readonly url?: string;
      readonly urlTemplate?: string;
    }) => void,
    private readonly onHttpSpan?: (info: CausedHttpTrace) => void,
  ) {}

  onStart(span: Span): void {
    if (span.kind !== SpanKind.CLIENT) return;
    const ctx = span.spanContext();
    let url: string | undefined;
    let method: string | undefined;
    let urlTemplate: string | undefined;
    if ("attributes" in span && isRecordObject(span.attributes)) {
      const rawUrl = String(span.attributes["url.full"] ?? span.attributes["http.url"] ?? "").trim();
      if (rawUrl) url = rawUrl;
      const rawName = "name" in span && typeof span.name === "string" ? span.name : "";
      const rawMethod = String(
        span.attributes["http.request.method"] ?? span.attributes["http.method"] ?? rawName,
      )
        .trim()
        .toUpperCase();
      if (rawMethod) method = rawMethod;
      const rawTpl = span.attributes["url.template"];
      if (typeof rawTpl === "string" && rawTpl.length > 0) urlTemplate = rawTpl;
    }
    this.onHttpSpanStart?.({
      traceId: ctx.traceId,
      spanId: ctx.spanId,
      ...(method !== undefined ? { method } : {}),
      ...(url !== undefined ? { url } : {}),
      ...(urlTemplate !== undefined ? { urlTemplate } : {}),
    });
  }

  onEnd(span: ReadableSpan): void {
    if (span.kind !== SpanKind.CLIENT) return;
    const url = String(span.attributes["url.full"] ?? span.attributes["http.url"] ?? "").trim();
    if (!url) return;
    const method = String(
      span.attributes["http.request.method"] ??
        span.attributes["http.method"] ??
        span.name ??
        "GET",
    )
      .trim()
      .toUpperCase();
    const rawTemplate = span.attributes["url.template"];
    const urlTemplate = typeof rawTemplate === "string" && rawTemplate.length > 0 ? rawTemplate : undefined;
    const rawStatus = span.attributes["http.response.status_code"] ?? span.attributes["http.status_code"];
    const status = typeof rawStatus === "number" && Number.isInteger(rawStatus) ? rawStatus : undefined;
    const ctx = span.spanContext();
    this.onHttpSpan?.({
      traceId: ctx.traceId,
      spanId: ctx.spanId,
      method,
      url,
      ...(urlTemplate !== undefined ? { urlTemplate } : {}),
      ...(status !== undefined ? { status } : {}),
    });
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

class BrowserSpanBatcher implements SpanProcessor {
  private readonly queue: ReadableSpan[] = [];
  private readonly inflight = new Set<Promise<void>>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(
    private readonly exporter: SpanExporter,
    private readonly options: {
      scheduledDelayMillis: number;
      maxExportBatchSize: number;
    },
  ) {}

  onStart(_span: Span): void {}

  onEnd(span: ReadableSpan): void {
    if (this.stopped) return;
    this.queue.push(span);
    if (this.queue.length >= this.options.maxExportBatchSize) {
      this.clearTimer();
      void this.exportBatch(this.queue.splice(0, this.options.maxExportBatchSize));
      return;
    }
    this.schedule();
  }

  drainSync(): ReadableSpan[] {
    this.clearTimer();
    if (this.queue.length === 0) return [];
    return this.queue.splice(0, this.queue.length);
  }

  async forceFlush(): Promise<void> {
    this.clearTimer();
    while (this.queue.length > 0) {
      await this.exportBatch(this.queue.splice(0, this.options.maxExportBatchSize));
    }
    await Promise.allSettled([...this.inflight]);
    await this.exporter.forceFlush?.();
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    await this.forceFlush();
    await this.exporter.shutdown?.();
  }

  private schedule(): void {
    if (this.timer !== null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.queue.length > 0) {
        void this.exportBatch(this.queue.splice(0, this.options.maxExportBatchSize));
      }
    }, this.options.scheduledDelayMillis);
  }

  private clearTimer(): void {
    if (this.timer === null) return;
    clearTimeout(this.timer);
    this.timer = null;
  }

  private exportBatch(batch: ReadableSpan[]): Promise<void> {
    if (batch.length === 0) return Promise.resolve();
    const task = new Promise<void>((resolve) => {
      try {
        this.exporter.export(batch, () => resolve());
      } catch {
        resolve();
      }
    }).finally(() => {
      this.inflight.delete(task);
    });
    this.inflight.add(task);
    return task;
  }
}
