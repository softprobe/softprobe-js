import {
  context,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  TraceFlags,
  type Context,
  type Span,
  type SpanContext,
  type Tracer,
} from "@opentelemetry/api";
import { isTracingSuppressed } from "@opentelemetry/core";
import type {
  HttpBodyCaptureOptions,
  HttpBodyCaptureRoute,
} from "./types.js";

const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
const BUILTIN_JSON_PROPERTY_REDACTIONS = ["cardNumber", "cvv", "cvc", "password", "secret"];
const MAX_BODY_BYTES = 256 * 1024;
const REDACTED_VALUE = "[REDACTED]";
const BODY_SPAN_NAME = "softprobe.http.body.capture";
const SP_REPLAY_SIG_HEADER = "X-SP-Replay-Sig";
const REPLAY_SIG_LOWER = SP_REPLAY_SIG_HEADER.toLowerCase();

const W3C_TRACE_ID_RE = /^[0-9a-f]{32}$/;
const W3C_SPAN_ID_RE = /^[0-9a-f]{16}$/;
const ALL_ZEROS_RE = /^0+$/;
const MAX_TRACESTATE_ENTRIES = 32;
const TRACESTATE_SIZE_TARGET = 512;
const LARGE_ENTRY_THRESHOLD = 128;

const TRACEPARENT_V00_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
// W3C Trace Context §3.2.2.1: future versions 01..fe allow trailing fields; ff is invalid.
const TRACEPARENT_FUTURE_RE =
  /^(?!00|ff)([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(?:-.+)?$/;

function isValidW3cTraceId(value: string | undefined): value is string {
  return typeof value === "string" && W3C_TRACE_ID_RE.test(value) && !ALL_ZEROS_RE.test(value);
}

function isValidW3cSpanId(value: string | undefined): value is string {
  return typeof value === "string" && W3C_SPAN_ID_RE.test(value) && !ALL_ZEROS_RE.test(value);
}

function joinedTracestateLength(spEntry: string, foreign: readonly string[]): number {
  let len = spEntry.length;
  for (const entry of foreign) {
    // +1 for the comma separator
    len += 1 + entry.length;
  }
  return len;
}

function removeLastLongerThan(entries: string[], threshold: number): boolean {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i]!.length > threshold) {
      entries.splice(i, 1);
      return true;
    }
  }
  return false;
}

function upsertSpTraceStateHeader(
  existingTracestate: string | undefined,
  spValue: string,
): string {
  const foreign: string[] = [];
  if (existingTracestate) {
    for (const rawPart of existingTracestate.split(",")) {
      const entry = rawPart.trim();
      if (!entry || /^sp\s*=/i.test(entry)) continue;
      foreign.push(entry);
    }
  }
  const trimmedValue = spValue.trim();
  if (!trimmedValue) {
    return foreign.join(",");
  }
  const spEntry = `sp=${trimmedValue}`;
  while (foreign.length + 1 > MAX_TRACESTATE_ENTRIES) {
    foreign.pop();
  }
  while (
    joinedTracestateLength(spEntry, foreign) > TRACESTATE_SIZE_TARGET &&
    removeLastLongerThan(foreign, LARGE_ENTRY_THRESHOLD)
  ) {
    // Dropped one oversized foreign entry (>128 chars); re-measure.
  }
  while (
    joinedTracestateLength(spEntry, foreign) > TRACESTATE_SIZE_TARGET &&
    foreign.length > 0
  ) {
    foreign.pop();
  }
  return foreign.length > 0 ? `${spEntry},${foreign.join(",")}` : spEntry;
}

type NormalizedRoute = {
  origin: string;
  method: string;
  path: string;
  urlTemplate?: string;
  redactionPaths: string[][];
};

type PatternRoute = NormalizedRoute & {
  pathRegex: RegExp;
};

type BodyCaptureConfig = {
  maxBodyBytes: number;
  captureAllOnAllowedOrigins: boolean;
  routes: Map<string, NormalizedRoute>;
  patternRoutes: PatternRoute[];
};

type BodyState = {
  route: NormalizedRoute;
  requestUrl: string;
  requestMethod: string;
  requestBody: Promise<string | undefined>;
  responseBody: Promise<string | undefined>;
  responseStatus?: number;
  discoveredSessionId?: string;
};

type XhrRequestMeta = {
  rawUrl: string;
  parsedUrl: URL | null;
  method: string;
  traced: boolean;
  propagateTraceparent: boolean;
  propagateTracestate: boolean;
  sameOriginBaggage: boolean;
  callerTraceparent: string[];
  callerTracestate: string[];
  callerBaggage: string[];
  contentType: string;
  route?: NormalizedRoute;
  requestBody?: string;
  discoveredSessionId?: string;
  abortPrevious?: () => void;
};

export type HttpBodyCaptureHooks = {
  install: () => void;
  dispose: () => void;
};

function parseW3cTraceparent(raw: string | null | undefined): SpanContext | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const v00 = TRACEPARENT_V00_RE.exec(trimmed);
  let traceId: string;
  let spanId: string;
  let flagsHex: string;
  if (v00) {
    traceId = v00[1]!;
    spanId = v00[2]!;
    flagsHex = v00[3]!;
  } else {
    const future = TRACEPARENT_FUTURE_RE.exec(trimmed);
    if (!future) return undefined;
    traceId = future[2]!;
    spanId = future[3]!;
    flagsHex = future[4]!;
  }
  if (!isValidW3cTraceId(traceId) || !isValidW3cSpanId(spanId)) {
    return undefined;
  }
  const flags = Number.parseInt(flagsHex, 16);
  return {
    traceId,
    spanId,
    traceFlags: (flags & 0x01) === 0x01 ? TraceFlags.SAMPLED : TraceFlags.NONE,
    isRemote: true,
  };
}

function formatTraceparent(spanCtx: SpanContext): string | undefined {
  if (!isValidW3cTraceId(spanCtx.traceId) || !isValidW3cSpanId(spanCtx.spanId)) {
    return undefined;
  }
  const sampled = (spanCtx.traceFlags & TraceFlags.SAMPLED) === TraceFlags.SAMPLED ? "01" : "00";
  return `00-${spanCtx.traceId}-${spanCtx.spanId}-${sampled}`;
}

function buildClientSpValue(spanCtx: SpanContext): string | undefined {
  if (!isValidW3cTraceId(spanCtx.traceId) || !isValidW3cSpanId(spanCtx.spanId)) {
    return undefined;
  }
  // Browser SDK MUST ONLY emit `tid` and `sid` — NEVER `mode`, `rid`, `cs`, `sg`, `fl`, or `dp`.
  return `tid:${spanCtx.traceId};sid:${spanCtx.spanId}`;
}

function resolveHttpUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(
      rawUrl,
      typeof location === "undefined" ? undefined : location.href,
    );
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed;
  } catch {
    return null;
  }
}

function sanitizeParsedUrl(url: URL): string {
  return `${url.origin}${url.pathname}`;
}

function matchesUrlRule(parsedUrl: URL, rule: string | RegExp): boolean {
  if (typeof rule === "string") {
    const trimmed = rule.trim();
    if (!trimmed) return false;
    // Exact origin strings (e.g. "https://api.partner.com") must match origin exactly
    // so "https://api.partner.com.evil.com" cannot bypass the allowlist.
    const exactOrigin = parseExactOrigin(trimmed);
    if (exactOrigin) {
      return parsedUrl.origin === exactOrigin;
    }
    return parsedUrl.href.startsWith(trimmed);
  }
  rule.lastIndex = 0;
  return rule.test(parsedUrl.href);
}

function matchesAnyUrlRule(
  parsedUrl: URL,
  rules: ReadonlyArray<string | RegExp> | undefined,
): boolean {
  if (!rules || rules.length === 0) return false;
  for (const rule of rules) {
    if (matchesUrlRule(parsedUrl, rule)) return true;
  }
  return false;
}

function resolveParentContextForClientSpan(
  parsedCustomerTp: SpanContext | undefined,
): Context {
  if (parsedCustomerTp) {
    return trace.setSpanContext(ROOT_CONTEXT, parsedCustomerTp);
  }
  // Read-only correlation with customer browser OTel span if active (never mutates global context).
  const activeSpanCtx = trace.getActiveSpan()?.spanContext();
  if (
    activeSpanCtx &&
    isValidW3cTraceId(activeSpanCtx.traceId) &&
    isValidW3cSpanId(activeSpanCtx.spanId)
  ) {
    return trace.setSpanContext(ROOT_CONTEXT, {
      traceId: activeSpanCtx.traceId,
      spanId: activeSpanCtx.spanId,
      traceFlags: activeSpanCtx.traceFlags,
      traceState: activeSpanCtx.traceState,
      isRemote: activeSpanCtx.isRemote,
    });
  }
  return ROOT_CONTEXT;
}

export function createHttpBodyCaptureHooks(options: {
  apiOrigins?: string[];
  propagateTraceHeaderCorsUrls?: Array<string | RegExp>;
  propagateTracestateCorsUrls?: Array<string | RegExp>;
  httpBodyCapture?: boolean | HttpBodyCaptureOptions;
  collectorUrl: string;
  getTracer: () => Tracer;
  getSessionId?: () => string | null;
  onSessionId?: (sessionId: string) => void;
}): HttpBodyCaptureHooks {
  const explicitOrigins = normalizeOrigins(options.apiOrigins ?? []);
  const allowedOrigins = new Set(
    resolveEffectiveOrigins(options.apiOrigins, options.httpBodyCapture),
  );
  const traceHeaderCorsRules = options.propagateTraceHeaderCorsUrls ?? [];
  const tracestateCorsRules = options.propagateTracestateCorsUrls ?? [];
  const capture = normalizeCaptureOptions(
    options.httpBodyCapture,
    explicitOrigins,
    allowedOrigins,
  );
  const collectorUrl = new URL(options.collectorUrl);

  const shouldTraceUrl = (parsedUrl: URL): boolean => {
    if (isCollectorParsedUrl(parsedUrl, collectorUrl)) return false;
    return (
      allowedOrigins.has(parsedUrl.origin) ||
      matchesAnyUrlRule(parsedUrl, traceHeaderCorsRules)
    );
  };

  const shouldPropagateTracestate = (parsedUrl: URL): boolean => {
    if (isCollectorParsedUrl(parsedUrl, collectorUrl)) return false;
    const pageOrigin = currentPageOrigin();
    if (pageOrigin && parsedUrl.origin === pageOrigin) return true;
    return matchesAnyUrlRule(parsedUrl, tracestateCorsRules);
  };

  let installed = false;
  let disposeFetch = (): void => undefined;
  let disposeXhr = (): void => undefined;

  return {
    install: () => {
      if (installed) return;
      installed = true;
      if (typeof globalThis.fetch === "function") {
        disposeFetch = installFetchInterceptor({
          capture,
          allowedOrigins,
          collectorUrl,
          shouldTraceUrl,
          shouldPropagateTracestate,
          getTracer: options.getTracer,
          getSessionId: options.getSessionId,
          onSessionId: options.onSessionId,
        });
      }
      if (typeof XMLHttpRequest !== "undefined") {
        disposeXhr = installXhrInterceptor({
          capture,
          allowedOrigins,
          collectorUrl,
          shouldTraceUrl,
          shouldPropagateTracestate,
          getTracer: options.getTracer,
          getSessionId: options.getSessionId,
          onSessionId: options.onSessionId,
        });
      }
    },
    dispose: () => {
      disposeFetch();
      disposeXhr();
      disposeFetch = (): void => undefined;
      disposeXhr = (): void => undefined;
      installed = false;
    },
  };
}

type InterceptorDeps = {
  capture: BodyCaptureConfig | null;
  allowedOrigins: Set<string>;
  collectorUrl: URL;
  shouldTraceUrl: (parsedUrl: URL) => boolean;
  shouldPropagateTracestate: (parsedUrl: URL) => boolean;
  getTracer: () => Tracer;
  getSessionId?: () => string | null;
  onSessionId?: (sessionId: string) => void;
};

function installFetchInterceptor(deps: InterceptorDeps): () => void {
  const original = globalThis.fetch as typeof fetch & { __original?: typeof fetch };
  const underlying = original.__original ?? original;
  let active = true;

  const observer = function (
    this: typeof globalThis,
    ...args: Parameters<typeof fetch>
  ): ReturnType<typeof fetch> {
    if (!active || isTracingSuppressed(context.active())) {
      return Reflect.apply(original, this, args);
    }

    let effectiveArgs: Parameters<typeof fetch> = args;
    let httpSpan: Span | undefined;
    let bodyState: BodyState | undefined;

    try {
      const [resource, init] = args;
      const rawUrl =
        typeof Request !== "undefined" && resource instanceof Request
          ? resource.url
          : resource instanceof URL
            ? resource.href
            : String(resource);
      const parsedUrl = resolveHttpUrl(rawUrl);
      if (!parsedUrl || !deps.shouldTraceUrl(parsedUrl)) {
        return Reflect.apply(original, this, args);
      }

      const method = (
        init?.method ??
        (typeof Request !== "undefined" && resource instanceof Request
          ? resource.method
          : "GET")
      )
        .trim()
        .toUpperCase() || "GET";

      const isRequestResource =
        typeof Request !== "undefined" && resource instanceof Request;
      // Match standard Fetch semantics: `init.headers` replaces `resource.headers` when provided.
      const baseHeaders = new Headers(
        init?.headers !== undefined
          ? init.headers
          : isRequestResource
            ? resource.headers
            : undefined,
      );

      const existingTp = baseHeaders.get("traceparent");
      const parsedCustomerTp = parseW3cTraceparent(existingTp);

      const route = deps.capture
        ? findRoute(deps.capture, deps.allowedOrigins, parsedUrl, method)
        : undefined;
      const sanitizedUrl = sanitizeParsedUrl(parsedUrl);

      const parentCtx = resolveParentContextForClientSpan(parsedCustomerTp);
      httpSpan = deps.getTracer().startSpan(
        method,
        {
          kind: SpanKind.CLIENT,
          attributes: {
            "http.request.method": method,
            "url.full": sanitizedUrl,
            ...(route?.urlTemplate ? { "url.template": route.urlTemplate } : {}),
          },
        },
        parentCtx,
      );

      const spanCtx = httpSpan.spanContext();

      // 1. Non-overwrite traceparent (`web-03`): preserve valid existing traceparent verbatim.
      if (!parsedCustomerTp) {
        const mintedTp = formatTraceparent(spanCtx);
        if (mintedTp) {
          baseHeaders.set("traceparent", mintedTp);
        }
      }

      // 2. URL-aware CORS-gated tracestate (`web-01`, `web-02`, `web-04`):
      //    - Same-origin or explicit `propagateTracestateCorsUrls`: inject clean `sp=tid:...;sid:...`
      //      preserving foreign vendors and stripping any untrusted replay keys.
      //    - Cross-origin default: NEVER add `tracestate`; if untrusted `sp=` was pre-set, strip it.
      const existingTs = baseHeaders.get("tracestate");
      if (deps.shouldPropagateTracestate(parsedUrl)) {
        const spValue = buildClientSpValue(spanCtx);
        if (spValue) {
          baseHeaders.set(
            "tracestate",
            upsertSpTraceStateHeader(existingTs ?? undefined, spValue),
          );
        }
      } else if (existingTs && /(?:^|,)\s*sp\s*=/i.test(existingTs)) {
        const cleaned = upsertSpTraceStateHeader(existingTs, "");
        if (cleaned) baseHeaders.set("tracestate", cleaned);
        else baseHeaders.delete("tracestate");
      }

      // 3. Strict client security (`web-04`): NEVER forward `X-SP-Replay-Sig` from browser.
      baseHeaders.delete(SP_REPLAY_SIG_HEADER);

      // 4. Same-origin `baggage(sp.session.id)` merging (`web-01`, `web-02`).
      const sessionId = deps.getSessionId?.();
      if (
        sessionId &&
        isValidSessionId(sessionId) &&
        isSameOriginBaggageTarget(parsedUrl, deps.allowedOrigins, deps.collectorUrl)
      ) {
        baseHeaders.set(
          "baggage",
          mergeSessionBaggageHeader(baseHeaders.get("baggage"), sessionId),
        );
      }

      // 5. Optional JSON body capture (clone BEFORE deriving Request or invoking fetch!).
      if (route && deps.capture) {
        const pathSessionId = deps.onSessionId
          ? extractSessionIdFromPath(route.path)
          : undefined;
        if (pathSessionId) {
          deps.onSessionId?.(pathSessionId);
          applySessionIdToSpan(httpSpan, pathSessionId);
        }
        const captureTarget = init?.body !== undefined ? init : isRequestResource ? resource : (init ?? {});
        const state: BodyState = {
          route,
          requestUrl: `${route.origin}${route.path}`,
          requestMethod: method,
          requestBody: Promise.resolve(undefined),
          responseBody: Promise.resolve(undefined),
          discoveredSessionId: pathSessionId,
        };
        const activeSpan = httpSpan;
        state.requestBody = captureRequestBody(
          captureTarget,
          baseHeaders,
          route,
          deps.capture.maxBodyBytes,
          (discovered) => {
            if (!deps.onSessionId) return;
            state.discoveredSessionId = discovered;
            deps.onSessionId(discovered);
            applySessionIdToSpan(activeSpan, discovered);
          },
        );
        bodyState = state;
      }

      // 6. Build non-mutating outgoing fetch arguments (avoids `new Request(..., { duplex })`
      //    which throws TypeError in Safari < 16.4 and avoids mutating caller Request headers).
      if (isRequestResource && init === undefined && resource.bodyUsed) {
        effectiveArgs = [resource];
      } else {
        effectiveArgs = [resource, { ...(init ?? {}), headers: baseHeaders }];
      }
    } catch {
      // Never block or break host network calls if observation setup fails.
      httpSpan?.end();
      httpSpan = undefined;
      bodyState = undefined;
      effectiveArgs = args;
    }

    if (!httpSpan) {
      return Reflect.apply(original, this, effectiveArgs);
    }

    const activeSpan = httpSpan;
    const activeBodyState = bodyState;
    const activeCapture = deps.capture;

    let responsePromise: ReturnType<typeof fetch>;
    try {
      responsePromise = Reflect.apply(original, this, effectiveArgs);
    } catch (error) {
      if (error instanceof Error) {
        activeSpan.recordException(error);
        activeSpan.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
      } else {
        activeSpan.setStatus({ code: SpanStatusCode.ERROR, message: String(error) });
      }
      activeSpan.end();
      throw error;
    }

    return responsePromise.then(
      (value) => {
        if (isResponse(value)) {
          activeSpan.setAttribute("http.response.status_code", value.status);
          if (value.status >= 500) {
            activeSpan.setStatus({
              code: SpanStatusCode.ERROR,
              message: `HTTP ${value.status}`,
            });
          }
          if (activeBodyState && activeCapture) {
            activeBodyState.responseStatus = value.status;
            const resContentType = value.headers.get("content-type");
            // Check JSON content-type BEFORE cloning so SSE / large binary streams are never forked.
            if (isJsonContentType(resContentType)) {
              try {
                activeBodyState.responseBody = readBoundedJsonStream(
                  value.clone().body,
                  resContentType,
                  activeBodyState.route,
                  activeCapture.maxBodyBytes,
                  (discovered) => {
                    if (!deps.onSessionId) return;
                    activeBodyState.discoveredSessionId = discovered;
                    deps.onSessionId(discovered);
                  },
                );
              } catch {
                activeBodyState.responseBody = Promise.resolve(undefined);
              }
            }
            // Start child body span BEFORE ending httpSpan so waitForIdle() never races.
            void finishBodySpan(
              activeSpan,
              activeBodyState,
              activeBodyState.requestBody,
              activeBodyState.responseBody,
              activeBodyState.responseStatus,
              deps.getTracer,
              deps.onSessionId,
            );
          }
        }
        activeSpan.end();
        return value;
      },
      (error) => {
        if (error instanceof Error) {
          activeSpan.recordException(error);
          activeSpan.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
        } else {
          activeSpan.setStatus({ code: SpanStatusCode.ERROR, message: String(error) });
        }
        activeSpan.end();
        throw error;
      },
    );
  };

  // Preserve `__original` bypass so BrowserOtlpProtoSpanExporter skips fetch instrumentation.
  Object.defineProperty(observer, "__original", { value: underlying });
  globalThis.fetch = observer as typeof fetch;

  return () => {
    active = false;
    if (globalThis.fetch === observer) {
      globalThis.fetch = original;
    }
  };
}

function installXhrInterceptor(deps: InterceptorDeps): () => void {
  const prototype = XMLHttpRequest.prototype;
  const originalOpen = prototype.open;
  const originalSend = prototype.send;
  const originalSetRequestHeader = prototype.setRequestHeader;
  const metas = new WeakMap<XMLHttpRequest, XhrRequestMeta>();
  let active = true;

  const wrappedOpen = function (
    this: XMLHttpRequest,
    ...args: Parameters<typeof originalOpen>
  ): void {
    if (active) {
      const prev = metas.get(this);
      prev?.abortPrevious?.();
      const [method, url] = args;
      const normalizedMethod = String(method || "GET").trim().toUpperCase() || "GET";
      const rawUrl = url instanceof URL ? url.href : String(url);
      const parsedUrl = resolveHttpUrl(rawUrl);
      const traced = Boolean(parsedUrl && deps.shouldTraceUrl(parsedUrl));
      const route =
        traced && parsedUrl && deps.capture
          ? findRoute(deps.capture, deps.allowedOrigins, parsedUrl, normalizedMethod)
          : undefined;
      const discoveredSessionId =
        route && deps.onSessionId ? extractSessionIdFromPath(route.path) : undefined;
      if (discoveredSessionId) {
        deps.onSessionId?.(discoveredSessionId);
      }
      metas.set(this, {
        rawUrl,
        parsedUrl,
        method: normalizedMethod,
        traced,
        propagateTraceparent: traced,
        propagateTracestate: Boolean(
          traced && parsedUrl && deps.shouldPropagateTracestate(parsedUrl),
        ),
        sameOriginBaggage: Boolean(
          traced &&
            parsedUrl &&
            isSameOriginBaggageTarget(parsedUrl, deps.allowedOrigins, deps.collectorUrl),
        ),
        callerTraceparent: [],
        callerTracestate: [],
        callerBaggage: [],
        contentType: "",
        route,
        discoveredSessionId,
      });
    }
    // Forward original `args` verbatim so 2-arg `xhr.open(method, url)` stays asynchronous
    // per WebIDL (explicitly passing `undefined` as 3rd arg turns `async` into `false`!).
    Reflect.apply(originalOpen, this, args);
  } as typeof prototype.open;

  const wrappedSetRequestHeader = function (
    this: XMLHttpRequest,
    name: string,
    value: string,
  ): void {
    const meta = active ? metas.get(this) : undefined;
    if (meta?.traced) {
      const lower = name.trim().toLowerCase();
      if (lower === "traceparent") {
        meta.callerTraceparent.push(value);
        return;
      }
      if (lower === "tracestate") {
        meta.callerTracestate.push(value);
        return;
      }
      if (lower === "baggage" && meta.sameOriginBaggage) {
        meta.callerBaggage.push(value);
        return;
      }
      if (lower === REPLAY_SIG_LOWER) {
        // Browser SDK MUST NEVER forward X-SP-Replay-Sig.
        return;
      }
      if (lower === "content-type") {
        meta.contentType = value;
      }
    }
    Reflect.apply(originalSetRequestHeader, this, [name, value]);
  };

  const wrappedSend = function (
    this: XMLHttpRequest,
    body?: Document | XMLHttpRequestBodyInit | null,
  ): void {
    const meta = active ? metas.get(this) : undefined;
    if (!meta || !meta.traced || !meta.parsedUrl || isTracingSuppressed(context.active())) {
      if (meta) {
        for (const tp of meta.callerTraceparent) {
          Reflect.apply(originalSetRequestHeader, this, ["traceparent", tp]);
        }
        for (const ts of meta.callerTracestate) {
          Reflect.apply(originalSetRequestHeader, this, ["tracestate", ts]);
        }
        for (const bg of meta.callerBaggage) {
          Reflect.apply(originalSetRequestHeader, this, ["baggage", bg]);
        }
      }
      Reflect.apply(originalSend, this, [body]);
      return;
    }

    let httpSpan: Span | undefined;
    try {
      const parsedUrl = meta.parsedUrl;
      const firstValidTp = meta.callerTraceparent.find((v) =>
        Boolean(parseW3cTraceparent(v)),
      );
      const parsedCustomerTp = parseW3cTraceparent(firstValidTp);
      const parentCtx = resolveParentContextForClientSpan(parsedCustomerTp);
      const sanitizedUrl = sanitizeParsedUrl(parsedUrl);

      httpSpan = deps.getTracer().startSpan(
        meta.method,
        {
          kind: SpanKind.CLIENT,
          attributes: {
            "http.request.method": meta.method,
            "url.full": sanitizedUrl,
            ...(meta.route?.urlTemplate
              ? { "url.template": meta.route.urlTemplate }
              : {}),
          },
        },
        parentCtx,
      );
      if (meta.discoveredSessionId) {
        applySessionIdToSpan(httpSpan, meta.discoveredSessionId);
      }

      const spanCtx = httpSpan.spanContext();

      // 1. Single traceparent header (never overwrite valid customer traceparent).
      if (firstValidTp) {
        Reflect.apply(originalSetRequestHeader, this, ["traceparent", firstValidTp]);
      } else if (meta.propagateTraceparent) {
        const mintedTp = formatTraceparent(spanCtx);
        if (mintedTp) {
          Reflect.apply(originalSetRequestHeader, this, ["traceparent", mintedTp]);
        }
      }

      // 2. Single CORS-gated tracestate header (`web-01`, `web-02`, `web-04`).
      const joinedCallerTs =
        meta.callerTracestate.length > 0 ? meta.callerTracestate.join(",") : undefined;
      if (meta.propagateTracestate) {
        const spValue = buildClientSpValue(spanCtx);
        if (spValue) {
          Reflect.apply(originalSetRequestHeader, this, [
            "tracestate",
            upsertSpTraceStateHeader(joinedCallerTs, spValue),
          ]);
        }
      } else if (joinedCallerTs) {
        const cleaned = /(?:^|,)\s*sp\s*=/i.test(joinedCallerTs)
          ? upsertSpTraceStateHeader(joinedCallerTs, "")
          : joinedCallerTs;
        if (cleaned) {
          Reflect.apply(originalSetRequestHeader, this, ["tracestate", cleaned]);
        }
      }

      // 3. Single merged same-origin baggage header (`web-01`, `web-02`).
      if (meta.sameOriginBaggage) {
        const sessionId = deps.getSessionId?.();
        const existing =
          meta.callerBaggage.length > 0 ? meta.callerBaggage.join(", ") : null;
        if (sessionId && isValidSessionId(sessionId)) {
          Reflect.apply(originalSetRequestHeader, this, [
            "baggage",
            mergeSessionBaggageHeader(existing, sessionId),
          ]);
        } else if (existing !== null) {
          Reflect.apply(originalSetRequestHeader, this, ["baggage", existing]);
        }
      }

      // 4. Optional JSON request body capture.
      if (meta.route && deps.capture && isJsonContentType(meta.contentType) && typeof body === "string") {
        const activeSpan = httpSpan;
        meta.requestBody = sanitizedJsonBody(
          body,
          meta.route,
          deps.capture.maxBodyBytes,
          (discovered) => {
            if (!deps.onSessionId) return;
            meta.discoveredSessionId = discovered;
            deps.onSessionId(discovered);
            applySessionIdToSpan(activeSpan, discovered);
          },
        );
      }

      // 5. Attach completion listeners to close span & emit redacted JSON body child span.
      const activeSpan = httpSpan;
      const activeCapture = deps.capture;
      const xhrInstance = this;
      let finished = false;
      const finish = (isError: boolean): void => {
        if (finished) return;
        finished = true;
        meta.abortPrevious = undefined;
        xhrInstance.removeEventListener("load", onLoad);
        xhrInstance.removeEventListener("error", onError);
        xhrInstance.removeEventListener("abort", onError);
        xhrInstance.removeEventListener("timeout", onError);

        const status =
          typeof xhrInstance.status === "number" && xhrInstance.status > 0
            ? xhrInstance.status
            : undefined;
        if (status !== undefined) {
          activeSpan.setAttribute("http.response.status_code", status);
        }
        if (isError || (status !== undefined && status >= 500)) {
          activeSpan.setStatus({
            code: SpanStatusCode.ERROR,
            message: status !== undefined ? `HTTP ${status}` : "XHR error",
          });
        }

        if (meta.route && activeCapture) {
          let responseText: string | undefined;
          try {
            if (isJsonContentType(xhrInstance.getResponseHeader("content-type"))) {
              if (xhrInstance.responseType === "json") {
                responseText = JSON.stringify(xhrInstance.response);
              } else if (
                xhrInstance.responseType === "" ||
                xhrInstance.responseType === "text"
              ) {
                responseText = xhrInstance.responseText;
              }
            }
          } catch {
            responseText = undefined;
          }
          const responseBody = Promise.resolve(
            responseText === undefined
              ? undefined
              : sanitizedJsonBody(
                  responseText,
                  meta.route,
                  activeCapture.maxBodyBytes,
                  (discovered) => {
                    if (!deps.onSessionId) return;
                    meta.discoveredSessionId = discovered;
                    deps.onSessionId(discovered);
                    applySessionIdToSpan(activeSpan, discovered);
                  },
                ),
          );
          void finishBodySpan(
            activeSpan,
            {
              route: meta.route,
              requestUrl: `${meta.route.origin}${meta.route.path}`,
              requestMethod: meta.method,
              requestBody: Promise.resolve(meta.requestBody),
              responseBody,
              responseStatus: status,
              discoveredSessionId: meta.discoveredSessionId,
            },
            Promise.resolve(meta.requestBody),
            responseBody,
            status,
            deps.getTracer,
            deps.onSessionId,
          );
        }

        activeSpan.end();
      };
      const onLoad = (): void => finish(false);
      const onError = (): void => finish(true);
      meta.abortPrevious = () => finish(true);
      xhrInstance.addEventListener("load", onLoad);
      xhrInstance.addEventListener("error", onError);
      xhrInstance.addEventListener("abort", onError);
      xhrInstance.addEventListener("timeout", onError);
    } catch {
      httpSpan?.end();
      httpSpan = undefined;
    }

    try {
      Reflect.apply(originalSend, this, [body]);
    } catch (error) {
      if (httpSpan) {
        if (error instanceof Error) {
          httpSpan.recordException(error);
          httpSpan.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
        } else {
          httpSpan.setStatus({ code: SpanStatusCode.ERROR, message: String(error) });
        }
        httpSpan.end();
      }
      throw error;
    }
  };

  prototype.open = wrappedOpen;
  prototype.setRequestHeader = wrappedSetRequestHeader;
  prototype.send = wrappedSend;

  return () => {
    active = false;
    if (prototype.open === wrappedOpen) prototype.open = originalOpen;
    if (prototype.setRequestHeader === wrappedSetRequestHeader) {
      prototype.setRequestHeader = originalSetRequestHeader;
    }
    if (prototype.send === wrappedSend) prototype.send = originalSend;
  };
}

async function finishBodySpan(
  parentSpan: Span,
  state: BodyState,
  requestBody: Promise<string | undefined>,
  responseBody: Promise<string | undefined>,
  statusCode: number | undefined,
  getTracer: () => Tracer,
  onSessionId?: (sessionId: string) => void,
): Promise<void> {
  let child: Span | undefined;
  try {
    const parentContext = trace.setSpan(ROOT_CONTEXT, parentSpan);
    child = getTracer().startSpan(
      BODY_SPAN_NAME,
      {
        kind: SpanKind.INTERNAL,
        attributes: {
          "sp.observation.type": "http_body",
          "http.request.method": state.requestMethod,
          "url.full": state.requestUrl,
          ...(state.route.urlTemplate ? { "url.template": state.route.urlTemplate } : {}),
          ...(statusCode === undefined ? {} : { "http.response.status_code": statusCode }),
        },
      },
      parentContext,
    );
    const [request, response] = await Promise.all([requestBody, responseBody]);
    if (state.discoveredSessionId) {
      onSessionId?.(state.discoveredSessionId);
      applySessionIdToSpan(parentSpan, state.discoveredSessionId);
      applySessionIdToSpan(child, state.discoveredSessionId);
    }
    if (request !== undefined) child.setAttribute("http.request.body.content", request);
    if (response !== undefined) child.setAttribute("http.response.body.content", response);
    child.setAttribute(
      "sp.body.capture.status",
      request === undefined && response === undefined ? "omitted" : "captured",
    );
  } catch {
    // Body capture must never change the application request or response.
  } finally {
    child?.end();
  }
}

function normalizeCaptureOptions(
  options: boolean | HttpBodyCaptureOptions | undefined,
  explicitOrigins: Set<string>,
  allowedOrigins: Set<string>,
): BodyCaptureConfig | null {
  if (!options) return null;
  const resolved: HttpBodyCaptureOptions = options === true ? {} : options;
  const maxBodyBytes = resolved.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes <= 0 || maxBodyBytes > MAX_BODY_BYTES) {
    return null;
  }

  if (resolved.routes === undefined) {
    return allowedOrigins.size > 0
      ? { maxBodyBytes, captureAllOnAllowedOrigins: true, routes: new Map(), patternRoutes: [] }
      : null;
  }
  if (!Array.isArray(resolved.routes)) return null;

  const routes = new Map<string, NormalizedRoute>();
  const patternRoutes: PatternRoute[] = [];
  for (const candidate of resolved.routes as HttpBodyCaptureRoute[]) {
    if (!candidate || typeof candidate !== "object") continue;
    const method = typeof candidate.method === "string" ? candidate.method.trim().toUpperCase() : "";
    if (!/^[A-Z]+$/.test(method)) continue;

    const target = parseRouteTarget(candidate, explicitOrigins, allowedOrigins);
    if (!target) continue;

    const redactionPaths = candidate.redactJsonPaths ?? [];
    if (!Array.isArray(redactionPaths)) continue;
    const parsedPaths = redactionPaths.map(parseRedactionPath);
    if (parsedPaths.some((parts) => parts === null)) continue;
    const normalized: NormalizedRoute = {
      origin: target.origin,
      method,
      path: target.path,
      redactionPaths: parsedPaths as string[][],
    };
    if (target.path.includes("*")) {
      patternRoutes.push({
        ...normalized,
        urlTemplate: target.path,
        pathRegex: new RegExp(`^${routePathRegexSource(target.path)}$`),
      });
    } else {
      routes.set(routeKey(target.origin, method, target.path), normalized);
    }
  }

  return routes.size || patternRoutes.length
    ? { maxBodyBytes, captureAllOnAllowedOrigins: false, routes, patternRoutes }
    : null;
}

function parseRouteTarget(
  candidate: HttpBodyCaptureRoute,
  explicitOrigins: Set<string>,
  allowedOrigins: Set<string>,
): { origin: string; path: string } | null {
  const rawPath = typeof candidate.path === "string" ? candidate.path.trim() : "";
  if (!rawPath || rawPath.includes("?") || rawPath.includes("#")) return null;

  if (rawPath.startsWith("/")) {
    const origin = routeOrigin(candidate.origin, explicitOrigins, allowedOrigins);
    return origin ? { origin, path: rawPath } : null;
  }

  try {
    const parsed = new URL(rawPath);
    if (
      (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
      parsed.username ||
      parsed.password ||
      !parsed.pathname.startsWith("/") ||
      parsed.search ||
      parsed.hash
    ) {
      return null;
    }
    if (candidate.origin !== undefined) {
      const explicitRouteOrigin = parseExactOrigin(candidate.origin);
      if (!explicitRouteOrigin || explicitRouteOrigin !== parsed.origin) return null;
    }
    if (!allowedOrigins.has(parsed.origin)) return null;
    return { origin: parsed.origin, path: parsed.pathname };
  } catch {
    return null;
  }
}

function routeOrigin(
  value: string | undefined,
  explicitOrigins: Set<string>,
  allowedOrigins: Set<string>,
): string | null {
  if (value === undefined) {
    if (explicitOrigins.size === 1) {
      const only = explicitOrigins.values().next().value;
      return typeof only === "string" ? only : null;
    }
    if (explicitOrigins.size > 1) return null;
    const pageOrigin = currentPageOrigin();
    return pageOrigin && allowedOrigins.has(pageOrigin) ? pageOrigin : null;
  }
  const parsedOrigin = parseExactOrigin(value);
  if (!parsedOrigin) return null;
  return allowedOrigins.has(parsedOrigin) ? parsedOrigin : null;
}

export function parseExactOrigin(candidate: string | undefined): string | null {
  if (!candidate || typeof candidate !== "string") return null;
  try {
    const url = new URL(candidate);
    if (
      (url.protocol === "https:" || url.protocol === "http:") &&
      !url.username &&
      !url.password &&
      url.pathname === "/" &&
      !url.search &&
      !url.hash
    ) {
      return url.origin;
    }
    return null;
  } catch {
    return null;
  }
}

function parseRouteUrlOrigin(rawPath: string | undefined): string | null {
  if (!rawPath || typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.startsWith("/") || trimmed.includes("?") || trimmed.includes("#")) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      !parsed.username &&
      !parsed.password &&
      parsed.pathname.startsWith("/") &&
      !parsed.search &&
      !parsed.hash
    ) {
      return parsed.origin;
    }
    return null;
  } catch {
    return null;
  }
}

export function currentPageOrigin(): string | null {
  if (typeof location === "undefined") return null;
  const fromOrigin = parseExactOrigin(location.origin);
  if (fromOrigin) return fromOrigin;
  try {
    return location.href ? parseExactOrigin(new URL(location.href).origin) : null;
  } catch {
    return null;
  }
}

export function resolveEffectiveOrigins(
  apiOrigins: string[] | undefined,
  httpBodyCapture?: boolean | HttpBodyCaptureOptions,
): string[] {
  const explicitOrigins = normalizeOrigins(apiOrigins ?? []);
  if (explicitOrigins.size > 0) return [...explicitOrigins];

  const derived = new Set<string>();
  const pageOrigin = currentPageOrigin();
  if (pageOrigin) derived.add(pageOrigin);
  const routes = typeof httpBodyCapture === "object" && httpBodyCapture !== null
    ? (httpBodyCapture.routes ?? [])
    : [];
  for (const route of routes) {
    if (!route || typeof route !== "object") continue;
    const explicitRouteOrigin = parseExactOrigin(route.origin);
    if (explicitRouteOrigin) derived.add(explicitRouteOrigin);
    const fullUrlRouteOrigin = parseRouteUrlOrigin(route.path);
    if (fullUrlRouteOrigin) derived.add(fullUrlRouteOrigin);
  }
  return [...derived];
}

function escapeForRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function routePathRegexSource(path: string): string {
  let out = "";
  for (let i = 0; i < path.length; i += 1) {
    const ch = path[i]!;
    if (ch === "*") {
      if (path[i + 1] === "*") {
        out += "[^?#]*";
        i += 1;
      } else {
        out += "[^/?#]+";
      }
    } else {
      out += escapeForRegex(ch);
    }
  }
  return out;
}

function normalizeOrigins(origins: string[]): Set<string> {
  const result = new Set<string>();
  for (const candidate of origins) {
    const origin = parseExactOrigin(candidate);
    if (origin) result.add(origin);
  }
  return result;
}

function findRoute(
  capture: BodyCaptureConfig,
  allowedOrigins: Set<string>,
  url: URL,
  method: string,
): NormalizedRoute | undefined {
  if (!allowedOrigins.has(url.origin)) return undefined;
  const normalizedMethod = method.toUpperCase();
  const matched = capture.routes.get(routeKey(url.origin, normalizedMethod, url.pathname));
  if (matched) return matched;
  for (const patternRoute of capture.patternRoutes) {
    if (
      patternRoute.origin === url.origin &&
      patternRoute.method === normalizedMethod &&
      patternRoute.pathRegex.test(url.pathname)
    ) {
      return {
        origin: patternRoute.origin,
        method: patternRoute.method,
        path: url.pathname,
        urlTemplate: patternRoute.urlTemplate,
        redactionPaths: patternRoute.redactionPaths,
      };
    }
  }
  if (capture.captureAllOnAllowedOrigins && /^[A-Z]+$/.test(normalizedMethod)) {
    return {
      origin: url.origin,
      method: normalizedMethod,
      path: url.pathname,
      redactionPaths: [],
    };
  }
  return undefined;
}

function routeKey(origin: string, method: string, path: string): string {
  return `${origin}\n${method}\n${path}`;
}

function isCollectorParsedUrl(url: URL, collectorUrl: URL): boolean {
  const aPath = url.pathname.replace(/\/+$/, "") || "/";
  const bPath = collectorUrl.pathname.replace(/\/+$/, "") || "/";
  return url.origin === collectorUrl.origin && aPath === bPath;
}

function isSameOriginBaggageTarget(
  url: URL,
  allowedOrigins: Set<string>,
  collectorUrl: URL,
): boolean {
  if (isCollectorParsedUrl(url, collectorUrl)) return false;
  const pageOrigin = currentPageOrigin();
  if (!pageOrigin || !allowedOrigins.has(pageOrigin)) return false;
  return url.origin === pageOrigin;
}

function mergeSessionBaggageHeader(existing: string | null, sessionId: string): string {
  const member = `sp.session.id=${encodeURIComponent(sessionId)}`;
  if (!existing || !existing.trim()) return member;
  const kept = existing
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !/^sp\.session\.id\s*=/.test(part));
  kept.push(member);
  return kept.join(", ");
}

function captureRequestBody(
  request: Request | RequestInit,
  headers: Headers,
  route: NormalizedRoute,
  maxBodyBytes: number,
  onDiscoveredSessionId?: (sessionId: string) => void,
): Promise<string | undefined> {
  if (!isJsonContentType(headers.get("content-type"))) return Promise.resolve(undefined);
  if (typeof Request !== "undefined" && request instanceof Request) {
    if (!request.body) return Promise.resolve(undefined);
    try {
      return readBoundedJsonStream(
        request.clone().body,
        headers.get("content-type"),
        route,
        maxBodyBytes,
        onDiscoveredSessionId,
      );
    } catch {
      return Promise.resolve(undefined);
    }
  }
  const body = request.body;
  if (typeof body === "string") {
    return Promise.resolve(sanitizedJsonBody(body, route, maxBodyBytes, onDiscoveredSessionId));
  }
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    if (body.size > maxBodyBytes) return Promise.resolve(undefined);
    return body
      .text()
      .then((text) => sanitizedJsonBody(text, route, maxBodyBytes, onDiscoveredSessionId))
      .catch(() => undefined);
  }
  if (body instanceof ArrayBuffer) {
    if (body.byteLength > maxBodyBytes) return Promise.resolve(undefined);
    return Promise.resolve(
      sanitizedJsonBody(new TextDecoder().decode(body), route, maxBodyBytes, onDiscoveredSessionId),
    );
  }
  if (ArrayBuffer.isView(body)) {
    if (body.byteLength > maxBodyBytes) return Promise.resolve(undefined);
    return Promise.resolve(
      sanitizedJsonBody(
        new TextDecoder().decode(new Uint8Array(body.buffer, body.byteOffset, body.byteLength)),
        route,
        maxBodyBytes,
        onDiscoveredSessionId,
      ),
    );
  }
  return Promise.resolve(undefined);
}

function isJsonContentType(contentType: string | null): boolean {
  return contentType !== null && /^application\/(?:[a-z0-9._-]+\+)?json(?:\s*;|$)/i.test(contentType.trim());
}

function sanitizedJsonBody(
  text: string,
  route: NormalizedRoute,
  maxBodyBytes: number,
  onDiscoveredSessionId?: (sessionId: string) => void,
): string | undefined {
  if (new TextEncoder().encode(text).byteLength > maxBodyBytes) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (onDiscoveredSessionId) {
    const discovered = extractSessionIdFromJson(value, route.path);
    if (discovered) onDiscoveredSessionId(discovered);
  }
  redactBuiltinProperties(value);
  for (const path of route.redactionPaths) redactJsonPath(value, path);
  const sanitized = JSON.stringify(value);
  return new TextEncoder().encode(sanitized).byteLength <= maxBodyBytes ? sanitized : undefined;
}

async function readBoundedJsonStream(
  stream: ReadableStream<Uint8Array> | null,
  contentType: string | null,
  route: NormalizedRoute,
  maxBodyBytes: number,
  onDiscoveredSessionId?: (sessionId: string) => void,
): Promise<string | undefined> {
  if (!stream || !isJsonContentType(contentType)) return undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = stream.getReader();
  } catch {
    return undefined;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maxBodyBytes) {
        void reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(part.value);
    }
  } catch {
    return undefined;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* A canceled stream may retain its lock. */
    }
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return sanitizedJsonBody(
    new TextDecoder().decode(bytes),
    route,
    maxBodyBytes,
    onDiscoveredSessionId,
  );
}

function isValidSessionId(candidate: string): boolean {
  return /^[!-~]{1,128}$/.test(candidate);
}

function extractSessionIdFromPath(path: string): string | undefined {
  const match = path.match(/(?:^|\/)sessions\/([!-~]{1,128}?)(?:\/|$)/);
  const candidate = match?.[1];
  return candidate && candidate !== "*" && isValidSessionId(candidate) ? candidate : undefined;
}

function extractSessionIdFromJson(value: unknown, routePath: string): string | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  for (const key of ["sessionId", "session_id"]) {
    const candidate = record[key];
    if (typeof candidate === "string" && isValidSessionId(candidate.trim())) {
      return candidate.trim();
    }
  }
  if (/(?:^|\/)sessions?\/?$/i.test(routePath)) {
    const idCandidate = record.id;
    if (typeof idCandidate === "string" && isValidSessionId(idCandidate.trim())) {
      return idCandidate.trim();
    }
  }
  return undefined;
}

function applySessionIdToSpan(span: Span, sessionId: string): void {
  try {
    const candidate = span as unknown as {
      ended?: boolean;
      attributes?: Record<string, unknown>;
    };
    if (!candidate.ended) {
      span.setAttribute("session.id", sessionId);
      span.setAttribute("sp.session.id", sessionId);
    } else if (candidate.attributes && typeof candidate.attributes === "object") {
      candidate.attributes["session.id"] = sessionId;
      candidate.attributes["sp.session.id"] = sessionId;
    }
  } catch {}
}

function parseRedactionPath(path: string): string[] | null {
  if (typeof path !== "string" || !path.startsWith("$.")) return null;
  const parts = path.slice(2).split(".");
  if (
    parts.length === 0 ||
    parts.some(
      (part) =>
        !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(part) ||
        part === "__proto__" ||
        part === "prototype" ||
        part === "constructor",
    )
  ) {
    return null;
  }
  return parts;
}

function redactBuiltinProperties(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) redactBuiltinProperties(item);
    return;
  }
  if (value === null || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (BUILTIN_JSON_PROPERTY_REDACTIONS.includes(key)) {
      record[key] = REDACTED_VALUE;
      continue;
    }
    redactBuiltinProperties(record[key]);
  }
}

function redactJsonPath(value: unknown, path: string[], index = 0): void {
  if (value === null || typeof value !== "object") return;
  const key = path[index]!;
  if (!Object.hasOwn(value, key)) return;
  if (index === path.length - 1) {
    (value as Record<string, unknown>)[key] = REDACTED_VALUE;
    return;
  }
  redactJsonPath((value as Record<string, unknown>)[key], path, index + 1);
}

function isResponse(value: unknown): value is Response {
  return typeof Response !== "undefined" && value instanceof Response;
}
