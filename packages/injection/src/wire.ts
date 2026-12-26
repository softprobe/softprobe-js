import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Call, Context, Decision, Json } from "./contract.ts";

const codes = [
  "UNSUPPORTED_VERSION", "INVALID_FRAME", "STALE_OWNER", "OWNER_UNREACHABLE", "ID_CONFLICT",
  "DEADLINE_EXCEEDED", "DIGEST_MISMATCH", "UNADMITTED_TRACE", "HANDLER_ERROR",
] as const;
type Code = typeof codes[number];

export class Rejection extends Error {
  readonly code: Code;
  readonly path: string;
  constructor(code: Code, path: string) {
    super(`${code} at ${path}`);
    this.code = code;
    this.path = path;
  }
}

function invalid(path: string): never {
  throw new Rejection("INVALID_FRAME", path);
}

function read(text: string, path: string): unknown {
  try { return JSON.parse(text); }
  catch { return invalid(path); }
}

type Check<T> = (value: unknown, path: string) => T;
type Fields = Record<string, Check<unknown>>;
type Checked<S extends Fields> = { [K in keyof S]: ReturnType<S[K]> };

function object(value: unknown, path: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) invalid(path);
  return value as Record<string, unknown>;
}

function shape<S extends Fields>(fields: S): Check<Checked<S>> {
  return (value, path) => {
    const obj = object(value, path);
    const prefix = path ? path + "." : "";
    for (const [key, check] of Object.entries(fields)) {
      if (!Object.hasOwn(obj, key)) invalid(prefix + key);
      check(obj[key], prefix + key);
    }
    for (const key of Object.keys(obj)) if (!Object.hasOwn(fields, key)) invalid(prefix + key);
    return obj as Checked<S>;
  };
}

function text(pattern: RegExp): Check<string> {
  return (v, path) => typeof v === "string" && pattern.test(v) ? v : invalid(path);
}

function oneOf<const T extends readonly string[]>(...choices: T): Check<T[number]> {
  return (v, path) => typeof v === "string" && choices.includes(v) ? v : invalid(path);
}

function integer(min: number, max = Number.MAX_SAFE_INTEGER): Check<number> {
  return (v, path) => typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max ? v : invalid(path);
}

function list<T>(check: Check<T>): Check<T[]> {
  return (v, path) => {
    if (!Array.isArray(v)) invalid(path);
    return v.map((item, index) => check(item, path + "." + index));
  };
}

function dictionary<T>(check: Check<T>): Check<Record<string, T>> {
  return (v, path) => {
    const obj = object(v, path);
    for (const [key, item] of Object.entries(obj)) {
      name(key, path);
      check(item, path + "." + key);
    }
    return obj as Record<string, T>;
  };
}

const name = text(/^[A-Za-z0-9_.:-]{1,128}$/);
const digest = text(/^[0-9a-f]{64}$/);
const span = text(/^(?!0{16}$)[0-9a-f]{16}$/);
const traceId = text(/^(?!0{32}$)[0-9a-f]{32}$/);
const route = text(/^\/[^?#\s\\]*$/);
const method = text(/^[A-Z]+$/);
const status = integer(100, 599);
const media = text(/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/);
const strings = dictionary(text(/^[^\r\n]*$/));
const headers: Check<Record<string, string>> = (v, path) => {
  const obj = strings(v, path);
  for (const key of Object.keys(obj)) {
    if (!["accept", "content-type", "accept-language"].includes(key)) invalid(path + "." + key);
  }
  return obj;
};

function url(origin: boolean): Check<string> {
  return (v, path) => {
    if (typeof v !== "string" || !/^https?:\/\/[^/?#@\s\\]+(?:\/[^?#\s\\]*)?$/.test(v)) invalid(path);
    if (!URL.canParse(v) || (origin && v.indexOf("/", v.indexOf("//") + 2) !== -1)) invalid(path);
    return v;
  };
}

const target = shape({ entry: route, service: name, path: route });
const targets = (v: unknown, path: string) => {
  const map = dictionary(target)(v, path);
  if (Object.keys(map).length === 0) invalid(path);
  return map;
};
const callFields = {
  id: name, spanId: span, client: name, method, url: url(false), headers, present: list(name),
  bodyState: oneOf("json", "absent", "unsupported", "truncated", "redacted"),
};

function call(v: unknown, path: string): Omit<Call, "json"> & { json?: unknown } {
  const state = callFields.bodyState(object(v, path).bodyState, path + ".bodyState");
  return state === "json"
    ? shape({ ...callFields, json: (body: unknown) => body })(v, path)
    : shape(callFields)(v, path);
}

type WireDecision = Exclude<Decision, { kind: "json" }> | { kind: "json"; status: number; body: string };

function decision(v: unknown, path: string): WireDecision {
  const kind = object(v, path).kind;
  const body = text(/^[\s\S]*$/);
  switch (kind) {
    case "json": {
      const json = shape({ kind: oneOf(kind), status, body })(v, path);
      read(json.body, path + ".body");
      return json;
    }
    case "raw": return shape({ kind: oneOf(kind), status, body, mediaType: media })(v, path);
    case "timeout": return shape({ kind: oneOf(kind), phase: oneOf("read") })(v, path);
    case "fail": return shape({ kind: oneOf(kind), reason: text(/^[^\r\n]{1,512}$/) })(v, path);
    default: return invalid(path + ".kind");
  }
}

export function decisionDigest(d: WireDecision): string {
  const material = d.kind === "timeout" ? "timeout\nread"
    : d.kind === "fail" ? "fail\n" + d.reason
    : `http\n${d.status}\n${d.kind === "json" ? "application/json" : d.mediaType}\n${d.body}`;
  return createHash("sha256").update(material).digest("hex");
}

function serialize(body: Json): string {
  const path = "payload.decision.body";
  try {
    const encoded = JSON.stringify(body);
    if (!isDeepStrictEqual(body, JSON.parse(encoded))) invalid(path);
    return encoded;
  } catch { return invalid(path); }
}

/** Convert the handler result into immutable response bytes before crossing the relay. */
export function select(result: Decision) {
  const path = "payload.decision";
  const input = object(result, path);
  const d = decision(input.kind === "json" ? { ...input, body: serialize(input.body as Json) } : input, path);
  return { decision: d, selectedDigest: decisionDigest(d) };
}

const payloads = {
  REGISTER: shape({
    app: name, build: name, targets, capabilities: list(oneOf("json", "raw", "timeout", "fail")),
    planDigest: digest, sampleDigests: dictionary(digest), ttlMs: integer(1),
  }),
  READY: shape({ targets }),
  ADMIT: shape({ traceId, parentSpanId: span, origin: url(true), method, path: route }),
  DECIDE: shape({
    traceId, operation: name, requestDigest: digest, budgetMs: integer(1),
    entry: shape({ service: name, method, path: route, query: strings, headers }), call,
  }),
  DECISION: shape({ traceId, callId: name, decision, selectedDigest: digest }),
  RECEIPT: shape({
    traceId, callId: name, selectedDigest: digest,
    outcome: (v, path) => typeof v === "number" ? status(v, path) : oneOf("timeout", "blocked", "error")(v, path),
    deliveredDigest: (v, path) => v === null ? null : digest(v, path),
  }),
  ENTRY_END: shape({
    traceId, service: name, spanId: span, pending: integer(0),
    gap: (v, path) => typeof v === "boolean" ? v : invalid(path),
  }),
  ACK: (v: unknown, path: string) => object(v, path).forType === "ADMIT"
    ? shape({ forType: oneOf("ADMIT"), sequence: integer(1) })(v, path)
    : shape({ forType: oneOf("RECEIPT", "ENTRY_END") })(v, path),
  SEAL: shape({ lastSequence: integer(0) }),
  DRAINED: shape({ verdict: oneOf("COMPLETE", "FAIL", "INVALID") }),
  CLOSE: shape({}),
  REVOKED: shape({}),
  ERROR: shape({ code: oneOf(...codes), path: text(/^[A-Za-z0-9_.:$-]{1,256}$/) }),
};

type Type = keyof typeof payloads;
export type Frame = {
  [K in Type]: {
    version: 1;
    type: K;
    requestId: string;
    sessionId: string;
    deadlineMs: number;
    payload: ReturnType<typeof payloads[K]>;
  } & (K extends "REGISTER" ? { generation?: never } : { generation: number })
}[Type];

/** Project an already admitted, validated invocation into a handler-local context. */
export function contextFor(
  frame: Extract<Frame, { type: "DECIDE" }>,
  attempt: number,
  samples: Readonly<Record<string, Json>> = {},
): Context<string> {
  integer(1)(attempt, "attempt");
  const { traceId, operation, entry, call } = structuredClone(frame.payload);
  return {
    sessionId: frame.sessionId, traceId, operation, attempt, entry,
    call: { ...call, json: "json" in call ? call.json : undefined },
    sample(name) {
      if (!Object.hasOwn(samples, name)) throw new Rejection("HANDLER_ERROR", "sample");
      return structuredClone(samples[name]!);
    },
    reply: (status, body) => ({ kind: "json", status, body }),
    raw: (status, body, mediaType) => ({ kind: "raw", status, body, mediaType }),
    timeout: phase => ({ kind: "timeout", phase }),
    fail: reason => ({ kind: "fail", reason }),
  };
}

export function decode(message: string): Frame {
  if (Buffer.byteLength(message) > 1_048_576) invalid("$");
  const raw = object(read(message, "$"), "$");
  if (raw.version !== 1) throw new Rejection("UNSUPPORTED_VERSION", "version");
  if (typeof raw.type !== "string" || !Object.hasOwn(payloads, raw.type)) invalid("type");
  const common = {
    version: integer(1, 1), type: name, requestId: name, deadlineMs: integer(1),
    sessionId: text(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/),
    payload: payloads[raw.type as Type],
  };
  const frame = shape(raw.type === "REGISTER" ? common : { ...common, generation: integer(1) })(raw, "") as Frame;
  if (frame.type === "DECISION" && decisionDigest(frame.payload.decision) !== frame.payload.selectedDigest) {
    throw new Rejection("DIGEST_MISMATCH", "payload.selectedDigest");
  }
  if (frame.type === "RECEIPT" && (frame.payload.outcome === "error") !== (frame.payload.deliveredDigest === null)) {
    invalid("payload.deliveredDigest");
  }
  return frame;
}

export function encode(frame: Frame): string {
  const encoded = JSON.stringify(frame);
  decode(encoded);
  return encoded;
}

/** One instance per authenticated socket generation. Never share across sessions. */
export class RequestLedger {
  private readonly sessionId: string;
  private readonly generation: number;
  private readonly requests = new Map<string, Frame>();
  private readonly calls = new Map<string, unknown>();
  private closed = false;

  constructor(sessionId: string, generation: number) {
    this.sessionId = sessionId;
    this.generation = generation;
  }

  accept(frame: Frame, nowMs: number): "new" | "duplicate" {
    if (!["ADMIT", "DECIDE", "RECEIPT", "ENTRY_END", "SEAL", "CLOSE"].includes(frame.type)) invalid("type");
    if (this.closed) throw new Rejection("OWNER_UNREACHABLE", "sessionId");
    if (this.sessionId !== frame.sessionId) throw new Rejection("STALE_OWNER", "sessionId");
    if (this.generation !== frame.generation) throw new Rejection("STALE_OWNER", "generation");
    if (frame.deadlineMs <= nowMs) throw new Rejection("DEADLINE_EXCEEDED", "deadlineMs");

    const previous = this.requests.get(frame.requestId);
    if (previous) {
      if (!isDeepStrictEqual(previous, frame)) throw new Rejection("ID_CONFLICT", "requestId");
      return "duplicate";
    }
    let duplicate = false;
    if (frame.type === "DECIDE" || frame.type === "RECEIPT") {
      const id = frame.type === "DECIDE" ? frame.payload.call.id : frame.payload.callId;
      const key = frame.type + ":" + id;
      const facts = structuredClone(frame.payload);
      if ("budgetMs" in facts) Reflect.deleteProperty(facts, "budgetMs");
      duplicate = this.calls.has(key);
      if (duplicate && !isDeepStrictEqual(this.calls.get(key), facts)) {
        throw new Rejection("ID_CONFLICT", frame.type === "DECIDE" ? "payload.call.id" : "payload.callId");
      }
      if (!duplicate) this.calls.set(key, facts);
    }
    this.requests.set(frame.requestId, structuredClone(frame));
    return duplicate ? "duplicate" : "new";
  }

  close(): void {
    this.closed = true;
    this.requests.clear();
    this.calls.clear();
  }
}
