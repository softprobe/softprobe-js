import { AsyncLocalStorage } from "node:async_hooks";
import {
  context,
  createContextKey,
  propagation,
  ProxyTracerProvider,
  ROOT_CONTEXT,
  trace,
  TraceFlags,
  type BaggageEntry,
  type Context,
  type Span,
  type SpanContext,
  type TextMapGetter,
  type TextMapPropagator,
  type TextMapSetter,
} from "@opentelemetry/api";
import {
  CompositePropagator,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from "@opentelemetry/core";
import type { ReadableSpan, SpanProcessor } from "@opentelemetry/sdk-trace-base";
import {
  decodeSpTraceState,
  encodeSpTraceState,
  extractSpVendorEntry,
  isSpTraceStateEmpty,
  isValidW3cSpanId,
  isValidW3cTraceId,
  mergeSpTraceState,
  SP_REPLAY_SIG_HEADER,
  upsertSpTraceStateHeader,
  type SpTraceState,
} from "./sp-tracestate.js";
import type { JsonValue } from "./types.js";

export const BAGGAGE_SESSION_KEY = "sp.session.id";

const EXPLICIT_SESSION_ATTR_KEYS = [
  "sp.session.id",
  "session.id",
  "gen_ai.conversation.id",
] as const;

const SESSION_ID_ASCII_RE = /^[!-~]{1,128}$/;
const TRACEPARENT_V00_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
// W3C Trace Context §3.2.2.1: future versions 01..fe allow trailing fields after flags; version ff is invalid.
const TRACEPARENT_FUTURE_RE =
  /^(?!00|ff)([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(?:-.+)?$/;

const SOFTPROBE_PROPAGATOR_MARKER = Symbol.for("softprobe.propagator.wrapped");
const OTEL_GLOBAL_API_KEY = Symbol.for("opentelemetry.js.api.1");

// Context keys attached by `wrapPropagator.extract` so customer-owned OTel Contexts
// carry Softprobe replay state & `X-SP-Replay-Sig` end-to-end even without
// calling `withExtractedHeaders` or sharing the same W3C traceId (e.g. B3 / Datadog).
const spStateContextKey = createContextKey("softprobe.propagation.spState");
const spTracestateContextKey = createContextKey(
  "softprobe.propagation.tracestate",
);
const spReplaySigContextKey = createContextKey(
  "softprobe.propagation.replaySig",
);
const spDetachedContextKey = createContextKey(
  "softprobe.propagation.detached",
);

const NOOP_TRACER_PROVIDER_REF = new ProxyTracerProvider().getDelegate();

// Versioned global singleton keys shared across dual-package / multi-bundle
// module instances. Breaking changes to `SoftprobeAlsState` MUST bump `.v1` -> `.v2`.
const SOFTPROBE_ALS_GLOBAL_KEY = Symbol.for("softprobe.tracing.als.v1");
const SOFTPROBE_PROVIDERS_GLOBAL_KEY = Symbol.for(
  "softprobe.tracing.registeredProviders.v1",
);

function getOrCreateGlobalSingleton<T>(key: symbol, factory: () => T): T {
  const store = globalThis as Record<symbol, unknown>;
  const existing = store[key] as T | undefined;
  if (existing !== undefined) return existing;
  const created = factory();
  try {
    store[key] = created;
  } catch {
    // Fallback to module-local instance if globalThis is frozen (e.g. SES lockdown).
  }
  return created;
}

// Track Softprobe-owned global TracerProviders across dual-package / multi-bundle
// module instances (only populated when caller explicitly passes
// `registerProvider: true` AND registration succeeds).
const registeredSoftprobeProviders = getOrCreateGlobalSingleton(
  SOFTPROBE_PROVIDERS_GLOBAL_KEY,
  () => new Set<unknown>(),
);

/** Internal hook called by SoftprobeClient on successful global registration. */
export function registerSoftprobeGlobalProviderMarker(provider: unknown): void {
  registeredSoftprobeProviders.add(provider);
}

/** Internal hook called by SoftprobeClient on shutdown. */
export function unregisterSoftprobeGlobalProviderMarker(
  provider: unknown,
): void {
  registeredSoftprobeProviders.delete(provider);
}

/**
 * Checks whether no real global OTel TracerProvider is installed.
 * Compares against `@opentelemetry/api`'s singleton noop delegate (safe under
 * minification in single-copy bundles) and falls back to constructor-name check
 * when multiple copies of `@opentelemetry/api` are loaded.
 */
export function isNoopGlobalTracerProvider(): boolean {
  const delegate = getGlobalTracerProviderDelegate();
  if (!delegate) return true;
  if (delegate === NOOP_TRACER_PROVIDER_REF) return true;
  const ctorName = (delegate as { constructor?: { name?: string } })
    ?.constructor?.name;
  return ctorName === "NoopTracerProvider";
}

function hasSoftprobePropagatorMarker(prop: unknown): boolean {
  if (!prop || typeof prop !== "object") return false;
  if ((prop as Record<symbol, unknown>)[SOFTPROBE_PROPAGATOR_MARKER] === true) {
    return true;
  }
  const nested = (prop as { _propagators?: unknown })._propagators;
  if (Array.isArray(nested)) {
    return nested.some((item) => hasSoftprobePropagatorMarker(item));
  }
  return false;
}

/**
 * Returns true when the active global OTel TextMapPropagator is wrapped by
 * {@link wrapPropagator} / {@link createSoftprobePropagator} (directly or inside
 * a CompositePropagator).
 */
export function isGlobalSoftprobePropagatorActive(): boolean {
  const fromApi = (
    propagation as unknown as { _getGlobalPropagator?: () => unknown }
  )._getGlobalPropagator?.();
  if (hasSoftprobePropagatorMarker(fromApi)) return true;
  const globalApi = (
    globalThis as Record<symbol, { propagation?: unknown } | undefined>
  )[OTEL_GLOBAL_API_KEY];
  return hasSoftprobePropagatorMarker(globalApi?.propagation);
}

/**
 * Returns true ONLY when a SoftprobeClient explicitly registered itself as the
 * active global OTel TracerProvider and currently owns it.
 */
export function isGlobalSoftprobeProviderActive(): boolean {
  const delegate = getGlobalTracerProviderDelegate();
  return delegate !== undefined && registeredSoftprobeProviders.has(delegate);
}

export function getGlobalTracerProviderDelegate(): unknown {
  const tp = trace.getTracerProvider() as { getDelegate?: () => unknown };
  if (typeof tp?.getDelegate === "function") {
    return tp.getDelegate();
  }
  return tp;
}

export function normalizeValidSessionId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return SESSION_ID_ASCII_RE.test(trimmed) ? trimmed : undefined;
}

export interface PropagatedAttributes {
  sessionId?: string;
  userId?: string;
  tags?: string[];
  metadata?: Record<string, JsonValue>;
  version?: string;
  release?: string;
  traceName?: string;
}

export interface SoftprobeAlsState {
  readonly spanStack: readonly Span[];
  readonly inboundSpanContext?: SpanContext;
  readonly inboundSpState?: SpTraceState;
  readonly inboundTracestate?: string;
  readonly inboundReplaySig?: string;
  /** True inside a detached `root: true` scope so inbound replay state is NOT inherited. */
  readonly detached?: boolean;
  readonly attributes: PropagatedAttributes;
  readonly baggageEntries: Readonly<Record<string, string>>;
}

const EMPTY_ALS_STATE: SoftprobeAlsState = {
  spanStack: [],
  attributes: {},
  baggageEntries: {},
};

/**
 * Private AsyncLocalStorage owned exclusively by Softprobe and shared across
 * dual-package / multi-bundle module instances via `Symbol.for(...)`.
 * Never registers a global OpenTelemetry ContextManager and never mutates
 * customer global `context.active()`.
 */
const softprobeAls = getOrCreateGlobalSingleton(
  SOFTPROBE_ALS_GLOBAL_KEY,
  () => new AsyncLocalStorage<SoftprobeAlsState>(),
);

export function getSoftprobeAlsState(): SoftprobeAlsState {
  return softprobeAls.getStore() ?? EMPTY_ALS_STATE;
}

/**
 * Run `fn` with a Softprobe span pushed onto Softprobe's private ALS stack.
 * When `propagateToGlobalContext` is false (default), customer global OTel
 * `context.active()` is NEVER mutated.
 * When `detached` is true (`root: true`), inbound replay state/tracestate/sig are
 * explicitly isolated from this scope and its descendants.
 */
export function withSoftprobeSpan<T>(
  span: Span,
  fn: () => T,
  propagateToGlobalContext = false,
  detached = false,
): T {
  const current = getSoftprobeAlsState();
  const next: SoftprobeAlsState = detached
    ? {
        spanStack: [span],
        detached: true,
        attributes: { ...current.attributes },
        baggageEntries: { ...current.baggageEntries },
      }
    : {
        ...current,
        spanStack: [...current.spanStack, span],
      };
  const runInAls = (): T => softprobeAls.run(next, fn);
  if (propagateToGlobalContext) {
    // When detached (`root: true`), start from ROOT_CONTEXT so stale inbound
    // replay Context keys on `context.active()` never leak via global propagator.
    const baseGlobalCtx = detached ? ROOT_CONTEXT : context.active();
    const globalCtx = trace.setSpan(baseGlobalCtx, span);
    return context.with(globalCtx, runInAls);
  }
  return runInAls();
}

const rawW3cPropagator: TextMapPropagator = new CompositePropagator({
  propagators: [
    new W3CTraceContextPropagator(),
    new W3CBaggagePropagator(),
  ],
});

export function createSoftprobePropagator(): TextMapPropagator {
  return wrapPropagator(rawW3cPropagator);
}

export type HeaderCarrier =
  | Record<string, unknown>
  | readonly string[]
  | readonly (readonly [string, string])[]
  | {
      get(name: string): string | null;
      entries?(): IterableIterator<[string, string]>;
      forEach?(cb: (value: string, key: string) => void): void;
    };

function isHeadersLike(
  carrier: unknown,
): carrier is {
  get(name: string): string | null;
  entries?(): IterableIterator<[string, string]>;
  forEach?(cb: (value: string, key: string) => void): void;
} {
  return (
    typeof carrier === "object" &&
    carrier !== null &&
    !Array.isArray(carrier) &&
    typeof (carrier as { get?: unknown }).get === "function" &&
    (typeof (carrier as { entries?: unknown }).entries === "function" ||
      typeof (carrier as { forEach?: unknown }).forEach === "function")
  );
}

function iterateArrayCarrier(
  arr: readonly unknown[],
  visit: (key: string, value: string) => void,
): void {
  if (arr.length === 0) return;
  if (
    arr.every(
      (item) =>
        Array.isArray(item) &&
        item.length === 2 &&
        typeof item[0] === "string" &&
        typeof item[1] === "string",
    )
  ) {
    for (const [k, v] of arr as readonly (readonly [string, string])[]) {
      visit(k, v);
    }
    return;
  }
  if (arr.length % 2 === 0 && arr.every((item) => typeof item === "string")) {
    const flat = arr as readonly string[];
    for (let i = 0; i < flat.length; i += 2) {
      visit(flat[i]!, flat[i + 1]!);
    }
  }
}

const recordHeaderGetter: TextMapGetter<HeaderCarrier> = {
  keys(carrier) {
    if (Array.isArray(carrier)) {
      const names: string[] = [];
      iterateArrayCarrier(carrier, (k) => names.push(k));
      return names;
    }
    if (isHeadersLike(carrier)) {
      const names: string[] = [];
      if (typeof carrier.entries === "function") {
        for (const [k] of carrier.entries()) names.push(k);
      } else if (typeof carrier.forEach === "function") {
        carrier.forEach((_v, k) => names.push(k));
      }
      return names;
    }
    return Object.keys(carrier as Record<string, unknown>);
  },
  get(carrier, key) {
    const lower = key.toLowerCase();
    if (Array.isArray(carrier)) {
      const matched: string[] = [];
      iterateArrayCarrier(carrier, (k, v) => {
        if (k.toLowerCase() === lower) matched.push(v);
      });
      if (matched.length === 0) return undefined;
      return matched.length === 1 ? matched[0] : matched;
    }
    if (isHeadersLike(carrier)) {
      const val = carrier.get(key);
      return val !== null ? val : undefined;
    }
    const record = carrier as Record<string, unknown>;
    const direct = record[key];
    if (typeof direct === "string") return direct;
    if (Array.isArray(direct)) {
      return direct.filter((item): item is string => typeof item === "string");
    }
    for (const [entryKey, value] of Object.entries(record)) {
      if (entryKey.toLowerCase() !== lower) continue;
      if (typeof value === "string") return value;
      if (Array.isArray(value)) {
        return value.filter((item): item is string => typeof item === "string");
      }
    }
    return undefined;
  },
};

function readHeaderValues(
  headers: HeaderCarrier | undefined,
  target: string,
): string[] {
  if (!headers) return [];
  const lower = target.toLowerCase();
  if (Array.isArray(headers)) {
    const values: string[] = [];
    iterateArrayCarrier(headers, (k, v) => {
      if (k.toLowerCase() === lower) {
        const trimmed = v.trim();
        if (trimmed) values.push(trimmed);
      }
    });
    return values;
  }
  if (isHeadersLike(headers)) {
    const val = headers.get(target);
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed) return [trimmed];
    }
    return [];
  }
  const values: string[] = [];
  for (const [key, raw] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() !== lower) continue;
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed) values.push(trimmed);
    } else if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item === "string") {
          const trimmed = item.trim();
          if (trimmed) values.push(trimmed);
        }
      }
    }
  }
  return values;
}

function readHeaderJoined(
  headers: HeaderCarrier | undefined,
  target: string,
): string | undefined {
  const values = readHeaderValues(headers, target);
  return values.length > 0 ? values.join(",") : undefined;
}

function readSingleHeader(
  headers: HeaderCarrier | undefined,
  target: string,
): string | undefined {
  const values = readHeaderValues(headers, target);
  return values[0];
}

export function isValidTraceparentHeader(
  raw: string | null | undefined,
): boolean {
  return parseTraceparentHeader(raw ?? undefined) !== undefined;
}

function parseTraceparentHeader(
  raw: string | undefined,
): SpanContext | undefined {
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

const BAGGAGE_MAX_MEMBERS = 180;
const BAGGAGE_MAX_MEMBER_BYTES = 4096;
const BAGGAGE_MAX_TOTAL_BYTES = 8192;

function parseBaggageEntries(
  raw: string | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const semiIdx = trimmed.indexOf(";");
    const pair = semiIdx >= 0 ? trimmed.slice(0, semiIdx).trim() : trimmed;
    const eqIdx = pair.indexOf("=");
    if (eqIdx <= 0) continue;
    const rawKey = pair.slice(0, eqIdx).trim();
    const rawVal = pair.slice(eqIdx + 1).trim();
    if (!rawKey || !rawVal) continue;
    let key = rawKey;
    try {
      key = decodeURIComponent(rawKey).trim();
    } catch {
      key = rawKey;
    }
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch {
      out[key] = rawVal;
    }
  }
  return out;
}

function readCarrierKey<Carrier>(
  carrier: Carrier,
  getter: TextMapGetter<Carrier>,
  key: string,
): string | undefined {
  const raw = getter.get(carrier, key) ?? getter.get(carrier, key.toLowerCase());
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed || undefined;
  }
  if (Array.isArray(raw)) {
    const parts = raw
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean);
    return parts.length > 0 ? parts.join(",") : undefined;
  }
  return undefined;
}

export function setSessionBaggage(
  baseContext: Context,
  sessionId: string | undefined,
): Context {
  const valid = normalizeValidSessionId(sessionId);
  if (!valid) return baseContext;
  const existing = propagation.getBaggage(baseContext);
  const entries: Record<string, BaggageEntry> = {};
  if (existing) {
    for (const [key, entry] of existing.getAllEntries()) {
      entries[key] = entry;
    }
  }
  entries[BAGGAGE_SESSION_KEY] = { value: valid };
  return propagation.setBaggage(
    baseContext,
    propagation.createBaggage(entries),
  );
}

export function getBaggageSessionId(ctx?: Context): string | undefined {
  if (ctx) {
    const fromCtx = propagation
      .getBaggage(ctx)
      ?.getEntry(BAGGAGE_SESSION_KEY)?.value;
    const validCtx = normalizeValidSessionId(fromCtx);
    if (validCtx) return validCtx;
  }
  const als = getSoftprobeAlsState();
  const fromAlsBaggage = normalizeValidSessionId(
    als.baggageEntries[BAGGAGE_SESSION_KEY],
  );
  if (fromAlsBaggage) return fromAlsBaggage;
  const fromAlsAttr = normalizeValidSessionId(als.attributes.sessionId);
  if (fromAlsAttr) return fromAlsAttr;
  const fromGlobal = propagation
    .getBaggage(context.active())
    ?.getEntry(BAGGAGE_SESSION_KEY)?.value;
  return normalizeValidSessionId(fromGlobal);
}

export function extractTraceContext(
  headers: HeaderCarrier | undefined,
  baseContext: Context = context.active(),
): Context {
  if (!headers) return baseContext;
  let nextCtx = rawW3cPropagator.extract(baseContext, headers, recordHeaderGetter);
  const rawTracestate = readHeaderJoined(headers, "tracestate");
  if (rawTracestate) {
    nextCtx = nextCtx.setValue(spTracestateContextKey, rawTracestate);
    const spVendorVal = extractSpVendorEntry(rawTracestate);
    if (spVendorVal) {
      const decoded = decodeSpTraceState(spVendorVal);
      if (!isSpTraceStateEmpty(decoded)) {
        nextCtx = nextCtx.setValue(spStateContextKey, decoded);
      }
    }
  }
  const replaySig = readSingleHeader(headers, SP_REPLAY_SIG_HEADER);
  if (replaySig) {
    nextCtx = nextCtx.setValue(spReplaySigContextKey, replaySig);
  }
  return nextCtx;
}

/**
 * Extract inbound W3C `traceparent`, `tracestate` (`sp=` + foreign vendors),
 * `baggage` (`sp.session.id`), and `X-SP-Replay-Sig` into Softprobe's private ALS.
 *
 * Treated as a complete new inbound request boundary: inbound fields are replaced
 * cleanly from `headers` (never inheriting stale outer replay state on nested calls).
 * Supports Node plain objects, Web-standard `Headers`, flat `string[]`, and tuple arrays.
 * Does NOT register a global ContextManager and does NOT mutate customer global
 * `context.active()`.
 */
export function withExtractedHeaders<T>(
  headers: HeaderCarrier | undefined,
  fn: () => T,
): T {
  if (!headers) {
    return fn();
  }

  const extractedCtx = rawW3cPropagator.extract(
    ROOT_CONTEXT,
    headers,
    recordHeaderGetter,
  );
  const w3cSpanCtx =
    trace.getSpanContext(extractedCtx) ??
    parseTraceparentHeader(readSingleHeader(headers, "traceparent"));

  const rawTracestate = readHeaderJoined(headers, "tracestate");
  const spVendorVal = extractSpVendorEntry(rawTracestate);
  const parsedSpState = spVendorVal
    ? decodeSpTraceState(spVendorVal)
    : undefined;

  const rawBaggage = readHeaderJoined(headers, "baggage");
  const parsedBaggage = parseBaggageEntries(rawBaggage);
  const extractedOtelBaggage = propagation.getBaggage(extractedCtx);
  if (extractedOtelBaggage) {
    for (const [key, entry] of extractedOtelBaggage.getAllEntries()) {
      if (entry.value) {
        parsedBaggage[key] = entry.value;
      }
    }
  }

  const replaySig = readSingleHeader(headers, SP_REPLAY_SIG_HEADER);

  const nextState: SoftprobeAlsState = {
    spanStack: [],
    detached: false,
    inboundSpanContext:
      w3cSpanCtx &&
      isValidW3cTraceId(w3cSpanCtx.traceId) &&
      isValidW3cSpanId(w3cSpanCtx.spanId)
        ? w3cSpanCtx
        : undefined,
    inboundSpState:
      parsedSpState && !isSpTraceStateEmpty(parsedSpState)
        ? parsedSpState
        : undefined,
    inboundTracestate: rawTracestate,
    inboundReplaySig: replaySig,
    attributes: {},
    baggageEntries: {
      ...parsedBaggage,
    },
  };

  return softprobeAls.run(nextState, fn);
}

/**
 * Resolve the effective OTel Context for starting a new Softprobe span according
 * to the 4-level priority in `contracts/fixtures/propagation-v1.json`:
 *   1. Softprobe private ALS span stack top
 *   2. Inbound extracted W3C context in Softprobe ALS (keeps Browser -> Node edge intact)
 *   3. Dynamic read of customer active OTel span (inherits traceId without mutating customer context)
 *   4. Root context (mints a fresh traceId)
 *
 * Baggage (`sp.session.id`) is attached independently of traceId priority.
 */
export function resolveSoftprobeSpanParentContext(options?: {
  explicitParentSpan?: Span;
  explicitParentSpanContext?: { traceId: string; spanId: string };
  root?: boolean;
  /** True when the span or its explicit parent is detached from inbound replay state. */
  detached?: boolean;
  explicitContext?: Context;
}): Context {
  const als = getSoftprobeAlsState();
  const sessionId = getBaggageSessionId(options?.explicitContext);
  const attachBaggage = (ctx: Context): Context =>
    sessionId ? setSessionBaggage(ctx, sessionId) : ctx;
  const markDetachedIfNeeded = (ctx: Context): Context =>
    options?.detached ? ctx.setValue(spDetachedContextKey, true) : ctx;

  if (options?.explicitParentSpan) {
    return markDetachedIfNeeded(
      attachBaggage(trace.setSpan(ROOT_CONTEXT, options.explicitParentSpan)),
    );
  }
  if (
    options?.explicitParentSpanContext?.traceId &&
    options.explicitParentSpanContext.spanId
  ) {
    return markDetachedIfNeeded(
      attachBaggage(
        trace.setSpanContext(ROOT_CONTEXT, {
          traceId: options.explicitParentSpanContext.traceId,
          spanId: options.explicitParentSpanContext.spanId,
          traceFlags: TraceFlags.SAMPLED,
          isRemote: true,
        }),
      ),
    );
  }
  if (options?.root) {
    return attachBaggage(ROOT_CONTEXT).setValue(spDetachedContextKey, true);
  }
  if (options?.explicitContext) {
    const explicitSpanCtx = trace.getSpanContext(options.explicitContext);
    if (
      explicitSpanCtx &&
      isValidW3cTraceId(explicitSpanCtx.traceId) &&
      isValidW3cSpanId(explicitSpanCtx.spanId)
    ) {
      return attachBaggage(options.explicitContext);
    }
  }

  // Level 1: Softprobe private ALS span stack top
  if (als.spanStack.length > 0) {
    const topSpan = als.spanStack[als.spanStack.length - 1]!;
    return attachBaggage(trace.setSpan(ROOT_CONTEXT, topSpan));
  }

  // Level 2: Inbound extracted W3C context in Softprobe ALS
  if (als.inboundSpanContext && !als.detached) {
    return attachBaggage(
      trace.setSpanContext(ROOT_CONTEXT, als.inboundSpanContext),
    );
  }

  // Level 3: Dynamic read of customer's active OTel span (read-only)
  const customerActiveSpan = trace.getActiveSpan();
  const customerSpanCtx = customerActiveSpan?.spanContext();
  if (
    customerSpanCtx &&
    isValidW3cTraceId(customerSpanCtx.traceId) &&
    isValidW3cSpanId(customerSpanCtx.spanId)
  ) {
    return attachBaggage(
      trace.setSpanContext(ROOT_CONTEXT, {
        traceId: customerSpanCtx.traceId,
        spanId: customerSpanCtx.spanId,
        traceFlags: customerSpanCtx.traceFlags,
        traceState: customerSpanCtx.traceState,
        isRemote: customerSpanCtx.isRemote,
      }),
    );
  }

  // Level 4: Fresh root
  return attachBaggage(ROOT_CONTEXT);
}

/**
 * Resolve active span context for outbound propagation:
 *   1. Explicit `ctx` (if supplied and holds a valid span)
 *   2. Softprobe ALS span stack top
 *   3. Softprobe ALS inbound W3C context
 *   4. Customer global active OTel span
 */
export function resolveActiveOutboundSpanContext(
  ctx?: Context,
): SpanContext | undefined {
  if (ctx) {
    const fromCtx = trace.getSpanContext(ctx);
    if (fromCtx && trace.isSpanContextValid(fromCtx)) {
      return fromCtx;
    }
  }
  const als = getSoftprobeAlsState();
  if (als.spanStack.length > 0) {
    const topCtx = als.spanStack[als.spanStack.length - 1]!.spanContext();
    if (trace.isSpanContextValid(topCtx)) return topCtx;
  }
  if (
    !als.detached &&
    als.inboundSpanContext &&
    trace.isSpanContextValid(als.inboundSpanContext)
  ) {
    return als.inboundSpanContext;
  }
  const globalCtx = trace.getSpanContext(context.active());
  if (globalCtx && trace.isSpanContextValid(globalCtx)) {
    return globalCtx;
  }
  return undefined;
}

export interface OutgoingSoftprobeHeaders {
  /** Only populated when traceId and spanId are valid W3C hex. */
  traceparent?: string;
  /** `sp=...` merged with foreign vendors, trimmed per W3C rules, never dropping `sp=`. */
  tracestate?: string;
  /** `sp.session.id=...` baggage pair if a valid session ID is active. */
  baggage?: string;
  /** Inbound `X-SP-Replay-Sig` passed through verbatim. */
  replaySig?: string;
}

/**
 * Compute outbound propagation headers from explicit OTel Context + Softprobe ALS.
 *
 * Replay state & `X-SP-Replay-Sig` are read from Context keys (populated by
 * `wrapPropagator.extract`) first, then from Softprobe ALS unless inside a
 * detached `root: true` scope (`als.detached === true`). Never depends on
 * `traceId` equality so non-W3C customer propagators (e.g. B3, Datadog) keep
 * replay mode and signatures intact across hops.
 */
export function buildOutgoingSoftprobeHeaders(options?: {
  ctx?: Context;
  existingTracestate?: string | readonly string[];
  /**
   * When true (used by {@link injectTraceHeaders}), forward all non-session baggage
   * entries (from explicit `ctx` if supplied, otherwise ALS + `context.active()`),
   * percent-encoded and bounded by W3C limits (180 members / 4096B / 8192B).
   * Defaults to `false` so global HTTP/fetch auto-patches (`@softprobe/vercel-ai-sdk`)
   * and `wrapPropagator` only emit `sp.session.id` — never leaking customer in-process
   * OTel baggage when the customer chose a trace-only propagator or called `deleteBaggage`.
   */
  forwardAllBaggage?: boolean;
}): OutgoingSoftprobeHeaders {
  const als = getSoftprobeAlsState();
  const spanCtx = resolveActiveOutboundSpanContext(options?.ctx);

  const ctxSpState = options?.ctx?.getValue(spStateContextKey) as
    | SpTraceState
    | undefined;
  const ctxTracestate = options?.ctx?.getValue(spTracestateContextKey) as
    | string
    | undefined;
  const ctxReplaySig = options?.ctx?.getValue(spReplaySigContextKey) as
    | string
    | undefined;

  const inheritAlsInbound = !als.detached;

  let traceparent: string | undefined;
  let tracestate: string | undefined;

  const existingTracestateRaw =
    options?.existingTracestate ??
    ctxTracestate ??
    (inheritAlsInbound ? als.inboundTracestate : undefined) ??
    spanCtx?.traceState?.serialize();

  const existingSpFromHeader = extractSpVendorEntry(existingTracestateRaw);
  const existingSpState = existingSpFromHeader
    ? decodeSpTraceState(existingSpFromHeader)
    : ctxSpState ?? (inheritAlsInbound ? als.inboundSpState : undefined);

  if (spanCtx) {
    const validW3cTrace = isValidW3cTraceId(spanCtx.traceId);
    const validW3cSpan = isValidW3cSpanId(spanCtx.spanId);
    if (validW3cTrace && validW3cSpan) {
      const flags =
        (spanCtx.traceFlags & TraceFlags.SAMPLED) === TraceFlags.SAMPLED
          ? "01"
          : "00";
      traceparent = `00-${spanCtx.traceId}-${spanCtx.spanId}-${flags}`;
    }

    const mergedSp = mergeSpTraceState(existingSpState, {
      tid: spanCtx.traceId,
      sid: validW3cSpan ? spanCtx.spanId : undefined,
    });
    const encodedSp = encodeSpTraceState(mergedSp);
    if (encodedSp) {
      tracestate = upsertSpTraceStateHeader(existingTracestateRaw, encodedSp);
    }
  } else if (existingSpState && !isSpTraceStateEmpty(existingSpState)) {
    const encodedSp = encodeSpTraceState(existingSpState);
    if (encodedSp) {
      tracestate = upsertSpTraceStateHeader(existingTracestateRaw, encodedSp);
    }
  }

  let sessionId = getBaggageSessionId(options?.ctx);
  if (!sessionId) {
    try {
      const activeSpan =
        (options?.ctx ? trace.getSpan(options.ctx) : undefined) ??
        als.spanStack[als.spanStack.length - 1] ??
        trace.getActiveSpan();
      const activeSpanAttrs = (
        activeSpan as
          | (Span & { readonly attributes?: Record<string, unknown> })
          | undefined
      )?.attributes;
      sessionId = readExplicitSessionAttribute(activeSpanAttrs);
    } catch {
      sessionId = undefined;
    }
  }
  const baggageMap = new Map<string, string>();
  const addBaggageEntry = (rawKey: string, rawVal: string): void => {
    // Both `als.baggageEntries` (via `parseBaggageEntries`) and OTel `getAllEntries()`
    // already hold once-decoded keys and values — do NOT decode a second time.
    const key = rawKey.trim();
    const val = rawVal.trim();
    if (!key || !val) return;
    if (key === BAGGAGE_SESSION_KEY) {
      const valid = normalizeValidSessionId(val);
      if (valid) baggageMap.set(key, valid);
      return;
    }
    baggageMap.set(key, val);
  };

  if (options?.forwardAllBaggage) {
    if (options.ctx) {
      // Explicit OTel `ctx` is authoritative so `propagation.deleteBaggage(ctx)` is respected.
      const ctxBaggage = propagation.getBaggage(options.ctx);
      if (ctxBaggage) {
        for (const [key, entry] of ctxBaggage.getAllEntries()) {
          if (entry.value) addBaggageEntry(key, entry.value);
        }
      }
    } else {
      for (const [key, value] of Object.entries(als.baggageEntries)) {
        addBaggageEntry(key, value);
      }
      // Also merge customer baggage from `context.active()` (active context takes precedence).
      const activeBaggage = propagation.getBaggage(context.active());
      if (activeBaggage) {
        for (const [key, entry] of activeBaggage.getAllEntries()) {
          if (entry.value) addBaggageEntry(key, entry.value);
        }
      }
    }
  }

  // Always serialize `sp.session.id` first so W3C length/count truncation never drops it.
  const orderedEntries: Array<[string, string]> = [];
  const effectiveSession = sessionId ?? baggageMap.get(BAGGAGE_SESSION_KEY);
  if (effectiveSession) {
    orderedEntries.push([BAGGAGE_SESSION_KEY, effectiveSession]);
  }
  for (const [k, v] of baggageMap.entries()) {
    if (k === BAGGAGE_SESSION_KEY) continue;
    orderedEntries.push([k, v]);
  }

  const encodedMembers: string[] = [];
  let totalBytes = 0;
  for (const [k, v] of orderedEntries) {
    if (encodedMembers.length >= BAGGAGE_MAX_MEMBERS) break;
    let member: string;
    try {
      member = `${encodeURIComponent(k)}=${encodeURIComponent(v)}`;
    } catch {
      // Skip unencodable entries (e.g. lone UTF-16 surrogates).
      continue;
    }
    const memberBytes = Buffer.byteLength(member, "utf8");
    if (memberBytes > BAGGAGE_MAX_MEMBER_BYTES) continue;
    const nextTotal =
      totalBytes + (encodedMembers.length > 0 ? 1 : 0) + memberBytes;
    if (nextTotal > BAGGAGE_MAX_TOTAL_BYTES) break;
    encodedMembers.push(member);
    totalBytes = nextTotal;
  }

  const baggage =
    encodedMembers.length > 0 ? encodedMembers.join(",") : undefined;

  const replaySig =
    ctxReplaySig ?? (inheritAlsInbound ? als.inboundReplaySig : undefined);

  return {
    ...(traceparent ? { traceparent } : {}),
    ...(tracestate ? { tracestate } : {}),
    ...(baggage ? { baggage } : {}),
    ...(replaySig ? { replaySig } : {}),
  };
}

function extractBaggageMemberKey(member: string): string | undefined {
  const eqIdx = member.indexOf("=");
  if (eqIdx <= 0) return undefined;
  const key = member.slice(0, eqIdx).trim();
  return key.length > 0 ? key : undefined;
}

export function mergeBaggageHeaderValues(
  existing: string | undefined,
  injected: string | undefined,
): string | undefined {
  const existingTrimmed = existing?.trim() ?? "";
  const injectedTrimmed = injected?.trim() ?? "";
  if (!existingTrimmed) return injectedTrimmed || undefined;
  if (!injectedTrimmed) return existingTrimmed;

  const members: string[] = [];
  const seenKeys = new Set<string>();
  for (const raw of existingTrimmed.split(",")) {
    const item = raw.trim();
    if (!item) continue;
    members.push(item);
    const key = extractBaggageMemberKey(item);
    if (key) seenKeys.add(key);
  }
  for (const raw of injectedTrimmed.split(",")) {
    const item = raw.trim();
    if (!item) continue;
    const key = extractBaggageMemberKey(item);
    if (key && seenKeys.has(key)) continue;
    if (key) seenKeys.add(key);
    members.push(item);
  }
  return members.length > 0 ? members.join(",") : undefined;
}

function extractNonEmptyStrings(val: unknown): string[] {
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed.length > 0 ? [trimmed] : [];
  }
  if (Array.isArray(val)) {
    const out: string[] = [];
    for (const item of val) {
      if (typeof item === "string") {
        const trimmed = item.trim();
        if (trimmed.length > 0) out.push(trimmed);
      }
    }
    return out;
  }
  return [];
}

function takeCaseInsensitiveHeader(
  headers: Record<string, string>,
  target: string,
): string | undefined {
  const lower = target.toLowerCase();
  const values: string[] = [];
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      values.push(...extractNonEmptyStrings(headers[key]));
      delete headers[key];
    }
  }
  return values.length > 0 ? values.join(",") : undefined;
}

function takeFirstCaseInsensitiveHeader(
  headers: Record<string, string>,
  target: string,
): string | undefined {
  const lower = target.toLowerCase();
  let firstNonEmpty: string | undefined;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== lower) continue;
    const extracted = extractNonEmptyStrings(headers[key]);
    if (firstNonEmpty === undefined && extracted.length > 0) {
      firstNonEmpty = extracted[0];
    }
    delete headers[key];
  }
  return firstNonEmpty;
}

function preserveValidTraceparentHeader(
  headers: Record<string, string>,
): string | undefined {
  let validExisting: string | undefined;
  let keptKey: string | undefined;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== "traceparent") continue;
    const extracted = extractNonEmptyStrings(headers[key]);
    if (extracted.length === 0) {
      delete headers[key];
      continue;
    }
    const candidate = extracted[0]!;
    if (isValidTraceparentHeader(candidate)) {
      if (validExisting === undefined) {
        validExisting = candidate;
        keptKey = key;
      } else {
        delete headers[key];
      }
    }
  }
  if (keptKey !== undefined) {
    // Drop any invalid mixed-case duplicates alongside a valid traceparent.
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === "traceparent" && key !== keptKey) {
        delete headers[key];
      }
    }
  }
  return validExisting;
}

function deleteCaseInsensitiveHeader(
  headers: Record<string, string>,
  target: string,
): void {
  const lower = target.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      delete headers[key];
    }
  }
}

/**
 * Inject outbound propagation headers into a copy of `initialHeaders`.
 *
 * Rules (contracts/fixtures/propagation-v1.json):
 * - NEVER overwrite an existing valid `traceparent` header.
 * - Mint `traceparent` ONLY when absent/invalid and both traceId/spanId are valid W3C hex.
 * - Merge `tracestate(sp=...)` preserving foreign vendors and unknown sub-keys.
 * - Merge `baggage` preserving existing customer entries.
 * - Pass through `X-SP-Replay-Sig` verbatim when present in Context or inbound ALS.
 */
export function injectTraceHeaders(
  initialHeaders?: Record<string, string>,
  ctx?: Context,
): Record<string, string> {
  const out: Record<string, string> = { ...(initialHeaders ?? {}) };
  const validExistingTraceparent = preserveValidTraceparentHeader(out);
  const priorTracestate = takeCaseInsensitiveHeader(out, "tracestate");
  const priorBaggage = takeCaseInsensitiveHeader(out, "baggage");
  const existingReplaySig = takeFirstCaseInsensitiveHeader(
    out,
    SP_REPLAY_SIG_HEADER,
  );

  const built = buildOutgoingSoftprobeHeaders({
    ctx,
    existingTracestate: priorTracestate,
    forwardAllBaggage: true,
  });

  if (!validExistingTraceparent && built.traceparent) {
    deleteCaseInsensitiveHeader(out, "traceparent");
    out.traceparent = built.traceparent;
  }
  if (built.tracestate) {
    out.tracestate = built.tracestate;
  } else if (priorTracestate) {
    out.tracestate = priorTracestate;
  }

  const mergedBaggage = mergeBaggageHeaderValues(priorBaggage, built.baggage);
  if (mergedBaggage) {
    out.baggage = mergedBaggage;
  }

  const finalReplaySig = existingReplaySig ?? built.replaySig;
  if (finalReplaySig) {
    out[SP_REPLAY_SIG_HEADER] = finalReplaySig;
  }

  return out;
}

/**
 * Wrap a customer's existing OpenTelemetry {@link TextMapPropagator} (e.g. W3C, B3, Datadog)
 * so inbound `extract` preserves Softprobe `tracestate(sp=)`, `X-SP-Replay-Sig`, and
 * `baggage(sp.session.id)` on the returned OTel Context, and outbound `inject` appends
 * them without ever overwriting customer headers or `traceparent`.
 *
 * Buffers `tracestate`, `baggage`, and `X-SP-Replay-Sig` written by `customerPropagator`
 * and emits each merged header at most once so even append-only setters never duplicate.
 */
export function wrapPropagator(
  customerPropagator: TextMapPropagator,
): TextMapPropagator {
  const replaySigLower = SP_REPLAY_SIG_HEADER.toLowerCase();
  const wrapped: TextMapPropagator = {
    fields(): string[] {
      const merged = new Set<string>([
        ...customerPropagator.fields(),
        "traceparent",
        "tracestate",
        "baggage",
        SP_REPLAY_SIG_HEADER,
      ]);
      return Array.from(merged);
    },

    extract<Carrier>(
      ctx: Context,
      carrier: Carrier,
      getter: TextMapGetter<Carrier>,
    ): Context {
      let nextCtx = customerPropagator.extract(ctx, carrier, getter);

      try {
        const rawTracestate = readCarrierKey(carrier, getter, "tracestate");
        if (rawTracestate) {
          nextCtx = nextCtx.setValue(spTracestateContextKey, rawTracestate);
          const spVendorVal = extractSpVendorEntry(rawTracestate);
          if (spVendorVal) {
            const decoded = decodeSpTraceState(spVendorVal);
            if (!isSpTraceStateEmpty(decoded)) {
              nextCtx = nextCtx.setValue(spStateContextKey, decoded);
            }
          }
        }

        const replaySig = readCarrierKey(
          carrier,
          getter,
          SP_REPLAY_SIG_HEADER,
        );
        if (replaySig) {
          nextCtx = nextCtx.setValue(spReplaySigContextKey, replaySig);
        }

        if (!getBaggageSessionId(nextCtx)) {
          const rawBaggage = readCarrierKey(carrier, getter, "baggage");
          const parsed = parseBaggageEntries(rawBaggage);
          const sessionId = normalizeValidSessionId(
            parsed[BAGGAGE_SESSION_KEY],
          );
          if (sessionId) {
            nextCtx = setSessionBaggage(nextCtx, sessionId);
          }
        }
      } catch {
        // Never break host inbound extraction on malformed headers.
      }
      return nextCtx;
    },

    inject<Carrier>(
      ctx: Context,
      carrier: Carrier,
      setter: TextMapSetter<Carrier>,
    ): void {
      let customerTracestate: string | undefined;
      let customerBaggage: string | undefined;
      let customerReplaySig: string | undefined;

      const interceptingSetter: TextMapSetter<Carrier> = {
        set(c, key, value) {
          const lower = key.toLowerCase();
          if (lower === "tracestate") {
            const trimmed = value.trim();
            if (trimmed) {
              customerTracestate = customerTracestate
                ? `${customerTracestate},${trimmed}`
                : trimmed;
            }
            return;
          }
          if (lower === "baggage") {
            const trimmed = value.trim();
            if (trimmed) {
              customerBaggage = customerBaggage
                ? `${customerBaggage},${trimmed}`
                : trimmed;
            }
            return;
          }
          if (lower === replaySigLower) {
            const trimmed = value.trim();
            if (trimmed) customerReplaySig = trimmed;
            return;
          }
          setter.set(c, key, value);
        },
      };
      customerPropagator.inject(ctx, carrier, interceptingSetter);

      let built: OutgoingSoftprobeHeaders = {};
      try {
        built = buildOutgoingSoftprobeHeaders({
          ctx,
          existingTracestate: customerTracestate,
        });
      } catch {
        built = {};
      }

      const finalTracestate = built.tracestate ?? customerTracestate;
      if (finalTracestate) {
        setter.set(carrier, "tracestate", finalTracestate);
      }
      const mergedBaggage = mergeBaggageHeaderValues(
        customerBaggage,
        built.baggage,
      );
      if (mergedBaggage) {
        setter.set(carrier, "baggage", mergedBaggage);
      }
      const finalReplaySig = customerReplaySig ?? built.replaySig;
      if (finalReplaySig) {
        setter.set(carrier, SP_REPLAY_SIG_HEADER, finalReplaySig);
      }
    },
  };
  Object.defineProperty(wrapped, SOFTPROBE_PROPAGATOR_MARKER, {
    value: true,
    enumerable: false,
  });
  return wrapped;
}

export function getPropagatedAttributes(): PropagatedAttributes {
  return { ...getSoftprobeAlsState().attributes };
}

export function withAttributes<T>(
  attributes: PropagatedAttributes,
  fn: () => T,
): T {
  const current = getSoftprobeAlsState();
  const mergedAttrs: PropagatedAttributes = {
    ...current.attributes,
    ...attributes,
    metadata: {
      ...(current.attributes.metadata ?? {}),
      ...(attributes.metadata ?? {}),
    },
    tags: attributes.tags ?? current.attributes.tags,
  };
  const validSession = normalizeValidSessionId(mergedAttrs.sessionId);
  const nextBaggage = validSession
    ? { ...current.baggageEntries, [BAGGAGE_SESSION_KEY]: validSession }
    : current.baggageEntries;

  const nextState: SoftprobeAlsState = {
    ...current,
    attributes: mergedAttrs,
    baggageEntries: nextBaggage,
  };
  return softprobeAls.run(nextState, fn);
}

function readExplicitSessionAttribute(
  attrs: Record<string, unknown> | undefined,
): string | undefined {
  if (!attrs) return undefined;
  for (const key of EXPLICIT_SESSION_ATTR_KEYS) {
    const valid = normalizeValidSessionId(attrs[key]);
    if (valid) return valid;
  }
  return undefined;
}

function hasExplicitSessionAttribute(
  attrs: Record<string, unknown> | undefined,
): boolean {
  if (!attrs) return false;
  for (const key of EXPLICIT_SESSION_ATTR_KEYS) {
    const val = attrs[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return true;
    }
  }
  return false;
}

/**
 * SpanProcessor that stamps Softprobe session IDs and read-only `sp.*` correlation
 * attributes (`sp.record.trace_id`, `sp.replay.id`, `sp.mode`, `sp.upstream.sid`)
 * onto spans without mutating OTel trace identity.
 *
 * Safe to attach directly to a customer-owned `NodeTracerProvider` via
 * {@link createSoftprobeSpanProcessor}.
 */
export class BaggageSessionSpanProcessor implements SpanProcessor {
  onStart(
    span: Span & { readonly attributes?: Record<string, unknown> },
    parentContext: Context,
  ): void {
    const als = getSoftprobeAlsState();
    const attrs = span.attributes;

    if (!hasExplicitSessionAttribute(attrs)) {
      const sessionId = getBaggageSessionId(parentContext);
      if (sessionId) {
        span.setAttribute("sp.session.id", sessionId);
        span.setAttribute("gen_ai.conversation.id", sessionId);
      }
    }

    const parentSpanCtx = trace.getSpanContext(parentContext);
    const isEntrySpan = !parentSpanCtx || Boolean(parentSpanCtx.isRemote);

    const spState =
      (parentContext.getValue(spStateContextKey) as SpTraceState | undefined) ??
      (!als.detached ? als.inboundSpState : undefined);

    if (spState) {
      // Do not stamp inbound replay attributes onto a detached `root: true` span.
      const spanTraceId = span.spanContext().traceId;
      const detachedFromInbound =
        als.detached ||
        Boolean(parentContext.getValue(spDetachedContextKey)) ||
        (Boolean(als.inboundSpanContext) &&
          !parentSpanCtx &&
          Boolean(spanTraceId) &&
          spanTraceId !== als.inboundSpanContext?.traceId);
      if (detachedFromInbound) return;

      if (spState.tid && attrs?.["sp.record.trace_id"] === undefined) {
        span.setAttribute("sp.record.trace_id", spState.tid);
      }
      if (spState.rid && attrs?.["sp.replay.id"] === undefined) {
        span.setAttribute("sp.replay.id", spState.rid);
      }
      if (spState.mode && attrs?.["sp.mode"] === undefined) {
        span.setAttribute("sp.mode", spState.mode);
      }
      if (
        isValidW3cSpanId(spState.sid) &&
        isEntrySpan &&
        attrs?.["sp.upstream.sid"] === undefined
      ) {
        span.setAttribute("sp.upstream.sid", spState.sid);
      }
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

/**
 * Create a {@link SpanProcessor} that can be attached directly to a customer-owned
 * OpenTelemetry `TracerProvider` to enrich spans with Softprobe session & correlation attributes.
 */
export function createSoftprobeSpanProcessor(): SpanProcessor {
  return new BaggageSessionSpanProcessor();
}
