import diagnosticsChannel from "node:diagnostics_channel";
import http from "node:http";
import https from "node:https";
import { createRequire, syncBuiltinESMExports } from "node:module";
import {
  ROOT_CONTEXT,
  context as otelContext,
  diag as otelDiag,
  propagation as otelPropagation,
  trace as otelTrace,
  type Attributes,
  type Context,
  type Span,
  type SpanContext,
  type TimeInput,
  type Tracer,
} from "@opentelemetry/api";
import {
  SoftprobeClient,
  SP_REPLAY_SIG_HEADER,
  buildOutgoingSoftprobeHeaders,
  createSpanAttributeRedactor,
  defaultRedactKeys,
  extractTraceContext,
  getPropagatedAttributes,
  getSoftprobeAlsState,
  isGlobalSoftprobePropagatorActive,
  isGlobalSoftprobeProviderActive,
  isNoopGlobalTracerProvider,
  isValidTraceparentHeader,
  mergeBaggageHeaderValues,
  withAttributes,
  withExtractedHeaders,
  withSoftprobeSpan,
  type JsonValue,
  type SoftprobeClientOptions,
  type SpanAttributeRedactor,
} from "@softprobe/tracing";

export type SoftprobePrompt = {
  name: string;
  version: number;
  isFallback?: boolean;
};

export type SoftprobeVercelAiSdkIntegrationOptions = {
  tracer?: Tracer;
  ingestionKey?: string;
  baseUrl?: string;
  otlp?: SoftprobeClientOptions["otlp"];
  resourceAttributes?: SoftprobeClientOptions["resourceAttributes"];
  serviceName?: string;
  agentName?: string;
  environment?: string;
  spanExporter?: SoftprobeClientOptions["spanExporter"];
  useSimpleProcessor?: SoftprobeClientOptions["useSimpleProcessor"];
  registerProvider?: SoftprobeClientOptions["registerProvider"];
  redactKeys?: SoftprobeClientOptions["redactKeys"];
};

export type OpenTelemetrySpanType = string;

const PROMPT_SPAN_TYPES = new Set<string>([
  "languageModel",
  "embedding",
  "reranking",
  "doGenerate",
  "doStream",
  "generate",
]);

const SESSION_ID_KEYS = [
  "sessionId",
  "session_id",
  "threadId",
  "thread_id",
  "conversationId",
  "conversation_id",
  "chatId",
  "chat_id",
];

const USER_ID_KEYS = ["userId", "user_id"];

function observationTypeFor(spanType: string, operationId?: string): string {
  if (spanType.includes("tool")) return "tool";
  if (spanType.includes("embed") || operationId?.includes("embed")) {
    return "embedding";
  }
  if (
    spanType.includes("languageModel") ||
    spanType.toLowerCase().includes("generate") ||
    spanType.includes("doStream") ||
    spanType.includes("doGenerate")
  ) {
    return "generation";
  }
  if (spanType.includes("rerank") || operationId?.includes("rerank")) {
    return "retriever";
  }
  if (spanType === "operation") return "agent";
  return "span";
}

function readPropagatedIdentity(): { sessionId?: string; userId?: string } {
  try {
    return getPropagatedAttributes() ?? {};
  } catch {
    return {};
  }
}

const kSoftprobeHttpPatched = Symbol.for("softprobe.vercelAi.httpPatched");
const kSoftprobeFetchPatched = Symbol.for("softprobe.vercelAi.fetchPatched");
const kSoftprobeHttpClientPatched = Symbol.for(
  "softprobe.vercelAi.httpClientPatched",
);
const SESSION_HEADER_KEYS = [
  "x-softprobe-session-id",
  "x-session-id",
  "x-conversation-id",
  "x-thread-id",
  "x-chat-id",
];
const kSoftprobeExcludedPrefixes = Symbol.for(
  "softprobe.vercelAi.excludedCollectorPrefixes.v1",
);
const excludedCollectorPrefixes: Set<string> = (() => {
  const store = globalThis as Record<symbol, unknown>;
  const existing = store[kSoftprobeExcludedPrefixes] as Set<string> | undefined;
  if (existing) return existing;
  const created = new Set<string>([
    "https://explorer.softprobe.ai/api/thelake",
    "https://explorer-staging.softprobe.ai/api/thelake",
  ]);
  try {
    store[kSoftprobeExcludedPrefixes] = created;
  } catch {}
  return created;
})();

function registerExcludedBaseUrl(candidate: string | undefined): void {
  const trimmed = candidate?.trim().replace(/\/+$/, "");
  if (trimmed) excludedCollectorPrefixes.add(trimmed);
}

function shouldSkipOutgoingTracePropagation(rawUrl: string): boolean {
  if (!rawUrl) return false;
  for (const prefix of excludedCollectorPrefixes) {
    if (
      rawUrl === prefix ||
      rawUrl.startsWith(`${prefix}/`) ||
      rawUrl.startsWith(`${prefix}?`)
    ) {
      return true;
    }
  }
  try {
    const parsed = new URL(rawUrl, "http://127.0.0.1");
    if (/\/v1\/(?:traces|logs|metrics|scores)\/?$/i.test(parsed.pathname)) {
      return true;
    }
    if (/\/api\/thelake(?:\/|$)/i.test(parsed.pathname)) {
      return true;
    }
  } catch {}
  return false;
}

function hasAnyOutgoingHeader(headers: {
  traceparent?: string;
  tracestate?: string;
  baggage?: string;
  replaySig?: string;
}): boolean {
  return Boolean(
    headers.traceparent ||
      headers.tracestate ||
      headers.baggage ||
      headers.replaySig,
  );
}

function hasCustomerUndiciInstrumentation(): boolean {
  if (isGlobalSoftprobeProviderActive() || isNoopGlobalTracerProvider()) {
    return false;
  }
  try {
    return diagnosticsChannel.channel("undici:request:create").hasSubscribers;
  } catch {
    return false;
  }
}

function hasCustomerHttpClientInstrumentation(original: unknown): boolean {
  if (isGlobalSoftprobeProviderActive() || isNoopGlobalTracerProvider()) {
    return false;
  }
  return Boolean(
    original &&
      typeof original === "function" &&
      (original as { __wrapped?: boolean }).__wrapped,
  );
}

function patchGlobalFetch(): void {
  const current = globalThis.fetch as
    | (typeof fetch & Record<symbol, boolean> & { __original?: typeof fetch })
    | undefined;
  if (typeof current !== "function" || current[kSoftprobeFetchPatched]) return;

  const wrapped = function patchedFetch(
    this: unknown,
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    let probe: ReturnType<typeof buildOutgoingSoftprobeHeaders> | undefined;
    try {
      probe = buildOutgoingSoftprobeHeaders();
    } catch {
      return Reflect.apply(current, this, [input, init]) as Promise<Response>;
    }
    // Early return avoids unnecessary URL parsing & Header allocations when no Softprobe context is active.
    if (!hasAnyOutgoingHeader(probe)) {
      return Reflect.apply(current, this, [input, init]) as Promise<Response>;
    }
    let urlString = "";
    try {
      urlString =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : typeof Request !== "undefined" && input instanceof Request
              ? input.url
              : String(input);
    } catch {}
    if (shouldSkipOutgoingTracePropagation(urlString)) {
      return Reflect.apply(current, this, [input, init]) as Promise<Response>;
    }

    // When a foreign customer OTel SDK has undici instrumentation subscribed to
    // `undici:request:create`:
    // - If the global propagator is already wrapped by Softprobe (`wrapPropagator`),
    //   let undici + wrapped propagator inject all 4 headers cleanly ONCE.
    // - Otherwise, omit `traceparent` so undici never appends a duplicate line,
    //   while still merging `tracestate(sp=)`, `baggage`, and `X-SP-Replay-Sig`.
    const customerUndiciActive = hasCustomerUndiciInstrumentation();
    if (customerUndiciActive && isGlobalSoftprobePropagatorActive()) {
      return Reflect.apply(current, this, [input, init]) as Promise<Response>;
    }
    const skipTraceparent = customerUndiciActive;
    const isRequestInput =
      typeof Request !== "undefined" && input instanceof Request;

    const applyHeaders = (targetHeaders: Headers): void => {
      const existingTracestate = targetHeaders.get("tracestate") ?? undefined;
      const traceHeaders = buildOutgoingSoftprobeHeaders({
        existingTracestate,
      });
      if (
        !skipTraceparent &&
        !isValidTraceparentHeader(targetHeaders.get("traceparent")) &&
        traceHeaders.traceparent
      ) {
        targetHeaders.set("traceparent", traceHeaders.traceparent);
      }
      if (traceHeaders.tracestate) {
        targetHeaders.set("tracestate", traceHeaders.tracestate);
      }
      if (traceHeaders.baggage) {
        const mergedBaggage = mergeBaggageHeaderValues(
          targetHeaders.get("baggage") ?? undefined,
          traceHeaders.baggage,
        );
        if (mergedBaggage) {
          targetHeaders.set("baggage", mergedBaggage);
        }
      }
      if (
        traceHeaders.replaySig &&
        !targetHeaders.has(SP_REPLAY_SIG_HEADER)
      ) {
        targetHeaders.set(SP_REPLAY_SIG_HEADER, traceHeaders.replaySig);
      }
    };

    if (isRequestInput && init === undefined) {
      if (input.bodyUsed) {
        return Reflect.apply(current, this, [input]) as Promise<Response>;
      }
      // For bodyless Request objects (e.g. reusable GET Request constants),
      // derive a fresh Request so the caller's object is NEVER mutated.
      if (input.body === null) {
        let derived: Request | undefined;
        try {
          const headers = new Headers(input.headers);
          applyHeaders(headers);
          derived = new Request(input, { headers });
        } catch {
          derived = undefined;
        }
        return Reflect.apply(current, this, [
          derived ?? input,
        ]) as Promise<Response>;
      }
      // For streaming Request bodies (where deriving a new Request may throw
      // Undici `duplex` errors), mutate headers temporarily and restore after
      // the call settles (or if header application throws mid-way).
      const savedHeaders: Array<[string, string | null]> = [
        ["traceparent", input.headers.get("traceparent")],
        ["tracestate", input.headers.get("tracestate")],
        ["baggage", input.headers.get("baggage")],
        [SP_REPLAY_SIG_HEADER, input.headers.get(SP_REPLAY_SIG_HEADER)],
      ];
      const restoreHeaders = (): void => {
        try {
          for (const [k, prev] of savedHeaders) {
            if (prev === null) input.headers.delete(k);
            else input.headers.set(k, prev);
          }
        } catch {}
      };
      let applied = false;
      try {
        applyHeaders(input.headers);
        applied = true;
      } catch {
        restoreHeaders();
      }
      if (!applied) {
        return Reflect.apply(current, this, [input]) as Promise<Response>;
      }
      let resultPromise: Promise<Response>;
      try {
        resultPromise = Reflect.apply(current, this, [
          input,
        ]) as Promise<Response>;
      } catch (err) {
        restoreHeaders();
        throw err;
      }
      if (resultPromise && typeof resultPromise.finally === "function") {
        void resultPromise.finally(restoreHeaders).catch(() => {});
      } else {
        restoreHeaders();
      }
      return resultPromise;
    }

    let nextInit: RequestInit | undefined;
    try {
      const baseHeaders =
        init?.headers ?? (isRequestInput ? input.headers : undefined);
      const headers = new Headers(baseHeaders);
      applyHeaders(headers);
      nextInit = { ...(init ?? {}), headers };
    } catch {
      nextInit = undefined;
    }
    return Reflect.apply(
      current,
      this,
      nextInit !== undefined ? [input, nextInit] : [input, init],
    ) as Promise<Response>;
  };
  Object.defineProperty(wrapped, kSoftprobeFetchPatched, { value: true });
  if (current.__original) {
    Object.defineProperty(wrapped, "__original", { value: current.__original });
  }
  globalThis.fetch = wrapped as typeof fetch;
}

function appendHeaderValue(
  current: string | undefined,
  val: unknown,
): string | undefined {
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return current;
    return current ? `${current},${trimmed}` : trimmed;
  }
  if (Array.isArray(val)) {
    let acc = current;
    for (const item of val) {
      acc = appendHeaderValue(acc, item);
    }
    return acc;
  }
  return current;
}

function injectIntoTupleArrayHeaders(
  existing: Array<[string, string]>,
  skipTraceparent: boolean,
): Array<[string, string]> {
  let hasTraceparent = false;
  let hasReplaySig = false;
  let priorTracestate: string | undefined;
  let priorBaggage: string | undefined;
  const kept: Array<[string, string]> = [];

  for (const [k, v] of existing) {
    const lower = k.toLowerCase();
    if (lower === "traceparent") {
      if (isValidTraceparentHeader(v)) {
        hasTraceparent = true;
        kept.push([k, v]);
      }
    } else if (lower === "tracestate") {
      priorTracestate = appendHeaderValue(priorTracestate, v);
    } else if (lower === "baggage") {
      priorBaggage = appendHeaderValue(priorBaggage, v);
    } else if (lower === SP_REPLAY_SIG_HEADER.toLowerCase()) {
      hasReplaySig = true;
      kept.push([k, v]);
    } else {
      kept.push([k, v]);
    }
  }

  const traceHeaders = buildOutgoingSoftprobeHeaders({
    existingTracestate: priorTracestate,
  });
  if (!skipTraceparent && !hasTraceparent && traceHeaders.traceparent) {
    kept.push(["traceparent", traceHeaders.traceparent]);
  }
  if (traceHeaders.tracestate) {
    kept.push(["tracestate", traceHeaders.tracestate]);
  } else if (priorTracestate) {
    kept.push(["tracestate", priorTracestate]);
  }
  const mergedBaggage = mergeBaggageHeaderValues(
    priorBaggage,
    traceHeaders.baggage,
  );
  if (mergedBaggage) {
    kept.push(["baggage", mergedBaggage]);
  }
  if (!hasReplaySig && traceHeaders.replaySig) {
    kept.push([SP_REPLAY_SIG_HEADER, traceHeaders.replaySig]);
  }
  return kept;
}

function injectIntoFlatArrayHeaders(
  existing: string[],
  skipTraceparent: boolean,
): string[] {
  if (existing.length % 2 !== 0) return existing;
  let hasTraceparent = false;
  let hasReplaySig = false;
  let priorTracestate: string | undefined;
  let priorBaggage: string | undefined;
  const kept: string[] = [];

  for (let i = 0; i < existing.length; i += 2) {
    const k = existing[i]!;
    const v = existing[i + 1]!;
    const lower = k.toLowerCase();
    if (lower === "traceparent") {
      if (isValidTraceparentHeader(v)) {
        hasTraceparent = true;
        kept.push(k, v);
      }
    } else if (lower === "tracestate") {
      priorTracestate = appendHeaderValue(priorTracestate, v);
    } else if (lower === "baggage") {
      priorBaggage = appendHeaderValue(priorBaggage, v);
    } else if (lower === SP_REPLAY_SIG_HEADER.toLowerCase()) {
      hasReplaySig = true;
      kept.push(k, v);
    } else {
      kept.push(k, v);
    }
  }

  const traceHeaders = buildOutgoingSoftprobeHeaders({
    existingTracestate: priorTracestate,
  });
  if (!skipTraceparent && !hasTraceparent && traceHeaders.traceparent) {
    kept.push("traceparent", traceHeaders.traceparent);
  }
  if (traceHeaders.tracestate) {
    kept.push("tracestate", traceHeaders.tracestate);
  } else if (priorTracestate) {
    kept.push("tracestate", priorTracestate);
  }
  const mergedBaggage = mergeBaggageHeaderValues(
    priorBaggage,
    traceHeaders.baggage,
  );
  if (mergedBaggage) {
    kept.push("baggage", mergedBaggage);
  }
  if (!hasReplaySig && traceHeaders.replaySig) {
    kept.push(SP_REPLAY_SIG_HEADER, traceHeaders.replaySig);
  }
  return kept;
}

function withInjectedNodeHeaders(
  existing: unknown,
  skipTraceparent = false,
): unknown {
  if (Array.isArray(existing)) {
    if (existing.length === 0) {
      const traceHeaders = buildOutgoingSoftprobeHeaders();
      const out: string[] = [];
      if (!skipTraceparent && traceHeaders.traceparent) {
        out.push("traceparent", traceHeaders.traceparent);
      }
      if (traceHeaders.tracestate) out.push("tracestate", traceHeaders.tracestate);
      if (traceHeaders.baggage) out.push("baggage", traceHeaders.baggage);
      if (traceHeaders.replaySig) out.push(SP_REPLAY_SIG_HEADER, traceHeaders.replaySig);
      return out;
    }
    if (
      existing.every(
        (item) =>
          Array.isArray(item) &&
          item.length === 2 &&
          typeof item[0] === "string" &&
          typeof item[1] === "string",
      )
    ) {
      return injectIntoTupleArrayHeaders(
        existing as Array<[string, string]>,
        skipTraceparent,
      );
    }
    if (existing.every((item) => typeof item === "string")) {
      return injectIntoFlatArrayHeaders(existing as string[], skipTraceparent);
    }
    return existing;
  }

  if (existing && typeof existing === "object") {
    const record = existing as Record<string, unknown>;
    const next: Record<string, unknown> = {};
    let hasTraceparent = false;
    let hasReplaySig = false;
    let priorTracestate: string | undefined;
    let priorBaggage: string | undefined;

    for (const [key, val] of Object.entries(record)) {
      const lower = key.toLowerCase();
      if (lower === "traceparent") {
        const strVal =
          typeof val === "string"
            ? val
            : Array.isArray(val) && typeof val[0] === "string"
              ? val[0]
              : undefined;
        if (isValidTraceparentHeader(strVal)) {
          hasTraceparent = true;
          next[key] = val;
        }
      } else if (lower === "tracestate") {
        priorTracestate = appendHeaderValue(priorTracestate, val);
      } else if (lower === "baggage") {
        priorBaggage = appendHeaderValue(priorBaggage, val);
      } else if (lower === SP_REPLAY_SIG_HEADER.toLowerCase()) {
        hasReplaySig = true;
        next[key] = val;
      } else {
        next[key] = val;
      }
    }

    const traceHeaders = buildOutgoingSoftprobeHeaders({
      existingTracestate: priorTracestate,
    });
    if (!skipTraceparent && !hasTraceparent && traceHeaders.traceparent) {
      next.traceparent = traceHeaders.traceparent;
    }
    if (traceHeaders.tracestate) {
      next.tracestate = traceHeaders.tracestate;
    } else if (priorTracestate) {
      next.tracestate = priorTracestate;
    }
    const mergedBaggage = mergeBaggageHeaderValues(
      priorBaggage,
      traceHeaders.baggage,
    );
    if (mergedBaggage) {
      next.baggage = mergedBaggage;
    }
    if (!hasReplaySig && traceHeaders.replaySig) {
      next[SP_REPLAY_SIG_HEADER] = traceHeaders.replaySig;
    }
    return next;
  }

  const traceHeaders = buildOutgoingSoftprobeHeaders();
  return {
    ...(!skipTraceparent && traceHeaders.traceparent
      ? { traceparent: traceHeaders.traceparent }
      : {}),
    ...(traceHeaders.tracestate ? { tracestate: traceHeaders.tracestate } : {}),
    ...(traceHeaders.baggage ? { baggage: traceHeaders.baggage } : {}),
    ...(traceHeaders.replaySig ? { [SP_REPLAY_SIG_HEADER]: traceHeaders.replaySig } : {}),
  };
}

function resolveNodeRequestUrl(
  defaultProtocol: string,
  firstArg: unknown,
  secondArg: unknown,
): string {
  if (typeof firstArg === "string") return firstArg;
  if (firstArg instanceof URL) return firstArg.href;
  const opts = (
    firstArg && typeof firstArg === "object"
      ? firstArg
      : secondArg && typeof secondArg === "object"
        ? secondArg
        : undefined
  ) as
    | {
        protocol?: string;
        hostname?: string;
        host?: string;
        port?: string | number;
        path?: string;
      }
    | undefined;
  if (!opts) return "";
  const protocol = opts.protocol || defaultProtocol;
  const host =
    opts.host ||
    (opts.hostname
      ? `${opts.hostname}${opts.port ? `:${opts.port}` : ""}`
      : "127.0.0.1");
  const path = opts.path || "/";
  return `${protocol}//${host}${path.startsWith("/") ? path : `/${path}`}`;
}

function patchHttpClientModule(
  mod: { request: (...args: unknown[]) => unknown; get: (...args: unknown[]) => unknown } &
    Record<symbol, boolean>,
  defaultProtocol: string,
): void {
  if (!mod || mod[kSoftprobeHttpClientPatched]) return;
  mod[kSoftprobeHttpClientPatched] = true;

  const wrapMethod = (
    original: (...args: unknown[]) => unknown,
  ): ((...args: unknown[]) => unknown) =>
    function patchedClientMethod(this: unknown, ...args: unknown[]): unknown {
      let probe: ReturnType<typeof buildOutgoingSoftprobeHeaders> | undefined;
      try {
        probe = buildOutgoingSoftprobeHeaders();
      } catch {
        return Reflect.apply(original, this, args);
      }
      // Early return avoids unnecessary URL parsing & header copying when no Softprobe context is active.
      if (!hasAnyOutgoingHeader(probe)) return Reflect.apply(original, this, args);
      const url = resolveNodeRequestUrl(defaultProtocol, args[0], args[1]);
      if (shouldSkipOutgoingTracePropagation(url)) {
        return Reflect.apply(original, this, args);
      }
      const customerHttpActive = hasCustomerHttpClientInstrumentation(original);
      if (customerHttpActive && isGlobalSoftprobePropagatorActive()) {
        return Reflect.apply(original, this, args);
      }
      let nextArgs: unknown[] = args;
      try {
        const skipTraceparent = customerHttpActive;
        if (typeof args[0] === "string" || args[0] instanceof URL) {
          if (
            args[1] &&
            typeof args[1] === "object" &&
            !(args[1] instanceof URL)
          ) {
            const opts = args[1] as Record<string, unknown>;
            const nextOpts = {
              ...opts,
              headers: withInjectedNodeHeaders(opts.headers, skipTraceparent),
            };
            nextArgs = [args[0], nextOpts, ...args.slice(2)];
          } else {
            nextArgs = [
              args[0],
              { headers: withInjectedNodeHeaders(undefined, skipTraceparent) },
              ...args.slice(1),
            ];
          }
        } else if (args[0] && typeof args[0] === "object") {
          const opts = args[0] as Record<string, unknown>;
          const nextOpts = {
            ...opts,
            headers: withInjectedNodeHeaders(opts.headers, skipTraceparent),
          };
          nextArgs = [nextOpts, ...args.slice(1)];
        }
      } catch {
        nextArgs = args;
      }
      return Reflect.apply(original, this, nextArgs);
    };

  if (typeof mod.request === "function") {
    mod.request = wrapMethod(mod.request);
  }
  if (typeof mod.get === "function") {
    mod.get = wrapMethod(mod.get);
  }
}

function headerString(
  headers: Record<string, unknown> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const raw = headers[name] ?? headers[name.toLowerCase()];
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (Array.isArray(raw) && typeof raw[0] === "string" && raw[0].trim()) {
    return raw[0].trim();
  }
  return undefined;
}

function extractIncomingSessionId(req: {
  url?: string;
  headers?: Record<string, unknown>;
}): string | undefined {
  for (const key of SESSION_HEADER_KEYS) {
    const value = headerString(req.headers, key);
    if (value && /^[!-~]{1,128}$/.test(value)) return value;
  }
  const rawUrl = typeof req.url === "string" ? req.url : "";
  if (rawUrl) {
    const pathMatch = rawUrl.match(/(?:^|\/)sessions?\/([!-~]{1,128}?)(?:\/|\?|$)/);
    if (pathMatch?.[1] && /^[!-~]{1,128}$/.test(pathMatch[1])) {
      try {
        const decoded = decodeURIComponent(pathMatch[1]);
        if (/^[!-~]{1,128}$/.test(decoded)) return decoded;
      } catch {
        // Ignore malformed path encoding and fall through to searchParams check.
      }
    }
    try {
      const parsed = new URL(rawUrl, "http://127.0.0.1");
      for (const key of SESSION_ID_KEYS) {
        const param = parsed.searchParams.get(key)?.trim();
        if (param && /^[!-~]{1,128}$/.test(param)) return param;
      }
    } catch {}
  }
  return undefined;
}

function patchServerPrototype(proto: unknown): void {
  const target = proto as
    | ({ emit: (...args: unknown[]) => boolean } & Record<symbol, boolean>)
    | null
    | undefined;
  if (!target || typeof target.emit !== "function" || target[kSoftprobeHttpPatched]) {
    return;
  }
  target[kSoftprobeHttpPatched] = true;
  const originalEmit = target.emit;
  target.emit = function patchedEmit(
    this: unknown,
    event: unknown,
    ...args: unknown[]
  ): boolean {
    if (event === "request" && args[0] && typeof args[0] === "object") {
      const req = args[0] as {
        url?: string;
        headers?: Record<string, unknown>;
      };
      let sessionId: string | undefined;
      try {
        sessionId = extractIncomingSessionId(req);
      } catch {
        sessionId = undefined;
      }
      const invoke = (): boolean =>
        Reflect.apply(originalEmit, this, [event, ...args]) as boolean;
      const runInSoftprobeAls = (): boolean =>
        withExtractedHeaders(req.headers, () =>
          sessionId
            ? (withAttributes({ sessionId }, invoke) as boolean)
            : invoke(),
        );
      // Only propagate into global OTel context when Softprobe explicitly owns
      // the global provider (`registerProvider: true` greenfield mode).
      if (isGlobalSoftprobeProviderActive()) {
        const nextGlobalCtx = extractTraceContext(
          req.headers,
          otelContext.active(),
        );
        return otelContext.with(nextGlobalCtx, runInSoftprobeAls);
      }
      return runInSoftprobeAls();
    }
    return Reflect.apply(originalEmit, this, [event, ...args]) as boolean;
  };
}

export function installIncomingHttpContextPropagation(options?: {
  excludedBaseUrl?: string;
}): void {
  registerExcludedBaseUrl(options?.excludedBaseUrl);
  registerExcludedBaseUrl(process.env.SOFTPROBE_BASE_URL);
  registerExcludedBaseUrl(process.env.OTEL_EXPORTER_OTLP_ENDPOINT);
  registerExcludedBaseUrl(process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT);
  try {
    patchServerPrototype(http.Server.prototype);
    patchServerPrototype(https.Server.prototype);
    patchGlobalFetch();
    patchHttpClientModule(
      http as unknown as {
        request: (...args: unknown[]) => unknown;
        get: (...args: unknown[]) => unknown;
      } & Record<symbol, boolean>,
      "http:",
    );
    patchHttpClientModule(
      https as unknown as {
        request: (...args: unknown[]) => unknown;
        get: (...args: unknown[]) => unknown;
      } & Record<symbol, boolean>,
      "https:",
    );
    syncBuiltinESMExports();
  } catch {}
}

function firstString(
  context: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | undefined {
  if (!context) return undefined;
  for (const key of keys) {
    const value = context[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

const DIRECT_SESSION_ATTRIBUTE_KEYS = [
  "session.id",
  "sp.session.id",
  "gen_ai.conversation.id",
  ...SESSION_ID_KEYS,
];

const DIRECT_USER_ATTRIBUTE_KEYS = [
  "user.id",
  "sp.user.id",
  ...USER_ID_KEYS,
];

const TELEMETRY_METADATA_PREFIX = "ai.telemetry.metadata.";
const TELEMETRY_SESSION_KEYS = SESSION_ID_KEYS.map(
  (key) => `${TELEMETRY_METADATA_PREFIX}${key}`,
);
const TELEMETRY_USER_KEYS = USER_ID_KEYS.map(
  (key) => `${TELEMETRY_METADATA_PREFIX}${key}`,
);

function readBaggageString(
  ctx: Context,
  keys: readonly string[],
): string | undefined {
  const contexts =
    ctx === otelContext.active() ? [ctx] : [ctx, otelContext.active()];
  for (const candidateCtx of contexts) {
    try {
      const baggage = otelPropagation.getBaggage(candidateCtx);
      if (!baggage) continue;
      for (const key of keys) {
        const value = baggage.getEntry(key)?.value?.trim();
        if (value) return value;
      }
    } catch {}
  }
  // Fallback to Softprobe's private ALS baggage entries so inbound HTTP `baggage`
  // (`session.id`, `user.id`, etc.) still enriches spans when `registerProvider: false`.
  const alsBaggage = getSoftprobeAlsState().baggageEntries;
  for (const key of keys) {
    const value = alsBaggage[key]?.trim();
    if (value) return value;
  }
  return undefined;
}

function extractRecordIdentity(source: Record<string, unknown> | undefined): {
  sessionId?: string;
  userId?: string;
} {
  const nestedMetadata = isPlainObject(source?.metadata)
    ? source.metadata
    : undefined;
  const sessionId =
    firstString(source, DIRECT_SESSION_ATTRIBUTE_KEYS) ??
    firstString(nestedMetadata, SESSION_ID_KEYS) ??
    firstString(source, TELEMETRY_SESSION_KEYS);
  const userId =
    firstString(source, DIRECT_USER_ATTRIBUTE_KEYS) ??
    firstString(nestedMetadata, USER_ID_KEYS) ??
    firstString(source, TELEMETRY_USER_KEYS);
  return { sessionId, userId };
}

// OTel GenAI Agent Spans semantic conventions define `gen_ai.conversation.id`
// as a multi-trace session/conversation identifier; omit session attributes
// when no explicit, metadata, propagated HTTP, or baggage session ID exists.
function resolveSpanIdentity(
  source: Record<string, unknown> | undefined,
  ctx: Context = otelContext.active(),
): { sessionId?: string; userId?: string } {
  const fromRecord = extractRecordIdentity(source);
  const propagated = readPropagatedIdentity();
  const sessionId =
    fromRecord.sessionId ??
    propagated.sessionId?.trim() ??
    readBaggageString(ctx, DIRECT_SESSION_ATTRIBUTE_KEYS);
  const userId =
    fromRecord.userId ??
    propagated.userId?.trim() ??
    readBaggageString(ctx, DIRECT_USER_ATTRIBUTE_KEYS);
  return {
    sessionId: sessionId || undefined,
    userId: userId || undefined,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeSerialize(value: unknown): string | undefined {
  try {
    if (value == null) return undefined;
    return JSON.stringify(value);
  } catch {
    return "<failed to serialize>";
  }
}

function trySetMutableAttribute(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  const desc = Object.getOwnPropertyDescriptor(target, key);
  if (desc) {
    if (desc.writable === false || (desc.get && !desc.set)) return;
  } else if (!Object.isExtensible(target)) {
    return;
  }
  try {
    target[key] = value;
  } catch {
    // Ignore read-only/frozen attribute maps so span.end() never throws.
  }
}

function redactMetadataValue(
  attrKey: string,
  value: unknown,
  redactor: SpanAttributeRedactor,
): string | undefined {
  if (value == null) return undefined;
  if (redactor.isSensitiveKey(attrKey)) {
    return "[REDACTED]";
  }
  const redacted = redactor.redactValue(value as JsonValue);
  return typeof redacted === "string" ? redacted : safeSerialize(redacted);
}

function normalizePrompt(value: unknown): SoftprobePrompt | undefined {
  if (!isPlainObject(value)) return undefined;
  if (typeof value.name !== "string" || typeof value.version !== "number") {
    return undefined;
  }
  return {
    name: value.name,
    version: value.version,
    isFallback:
      typeof value.isFallback === "boolean" ? value.isFallback : false,
  };
}

/**
 * Enrich AI SDK / OTEL spans with Softprobe observation attributes.
 * Works standalone for AI SDK v6 `experimental_telemetry` metadata mapping,
 * and is used by SoftprobeVercelAiSdkIntegration for AI SDK 7.
 */
export function createSoftprobeObservationAttributes(params: {
  runtimeContext?: Record<string, unknown>;
  spanType: OpenTelemetrySpanType;
  operationId?: string;
  redactKeys?: string[];
}): Attributes {
  const { runtimeContext, spanType, operationId } = params;
  const redactor = createSpanAttributeRedactor(
    params.redactKeys !== undefined
      ? [...params.redactKeys]
      : defaultRedactKeys(),
  );
  const observationType = observationTypeFor(String(spanType), operationId);
  const attributes: Attributes = {
    "sp.observation.type": observationType,
  };

  const { sessionId, userId } = resolveSpanIdentity(runtimeContext);
  if (sessionId) {
    attributes["session.id"] = sessionId;
    attributes["sp.session.id"] = sessionId;
    attributes["gen_ai.conversation.id"] = sessionId;
  }

  if (userId) {
    attributes["user.id"] = userId;
    attributes["sp.user.id"] = userId;
  }

  if (!runtimeContext) return attributes;

  const { softprobePrompt, langfusePrompt, ...metadata } = runtimeContext;
  const prompt = normalizePrompt(softprobePrompt ?? langfusePrompt);

  if (PROMPT_SPAN_TYPES.has(String(spanType)) && prompt && !prompt.isFallback) {
    attributes["sp.prompt.name"] = prompt.name;
    attributes["sp.prompt.version"] = prompt.version;
  }

  if (observationType === "tool") {
    const toolName = firstString(runtimeContext, [
      "toolName",
      "tool_name",
      "name",
    ]);
    const toolCallId = firstString(runtimeContext, [
      "toolCallId",
      "tool_call_id",
      "callId",
      "call_id",
    ]);
    if (toolName) attributes["gen_ai.tool.name"] = toolName;
    if (toolCallId) attributes["gen_ai.tool.call.id"] = toolCallId;
    attributes["sp.tool.kind"] = "function";
    const status = firstString(runtimeContext, ["toolStatus", "status"]);
    if (status) attributes["sp.tool.status"] = status;
  }

  for (const [key, value] of Object.entries(metadata)) {
    if (
      [
        "toolName",
        "tool_name",
        "toolCallId",
        "tool_call_id",
        "callId",
        "call_id",
        "toolStatus",
        "status",
        "name",
      ].includes(key)
    ) {
      continue;
    }
    const attrKey = `sp.metadata.${key}`;
    const serialized = redactMetadataValue(attrKey, value, redactor);
    if (serialized != null) {
      attributes[attrKey] = serialized;
    }
  }

  return attributes;
}

type OtelSpanProcessor = NonNullable<
  SoftprobeClientOptions["spanProcessors"]
>[number];

export type SoftprobeVercelAiSpanProcessorOptions = {
  redactKeys?: string[];
};

type ReadableAiSpanEventLike = {
  readonly name?: string;
  readonly attributes?: Record<string, unknown>;
};

type ReadableAiSpanLike = {
  readonly name?: string;
  readonly attributes?: Record<string, unknown>;
  readonly events?: readonly ReadableAiSpanEventLike[];
  readonly instrumentationLibrary?: { readonly name?: string };
  readonly instrumentationScope?: { readonly name?: string };
  readonly endTime?: TimeInput;
  spanContext?(): SpanContext;
};

function isVercelAiSpan(span: ReadableAiSpanLike): boolean {
  const scopeName =
    span.instrumentationScope?.name ?? span.instrumentationLibrary?.name;
  if (scopeName === "ai") return true;
  const name = span.name ?? "";
  if (
    name.startsWith("ai.") ||
    name.startsWith("invoke_agent") ||
    name.startsWith("chat ") ||
    name.startsWith("execute_tool")
  ) {
    return true;
  }
  const attrs = span.attributes;
  if (!attrs) return false;
  if (attrs["sp.observation.type"] !== undefined) return true;
  return Object.keys(attrs).some(
    (key) => key.startsWith("ai.") || key.startsWith("gen_ai."),
  );
}

function inferVercelAiSpanType(
  spanName: string,
  attrs: Record<string, unknown>,
): string {
  const operationId =
    typeof attrs["ai.operationId"] === "string"
      ? attrs["ai.operationId"]
      : typeof attrs["operation.name"] === "string"
        ? attrs["operation.name"]
        : spanName;
  const genAiOp =
    typeof attrs["gen_ai.operation.name"] === "string"
      ? attrs["gen_ai.operation.name"]
      : "";
  if (
    operationId === "ai.toolCall" ||
    operationId.includes("tool") ||
    genAiOp === "execute_tool"
  ) {
    return "tool.call";
  }
  if (operationId.includes("doGenerate")) return "doGenerate";
  if (operationId.includes("doStream")) return "doStream";
  if (operationId.includes("embed") || genAiOp === "embeddings") {
    return "embedding";
  }
  if (operationId.includes("rerank")) return "reranking";
  if (
    genAiOp === "chat" ||
    genAiOp === "text_completion" ||
    genAiOp === "generate_content"
  ) {
    return "languageModel";
  }
  if (
    operationId.startsWith("ai.") ||
    genAiOp === "invoke_agent" ||
    genAiOp === "create_agent"
  ) {
    return "operation";
  }
  return "span";
}

const emittedReasoning = new WeakSet<ReadableAiSpanLike>();

function visibleReasoningParts(attrs: Record<string, unknown>): string[] {
  const output = attrs["gen_ai.output.messages"];
  const visible: string[] = [];
  if (typeof output === "string") {
    try {
      const messages: unknown = JSON.parse(output);
      if (Array.isArray(messages)) {
        for (const message of messages) {
          if (
            !isPlainObject(message) ||
            message.role !== "assistant" ||
            !Array.isArray(message.parts)
          ) continue;
          for (const part of message.parts) {
            if (
              isPlainObject(part) &&
              part.type === "reasoning" &&
              typeof part.content === "string" &&
              part.content.trim()
            ) {
              visible.push(part.content);
            }
          }
        }
      }
    } catch {
      // Older providers can report the reasoning text in the legacy attribute.
    }
  }
  if (visible.length) return visible;
  const legacy = attrs["ai.response.reasoning"];
  return typeof legacy === "string" && legacy.trim() ? [legacy] : [];
}

export class SoftprobeVercelAiSpanProcessor implements OtelSpanProcessor {
  private readonly redactor: SpanAttributeRedactor;

  constructor(
    options: SoftprobeVercelAiSpanProcessorOptions = {},
    private readonly getTracer = () => otelTrace.getTracer("softprobe.vercel-ai"),
  ) {
    const redactKeys =
      options.redactKeys !== undefined
        ? [...options.redactKeys]
        : defaultRedactKeys();
    this.redactor = createSpanAttributeRedactor(redactKeys);
  }

  onStart(
    span: Span & ReadableAiSpanLike,
    parentContext: Context = otelContext.active(),
  ): void {
    if (!isVercelAiSpan(span)) return;
    const attrs = isPlainObject(span.attributes) ? span.attributes : {};
    const operationId =
      typeof attrs["ai.operationId"] === "string"
        ? attrs["ai.operationId"]
        : undefined;
    const inferredType = inferVercelAiSpanType(span.name ?? "", attrs);
    const observationType =
      typeof attrs["sp.observation.type"] === "string"
        ? attrs["sp.observation.type"]
        : observationTypeFor(inferredType, operationId);
    if (attrs["sp.observation.type"] === undefined) {
      span.setAttribute("sp.observation.type", observationType);
    }

    const { sessionId, userId } = resolveSpanIdentity(attrs, parentContext);
    if (sessionId) {
      span.setAttribute("session.id", sessionId);
      span.setAttribute("sp.session.id", sessionId);
      span.setAttribute("gen_ai.conversation.id", sessionId);
    }
    if (userId) {
      span.setAttribute("user.id", userId);
      span.setAttribute("sp.user.id", userId);
    }

    if (observationType === "tool") {
      const toolName = firstString(attrs, [
        "gen_ai.tool.name",
        "ai.toolCall.name",
      ]);
      const toolCallId = firstString(attrs, [
        "gen_ai.tool.call.id",
        "ai.toolCall.id",
      ]);
      if (toolName && attrs["gen_ai.tool.name"] === undefined) {
        span.setAttribute("gen_ai.tool.name", toolName);
      }
      if (toolCallId && attrs["gen_ai.tool.call.id"] === undefined) {
        span.setAttribute("gen_ai.tool.call.id", toolCallId);
      }
      if (attrs["sp.tool.kind"] === undefined) {
        span.setAttribute("sp.tool.kind", "function");
      }
    }

    for (const [key, value] of Object.entries(attrs)) {
      if (!key.startsWith(TELEMETRY_METADATA_PREFIX)) continue;
      const metaKey = key.slice(TELEMETRY_METADATA_PREFIX.length);
      if (
        !metaKey ||
        SESSION_ID_KEYS.includes(metaKey) ||
        USER_ID_KEYS.includes(metaKey) ||
        attrs[`sp.metadata.${metaKey}`] !== undefined
      ) {
        continue;
      }
      const metaAttrKey = `sp.metadata.${metaKey}`;
      const serialized = redactMetadataValue(metaAttrKey, value, this.redactor);
      if (serialized != null) {
        span.setAttribute(metaAttrKey, serialized);
      }
    }
  }

  onEnd(span: ReadableAiSpanLike): void {
    if (!isVercelAiSpan(span)) return;
    if (isPlainObject(span.attributes)) {
      const attrs = span.attributes;
      if (attrs["gen_ai.conversation.id"] === undefined) {
        const { sessionId, userId } = extractRecordIdentity(attrs);
        if (sessionId) {
          trySetMutableAttribute(attrs, "session.id", sessionId);
          trySetMutableAttribute(attrs, "sp.session.id", sessionId);
          trySetMutableAttribute(attrs, "gen_ai.conversation.id", sessionId);
        }
        if (userId && attrs["user.id"] === undefined) {
          trySetMutableAttribute(attrs, "user.id", userId);
          trySetMutableAttribute(attrs, "sp.user.id", userId);
        }
      }
    }
    this.redactor.redactSpan(span);
    const attrs = span.attributes;
    if (!attrs || emittedReasoning.has(span)) return;
    const spanType = inferVercelAiSpanType(span.name ?? "", attrs);
    if (observationTypeFor(spanType) !== "generation") return;
    const parent = span.spanContext?.();
    if (!parent || !otelTrace.isSpanContextValid(parent)) return;
    const parts = visibleReasoningParts(attrs);
    if (!parts.length) return;

    emittedReasoning.add(span);
    const parentContext = otelTrace.setSpanContext(ROOT_CONTEXT, parent);
    const { sessionId, userId } = extractRecordIdentity(attrs);
    const identity = {
      "session.id": sessionId,
      "sp.session.id": sessionId,
      "gen_ai.conversation.id": sessionId,
      "user.id": userId,
      "sp.user.id": userId,
    };
    const tracer = this.getTracer();
    for (const text of parts) {
      tracer.startSpan("vercel-ai.generation.reasoning", {
        attributes: {
          ...identity,
          "sp.observation.type": "reasoning",
          "sp.output": safeSerialize(this.redactor.redactValue({ text })),
        },
        startTime: span.endTime,
      }, parentContext).end(span.endTime);
    }
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

function resolveDefaultClient(
  options: SoftprobeVercelAiSdkIntegrationOptions,
  redactKeys: string[] | undefined,
): SoftprobeClient | undefined {
  if (options.tracer) return undefined;
  try {
    const serviceName = options.serviceName?.trim();
    const agentName = options.agentName?.trim();
    let client: SoftprobeClient | undefined;
    client = SoftprobeClient.fromEnv({
      ...(options.ingestionKey !== undefined
        ? { ingestionKey: options.ingestionKey }
        : {}),
      ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
      ...(options.otlp !== undefined ? { otlp: options.otlp } : {}),
      ...(options.resourceAttributes !== undefined
        ? { resourceAttributes: options.resourceAttributes }
        : {}),
      ...(serviceName ? { serviceName } : {}),
      ...(agentName ? { agentName } : {}),
      ...(options.environment !== undefined
        ? { environment: options.environment }
        : {}),
      ...(options.spanExporter !== undefined
        ? { spanExporter: options.spanExporter }
        : {}),
      ...(options.useSimpleProcessor !== undefined
        ? { useSimpleProcessor: options.useSimpleProcessor }
        : {}),
      ...(options.registerProvider !== undefined
        ? { registerProvider: options.registerProvider }
        : {}),
      ...(redactKeys !== undefined ? { redactKeys: [...redactKeys] } : {}),
      spanProcessors: [
        new SoftprobeVercelAiSpanProcessor(
          { redactKeys },
          () => client?.tracer ?? otelTrace.getTracer("softprobe.vercel-ai"),
        ),
      ],
    });
    return client;
  } catch {
    return undefined;
  }
}

type AiSdkOtelDelegate = {
  executeTool: (params: unknown) => PromiseLike<unknown>;
  executeLanguageModelCall: (params: unknown) => PromiseLike<unknown>;
  onStart: (...args: unknown[]) => void;
  onStepStart: (...args: unknown[]) => void;
  onLanguageModelCallStart: (...args: unknown[]) => void;
  onLanguageModelCallEnd: (...args: unknown[]) => void;
  onToolExecutionStart: (...args: unknown[]) => void;
  onToolExecutionEnd: (...args: unknown[]) => void;
  onStepEnd: (...args: unknown[]) => void;
  onObjectStepStart: (...args: unknown[]) => void;
  onObjectStepEnd: (...args: unknown[]) => void;
  onEmbedStart: (...args: unknown[]) => void;
  onEmbedEnd: (...args: unknown[]) => void;
  onRerankStart: (...args: unknown[]) => void;
  onRerankEnd: (...args: unknown[]) => void;
  onEnd: (...args: unknown[]) => void;
  onAbort: (...args: unknown[]) => void;
  onError: (...args: unknown[]) => void;
};

function hasExecute(
  params: unknown,
): params is { execute: () => PromiseLike<unknown> } {
  return isPlainObject(params) && typeof params.execute === "function";
}

function createPassThroughDelegate(): AiSdkOtelDelegate {
  const noop = (): void => undefined;
  return {
    executeTool: (params: unknown) =>
      hasExecute(params) ? params.execute() : Promise.resolve(undefined),
    executeLanguageModelCall: (params: unknown) =>
      hasExecute(params) ? params.execute() : Promise.resolve(undefined),
    onStart: noop,
    onStepStart: noop,
    onLanguageModelCallStart: noop,
    onLanguageModelCallEnd: noop,
    onToolExecutionStart: noop,
    onToolExecutionEnd: noop,
    onStepEnd: noop,
    onObjectStepStart: noop,
    onObjectStepEnd: noop,
    onEmbedStart: noop,
    onEmbedEnd: noop,
    onRerankStart: noop,
    onRerankEnd: noop,
    onEnd: noop,
    onAbort: noop,
    onError: noop,
  };
}

/**
 * AI SDK Telemetry integration.
 * Delegates lifecycle to `@ai-sdk/otel` when installed (AI SDK 7+) and attaches
 * `SoftprobeVercelAiSpanProcessor` to the OTel provider for standard AI SDK spans.
 */
export class SoftprobeVercelAiSdkIntegration {
  private readonly delegate: AiSdkOtelDelegate;
  private readonly client?: SoftprobeClient;
  readonly tracer?: Tracer;

  constructor(options: SoftprobeVercelAiSdkIntegrationOptions = {}) {
    installIncomingHttpContextPropagation({
      excludedBaseUrl:
        options.otlp?.tracesEndpoint ?? options.otlp?.endpoint ?? options.baseUrl,
    });
    const redactKeys =
      options.redactKeys !== undefined ? [...options.redactKeys] : undefined;
    this.client = resolveDefaultClient(options, redactKeys);
    const tracer = options.tracer ?? this.client?.tracer;
    this.tracer = tracer;

    const require = createRequire(import.meta.url);
    let OpenTelemetryCtor: (new (opts: unknown) => AiSdkOtelDelegate) | undefined;
    try {
      OpenTelemetryCtor = require("@ai-sdk/otel").OpenTelemetry;
    } catch {
      OpenTelemetryCtor = undefined;
    }

    this.delegate = OpenTelemetryCtor
      ? new OpenTelemetryCtor({
          tracer,
          enrichSpan: ({
            spanType,
            operationId,
            runtimeContext,
          }: {
            spanType: OpenTelemetrySpanType;
            operationId?: string;
            runtimeContext?: Record<string, unknown>;
          }) =>
            createSoftprobeObservationAttributes({
              spanType,
              operationId,
              runtimeContext,
              redactKeys:
                redactKeys !== undefined ? [...redactKeys] : undefined,
            }),
        })
      : createPassThroughDelegate();
  }

  async forceFlush(): Promise<void> {
    await this.client?.forceFlush();
  }

  async shutdown(): Promise<void> {
    await this.client?.shutdown();
  }

  executeTool<T>(params: {
    callId: string;
    toolCallId: string;
    execute: () => PromiseLike<T>;
  }): PromiseLike<T> {
    return this.delegate.executeTool({
      ...params,
      execute: () => {
        const activeTool = otelTrace.getActiveSpan();
        // The delegate activates the tool span in OpenTelemetry's context.
        // Mirror it into Softprobe's scope so outbound requests use that parent.
        return activeTool && otelTrace.isSpanContextValid(activeTool.spanContext())
          ? withSoftprobeSpan(activeTool, params.execute)
          : params.execute();
      },
    }) as PromiseLike<T>;
  }

  executeLanguageModelCall<T>(params: {
    callId: string;
    execute: () => PromiseLike<T>;
  }): PromiseLike<T> {
    return this.delegate.executeLanguageModelCall(params) as PromiseLike<T>;
  }

  onStart(...args: unknown[]): void {
    this.delegate.onStart(...args);
  }
  onStepStart(...args: unknown[]): void {
    this.delegate.onStepStart(...args);
  }
  onLanguageModelCallStart(...args: unknown[]): void {
    this.delegate.onLanguageModelCallStart(...args);
  }
  onLanguageModelCallEnd(...args: unknown[]): void {
    this.delegate.onLanguageModelCallEnd(...args);
  }
  onToolExecutionStart(...args: unknown[]): void {
    this.delegate.onToolExecutionStart(...args);
  }
  onToolExecutionEnd(...args: unknown[]): void {
    this.delegate.onToolExecutionEnd(...args);
  }
  onStepEnd(...args: unknown[]): void {
    this.delegate.onStepEnd(...args);
  }
  onObjectStepStart(...args: unknown[]): void {
    this.delegate.onObjectStepStart(...args);
  }
  onObjectStepEnd(...args: unknown[]): void {
    this.delegate.onObjectStepEnd(...args);
  }
  onEmbedStart(...args: unknown[]): void {
    this.delegate.onEmbedStart(...args);
  }
  onEmbedEnd(...args: unknown[]): void {
    this.delegate.onEmbedEnd(...args);
  }
  onRerankStart(...args: unknown[]): void {
    this.delegate.onRerankStart(...args);
  }
  onRerankEnd(...args: unknown[]): void {
    this.delegate.onRerankEnd(...args);
  }
  onEnd(...args: unknown[]): void {
    this.delegate.onEnd(...args);
  }
  onAbort(...args: unknown[]): void {
    this.delegate.onAbort(...args);
  }
  onError(...args: unknown[]): void {
    this.delegate.onError(...args);
  }
}

/**
 * Initialize Softprobe telemetry and register it with the Vercel AI SDK in one call.
 * Reads the Ingestion Key from `OTEL_EXPORTER_OTLP_TRACES_HEADERS` and uses
 * standard OTLP endpoint, protocol, header, and resource variables.
 */
export function initVercelAiTelemetry(
  options: SoftprobeVercelAiSdkIntegrationOptions = {},
): SoftprobeVercelAiSdkIntegration {
  const integration = new SoftprobeVercelAiSdkIntegration(options);
  let registeredWithAi = false;
  try {
    const require = createRequire(import.meta.url);
    const ai = require("ai") as {
      registerTelemetry?: (integration: unknown) => void;
    };
    if (typeof ai.registerTelemetry === "function") {
      ai.registerTelemetry(integration);
      registeredWithAi = true;
    }
  } catch {}
  if (
    !registeredWithAi &&
    options.registerProvider === undefined &&
    options.tracer === undefined &&
    isNoopGlobalTracerProvider()
  ) {
    otelDiag.warn(
      "[@softprobe/vercel-ai-sdk] SoftprobeClient defaults to `registerProvider: false` to avoid hijacking customer OpenTelemetry SDKs. " +
        "For AI SDK v6 (where `ai.registerTelemetry` is unavailable), pass `experimental_telemetry: { isEnabled: true, tracer: telemetry.tracer }` " +
        "or opt into `registerProvider: true` in greenfield apps without an existing OTel SDK.",
    );
  }
  return integration;
}
