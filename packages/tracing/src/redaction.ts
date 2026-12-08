import { diag } from "@opentelemetry/api";
import type { JsonValue } from "./types.js";

const DEFAULT_REDACT_KEYS = [
  "password",
  "api_key",
  "authorization",
  "secret",
  "token",
];

/** Maximum object/array recursion depth when walking values. */
const MAX_WALK_DEPTH = 64;

/** Maximum nesting depth when recursively parsing JSON-serialized strings. */
const MAX_JSON_STRING_DEPTH = 4;

/**
 * Maximum string length (UTF-16 code units) eligible for JSON-string parsing
 * during redaction, preventing synchronous event-loop stalls on huge payloads.
 */
export const MAX_JSON_STRING_LENGTH = 2 * 1024 * 1024;

/**
 * Printable ASCII excluding characters that JSON can escape without `\u`
 * (`"`, `/`, `\`). When every redact key matches this regex, a case-insensitive
 * substring pre-check (plus `\u` bypass) has zero false negatives.
 */
const SAFE_PREFILTER_KEY_RE = /^[\x20-\x21\x23-\x2e\x30-\x5b\x5d-\x7e]+$/;

/**
 * Attribute namespaces whose trailing key segment encodes user-supplied
 * metadata or HTTP header names (safe to match directly against redact keys
 * without risking false positives on structural attributes like `session.id`).
 */
const SENSITIVE_ATTR_PREFIXES = [
  "ai.telemetry.metadata.",
  "sp.metadata.",
  "http.request.header.",
  "http.response.header.",
] as const;

type WalkContext = {
  readonly keySet: Set<string>;
  readonly keyList: string[];
  readonly canPrefilter: boolean;
  readonly placeholder: string;
  readonly keySignature: string;
};

type WalkResult = {
  readonly value: JsonValue;
  readonly changed: boolean;
};

export type SpanLikeForRedaction = {
  readonly attributes?: Record<string, unknown>;
  readonly events?: readonly {
    readonly attributes?: Record<string, unknown>;
  }[];
};

export type SpanAttributeRedactor = {
  /** True when no redact keys are configured (no-op). */
  readonly isEmpty: boolean;
  /** Returns true if a span attribute key itself is sensitive. */
  isSensitiveKey: (key: string) => boolean;
  /** Redacts a structured value or JSON-serialized string using the precomputed key context. */
  redactValue: (value: JsonValue) => JsonValue;
  /** Redacts a mutable attribute record in place, guarding against frozen/non-writable objects. */
  redactAttributes: (attributes: Record<string, unknown>) => void;
  /** Redacts a span's attributes and event attributes in place without double-parsing unchanged strings. */
  redactSpan: (span: SpanLikeForRedaction) => void;
};

/**
 * Tracks per-attribute-record, per-keySignature last redacted primitive values
 * so multi-processor pipelines skip unchanged strings in O(1) without redundant
 * JSON.parse calls while still redacting any newly added or mutated attributes.
 */
const redactedAttrCache = new WeakMap<
  object,
  Map<string, Map<string, unknown>>
>();

function buildWalkContext(
  redactKeys: readonly string[],
  placeholder: string,
): WalkContext {
  const keySet = new Set(redactKeys.map((key) => key.toLowerCase()));
  const keyList = [...keySet];
  const canPrefilter =
    keyList.length > 0 &&
    keyList.every((key) => SAFE_PREFILTER_KEY_RE.test(key));
  const keySignature = JSON.stringify([placeholder, [...keyList].sort()]);
  return { keySet, keyList, canPrefilter, placeholder, keySignature };
}

function looksLikeJsonContainer(trimmed: string): boolean {
  if (trimmed.length < 2) return false;
  const first = trimmed.charCodeAt(0);
  const last = trimmed.charCodeAt(trimmed.length - 1);
  // `{...}` or `[...]` (skip empty `{}` / `[]`)
  if ((first === 0x7b && last === 0x7d) || (first === 0x5b && last === 0x5d)) {
    return trimmed.length > 2;
  }
  // JSON-encoded JSON string literal, e.g. `"{\"password\":\"secret\"}"`
  if (first === 0x22 && last === 0x22) {
    return trimmed.length >= 6;
  }
  return false;
}

/**
 * Zero-allocation check used when `raw.length > MAX_JSON_STRING_LENGTH` to avoid
 * copying multi-megabyte strings via `.trim()` just to decide whether to warn.
 */
function looksLikeJsonContainerSlice(raw: string): boolean {
  let start = 0;
  let end = raw.length - 1;
  while (start <= end && raw.charCodeAt(start) <= 0x20) start += 1;
  while (end >= start && raw.charCodeAt(end) <= 0x20) end -= 1;
  const len = end - start + 1;
  if (len < 2) return false;
  const first = raw.charCodeAt(start);
  const last = raw.charCodeAt(end);
  if ((first === 0x7b && last === 0x7d) || (first === 0x5b && last === 0x5d)) {
    return len > 2;
  }
  if (first === 0x22 && last === 0x22) {
    return len >= 6;
  }
  return false;
}

function mayContainRedactKey(raw: string, ctx: WalkContext): boolean {
  if (!ctx.canPrefilter) return true;
  // Unicode escapes (`\uXXXX`) can spell any sensitive key without literal chars.
  if (raw.includes("\\u")) return true;
  const lower = raw.toLowerCase();
  for (const key of ctx.keyList) {
    if (lower.includes(key)) return true;
  }
  return false;
}

function definePropertySafe(
  target: Record<string, JsonValue>,
  key: string,
  value: JsonValue,
): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

function trySetAttribute(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
  onReadOnly: (attrKey: string) => void,
): boolean {
  const desc = Object.getOwnPropertyDescriptor(target, key);
  if (desc) {
    if (desc.writable === false || (desc.get && !desc.set)) {
      onReadOnly(key);
      return false;
    }
  } else if (!Object.isExtensible(target)) {
    onReadOnly(key);
    return false;
  }
  try {
    target[key] = value;
    return true;
  } catch {
    onReadOnly(key);
    return false;
  }
}

function walkString(
  value: string,
  ctx: WalkContext,
  depth: number,
  jsonDepth: number,
): WalkResult {
  if (jsonDepth >= MAX_JSON_STRING_DEPTH || depth >= MAX_WALK_DEPTH) {
    return { value, changed: false };
  }
  if (value.length > MAX_JSON_STRING_LENGTH) {
    if (looksLikeJsonContainerSlice(value)) {
      diag.warn(
        `[@softprobe/tracing] Skipping JSON string redaction for payload of length ${value.length} exceeding MAX_JSON_STRING_LENGTH (${MAX_JSON_STRING_LENGTH}).`,
      );
    }
    return { value, changed: false };
  }
  const trimmed = value.trim();
  if (!looksLikeJsonContainer(trimmed) || !mayContainRedactKey(trimmed, ctx)) {
    return { value, changed: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { value, changed: false };
  }
  if (
    parsed === null ||
    (typeof parsed !== "object" && typeof parsed !== "string")
  ) {
    return { value, changed: false };
  }
  const nested = walkInternal(
    parsed as JsonValue,
    ctx,
    depth + 1,
    jsonDepth + 1,
    new Set<object>(),
  );
  // For JSON-encoded string literals (e.g. `"quoted password prose"`), keep
  // untouched when nothing inside was redacted.
  if (typeof parsed === "string" && !nested.changed) {
    return { value, changed: false };
  }
  // For JSON objects/arrays that matched `mayContainRedactKey`, always
  // canonicalize with `JSON.stringify` so duplicate keys (e.g.
  // `{"api_key":"LEAK","api_key":"[REDACTED]"}` or
  // `{"a":{"api_key":"LEAK"},"a":"safe"}`) cannot smuggle leaked values past
  // `JSON.parse`'s last-key-wins semantics.
  try {
    const serialized = JSON.stringify(nested.value);
    return { value: serialized, changed: serialized !== value };
  } catch {
    return { value, changed: false };
  }
}

function walkInternal(
  value: JsonValue,
  ctx: WalkContext,
  depth: number,
  jsonDepth: number,
  seen: Set<object>,
): WalkResult {
  if (depth >= MAX_WALK_DEPTH) {
    return { value, changed: false };
  }
  if (typeof value === "string") {
    return walkString(value, ctx, depth, jsonDepth);
  }
  if (value instanceof Date) {
    return { value, changed: false };
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      return { value: "[Circular]", changed: true };
    }
    seen.add(value);
    try {
      let changed = false;
      const out = value.map((item) => {
        const res = walkInternal(item, ctx, depth + 1, jsonDepth, seen);
        if (res.changed) changed = true;
        return res.value;
      });
      return { value: out, changed };
    } finally {
      seen.delete(value);
    }
  }
  if (value && typeof value === "object") {
    if (seen.has(value)) {
      return { value: "[Circular]", changed: true };
    }
    seen.add(value);
    try {
      const toJson = (value as unknown as { toJSON?: unknown }).toJSON;
      if (typeof toJson === "function") {
        try {
          const converted = toJson.call(value);
          if (converted !== value) {
            const res = walkInternal(
              converted as JsonValue,
              ctx,
              depth + 1,
              jsonDepth,
              seen,
            );
            return { value: res.value, changed: true };
          }
        } catch {
          // Fall through to own enumerable properties when toJSON throws.
        }
      }
      let changed = false;
      const out: Record<string, JsonValue> = {};
      for (const [key, nested] of Object.entries(value)) {
        if (ctx.keySet.has(key.toLowerCase())) {
          definePropertySafe(out, key, ctx.placeholder);
          if (nested !== ctx.placeholder) {
            changed = true;
          }
        } else if (typeof nested === "function") {
          changed = true;
        } else {
          const res = walkInternal(nested, ctx, depth + 1, jsonDepth, seen);
          definePropertySafe(out, key, res.value);
          if (res.changed) changed = true;
        }
      }
      return { value: out, changed };
    } finally {
      seen.delete(value);
    }
  }
  return { value, changed: false };
}

function isSensitiveAttributeKey(key: string, keySet: Set<string>): boolean {
  const lower = key.toLowerCase();
  if (keySet.has(lower)) return true;
  for (const prefix of SENSITIVE_ATTR_PREFIXES) {
    if (!lower.startsWith(prefix)) continue;
    const suffix = lower.slice(prefix.length);
    if (!suffix) return false;
    if (keySet.has(suffix)) return true;
    const lastDot = suffix.lastIndexOf(".");
    if (lastDot >= 0 && keySet.has(suffix.slice(lastDot + 1))) return true;
    return false;
  }
  return false;
}

function getSignatureSnapshot(
  attributes: Record<string, unknown>,
  keySignature: string,
): Map<string, unknown> {
  let bySig = redactedAttrCache.get(attributes);
  if (!bySig) {
    bySig = new Map<string, Map<string, unknown>>();
    redactedAttrCache.set(attributes, bySig);
  }
  let snapshot = bySig.get(keySignature);
  if (!snapshot) {
    snapshot = new Map<string, unknown>();
    bySig.set(keySignature, snapshot);
  }
  return snapshot;
}

function redactAttributesWithContext(
  attributes: Record<string, unknown>,
  ctx: WalkContext,
  onReadOnly: (attrKey: string) => void,
): void {
  if (ctx.keySet.size === 0) return;
  const snapshot = getSignatureSnapshot(attributes, ctx.keySignature);

  for (const [key, value] of Object.entries(attributes)) {
    if (value === undefined || value === null) continue;
    // Skip immutable primitives already redacted under this exact key signature.
    if (
      typeof value !== "object" &&
      snapshot.has(key) &&
      Object.is(snapshot.get(key), value)
    ) {
      continue;
    }

    if (isSensitiveAttributeKey(key, ctx.keySet)) {
      if (Array.isArray(value)) {
        if (value.some((item) => item !== ctx.placeholder)) {
          const redactedArr = value.map(() => ctx.placeholder);
          trySetAttribute(attributes, key, redactedArr, onReadOnly);
        }
      } else if (value !== ctx.placeholder) {
        if (trySetAttribute(attributes, key, ctx.placeholder, onReadOnly)) {
          snapshot.set(key, ctx.placeholder);
        }
      } else {
        snapshot.set(key, value);
      }
      continue;
    }

    if (typeof value === "string") {
      const res = walkString(value, ctx, 0, 0);
      if (res.changed) {
        if (trySetAttribute(attributes, key, res.value, onReadOnly)) {
          snapshot.set(key, res.value);
        }
      } else {
        snapshot.set(key, value);
      }
    } else if (Array.isArray(value)) {
      let anyChanged = false;
      const next = value.map((item) => {
        if (typeof item === "string") {
          const res = walkString(item, ctx, 0, 0);
          if (res.changed) {
            anyChanged = true;
            return res.value;
          }
        }
        return item;
      });
      if (anyChanged) {
        trySetAttribute(attributes, key, next, onReadOnly);
      }
    } else if (typeof value !== "object") {
      snapshot.set(key, value);
    }
  }
}

export function defaultRedactKeys(): string[] {
  return [...DEFAULT_REDACT_KEYS];
}

/**
 * Create a reusable redactor that precomputes the key set and caches per-span
 * attribute state to avoid redundant allocations and double-parsing across
 * span processors.
 */
export function createSpanAttributeRedactor(
  redactKeys: readonly string[] = defaultRedactKeys(),
  placeholder = "[REDACTED]",
): SpanAttributeRedactor {
  const ctx = buildWalkContext(redactKeys, placeholder);
  const isEmpty = ctx.keySet.size === 0;
  let warnedReadOnly = false;
  const onReadOnly = (key: string): void => {
    if (warnedReadOnly) return;
    warnedReadOnly = true;
    diag.warn(
      `[@softprobe/tracing] Unable to redact read-only/frozen span attribute "${key}"; span attributes object is not writable.`,
    );
  };

  const redactAttributes = (attributes: Record<string, unknown>): void => {
    if (isEmpty) return;
    redactAttributesWithContext(attributes, ctx, onReadOnly);
  };

  return {
    isEmpty,
    isSensitiveKey: (key: string) =>
      !isEmpty && isSensitiveAttributeKey(key, ctx.keySet),
    redactValue: (value: JsonValue) =>
      isEmpty
        ? value
        : walkInternal(value, ctx, 0, 0, new Set<object>()).value,
    redactAttributes,
    redactSpan: (span: SpanLikeForRedaction) => {
      if (isEmpty) return;
      if (
        span.attributes &&
        typeof span.attributes === "object" &&
        !Array.isArray(span.attributes)
      ) {
        redactAttributes(span.attributes);
      }
      if (Array.isArray(span.events)) {
        for (const event of span.events) {
          if (
            event?.attributes &&
            typeof event.attributes === "object" &&
            !Array.isArray(event.attributes)
          ) {
            redactAttributes(event.attributes);
          }
        }
      }
    },
  };
}

export function redactValue(
  value: JsonValue,
  redactKeys: readonly string[],
  placeholder = "[REDACTED]",
): JsonValue {
  if (redactKeys.length === 0) {
    return value;
  }
  const ctx = buildWalkContext(redactKeys, placeholder);
  if (ctx.keySet.size === 0) {
    return value;
  }
  return walkInternal(value, ctx, 0, 0, new Set<object>()).value;
}

/**
 * Redact sensitive keys and JSON-serialized string values inside a mutable
 * OpenTelemetry span or event attributes map in place.
 */
export function redactSpanAttributes(
  attributes: Record<string, unknown>,
  redactKeys: readonly string[] = defaultRedactKeys(),
  placeholder = "[REDACTED]",
): void {
  if (redactKeys.length === 0) return;
  const ctx = buildWalkContext(redactKeys, placeholder);
  if (ctx.keySet.size === 0) return;
  let warnedReadOnly = false;
  redactAttributesWithContext(attributes, ctx, (key) => {
    if (warnedReadOnly) return;
    warnedReadOnly = true;
    diag.warn(
      `[@softprobe/tracing] Unable to redact read-only/frozen span attribute "${key}"; span attributes object is not writable.`,
    );
  });
}

function replaceCircular(
  value: unknown,
  depth = 0,
  seen = new Set<object>(),
): unknown {
  if (depth >= MAX_WALK_DEPTH || value instanceof Date) return value;
  if (Array.isArray(value)) {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    try {
      return value.map((item) => replaceCircular(item, depth + 1, seen));
    } finally {
      seen.delete(value);
    }
  }
  if (value && typeof value === "object") {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    try {
      const toJson = (value as { toJSON?: unknown }).toJSON;
      if (typeof toJson === "function") {
        try {
          const converted = toJson.call(value);
          if (converted !== value) {
            return replaceCircular(converted, depth + 1, seen);
          }
        } catch {
          // Fall through to own enumerable properties.
        }
      }
      const out: Record<string, unknown> = {};
      for (const [key, nested] of Object.entries(value)) {
        if (typeof nested === "function") continue;
        definePropertySafe(
          out as Record<string, JsonValue>,
          key,
          replaceCircular(nested, depth + 1, seen) as JsonValue,
        );
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return value;
}

export function serializeCaptured(
  value: JsonValue | undefined,
  redactKeys: readonly string[],
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const redacted = redactValue(value, redactKeys);
  try {
    return JSON.stringify(redacted);
  } catch {
    try {
      return JSON.stringify(replaceCircular(redacted));
    } catch {
      return undefined;
    }
  }
}
