import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { isDeepStrictEqual } from "node:util";
import WebSocket from "ws";
import { CallbackEngine, type Handler, type Invocation } from "./callback.ts";
import type { Delivery, Target } from "./contract.ts";
import { decode, encode, Rejection, type Frame } from "./wire.ts";

export type Admission = Extract<Frame, { type: "ADMIT" }>["payload"];
export type Endpoint = { url: string; token: string };
export type Route = Target & { baseURL: string; client: string };
type Plan<Op extends string> = Handler<Op> & Endpoint & {
  sessionId: string;
  app: string;
  build: string;
  entryService: string;
  origin: string;
  operations: Record<string, Route>;
};
type Pending = { accept(frame: Frame): void; reject(error: Rejection): void };
type Evidence = Extract<Frame, { type: "RECEIPT" | "ENTRY_END" }>;
const exchangeMs = 10_000;
export const capabilities = ["json", "raw", "timeout", "fail"] as const;

export function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function endpoint(input: Endpoint, path: string) {
  const url = new URL(input.url);
  if (!input.token || url.username || url.password || url.search || url.hash ||
      (url.protocol !== "https:" && !(url.protocol === "http:" &&
        ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)))) {
    throw new Rejection("INVALID_FRAME", "endpoint");
  }
  return { url: new URL(path, url), headers: { authorization: "Bearer " + input.token } };
}

export async function connect<Op extends string>(input: Plan<Op>) {
  const { app, build, origin, entryService, sessionId } = input;
  const routes = structuredClone(input.operations);
  const samples = structuredClone(input.samples ?? {});
  const targets = Object.fromEntries(Object.entries(routes).map(([key, { entry, service, path }]) =>
    [key, { entry, service, path }]));
  const sampleDigests = Object.fromEntries(Object.entries(samples).map(([key, body]) => [key, digest(body)]));
  const plan = { targets, capabilities: [...capabilities], sampleDigests };
  const registration = { ...plan, app, build, planDigest: digest(plan), ttlMs: 120_000 };
  const { url, headers } = endpoint(input, "/api/ws/inject/v1");
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(url, { headers, handshakeTimeout: exchangeMs, maxPayload: 1_048_576 });
  const pending = new Map<string, Pending>();
  const reserving = new Set<string>();
  const roots = new Map<string, Admission>();
  const finished = new Map<string, Evidence["payload"]>();
  const calls = new Map<string, Omit<Delivery<Op>, "deliveredDigest">>();
  const deliveries = new Map<string, Delivery<Op>>();
  let engine: CallbackEngine<Op> | undefined;
  let failure: Rejection | undefined;
  let generation = 0;
  let expiry: NodeJS.Timeout | undefined;
  let lastSequence = 0;
  let sealed = false;
  let drained = false;
  let closing: Promise<void> | undefined;

  function invalidate(error = new Rejection("OWNER_UNREACHABLE", "socket")) {
    failure ??= error;
    clearTimeout(expiry);
    engine?.close();
    for (const exchange of pending.values()) exchange.reject(failure);
    socket.terminate();
  }

  function request(type: "REGISTER" | "ADMIT" | "SEAL" | "CLOSE", payload: Frame["payload"]): Promise<Frame> {
    if (failure) return Promise.reject(failure);
    const requestId = randomUUID();
    const envelope = { version: 1, type, sessionId, requestId, deadlineMs: Date.now() + exchangeMs, payload };
    const frame = encode((type === "REGISTER" ? envelope : { ...envelope, generation }) as Frame);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => invalidate(new Rejection("DEADLINE_EXCEEDED", type)), exchangeMs);
      function clear() { clearTimeout(timer); pending.delete(requestId); }
      pending.set(requestId, {
        accept(response) {
          if (response.deadlineMs !== envelope.deadlineMs ||
              response.type !== ({ REGISTER: "READY", ADMIT: "ACK", SEAL: "DRAINED", CLOSE: "REVOKED" })[type]) {
            throw new Rejection("ID_CONFLICT", "requestId");
          }
          clear();
          resolve(response);
        },
        reject(error) { clear(); reject(error); },
      });
      socket.send(frame);
    });
  }

  function decide(frame: Invocation, owner: CallbackEngine<Op>): Frame {
    const { traceId, operation, entry, call, requestDigest, budgetMs } = frame.payload;
    const route = routes[operation];
    const deadline = Math.min(frame.deadlineMs, Date.now() + budgetMs);
    if (!Object.hasOwn(routes, operation) || !route || route.entry !== roots.get(traceId)?.path ||
        entry.service !== entryService || entry.path !== route.entry || entry.method !== "POST" ||
        call.url !== route.baseURL + route.path || call.client !== route.client || call.method !== "POST") {
      throw new Rejection("UNADMITTED_TRACE", "payload.operation");
    }
    if (requestDigest !== digest({ entry, call })) throw new Rejection("DIGEST_MISMATCH", "payload.requestDigest");
    if (!calls.has(call.id) && (finished.has(traceId) ||
        [...calls.values()].some(c => c.operation === operation && !deliveries.has(c.callId)))) {
      throw new Rejection("ID_CONFLICT", "payload.operation");
    }
    const { decision, attempt, selectedDigest } = owner.decide(frame, Date.now());
    if (Date.now() >= deadline) throw new Rejection("DEADLINE_EXCEEDED", "handle");
    const outcome = decision.kind === "timeout" ? "timeout" : decision.kind === "fail" ? "blocked" : decision.status;
    calls.set(call.id, { traceId, sessionId, callId: call.id, selectedDigest, operation: operation as Op, attempt, outcome });
    return { ...frame, type: "DECISION", payload: { traceId, callId: call.id, decision, selectedDigest } };
  }

  function record(frame: Evidence, owner: CallbackEngine<Op>): Frame {
    const { traceId } = frame.payload;
    if (!roots.has(traceId)) throw new Rejection("UNADMITTED_TRACE", "payload.traceId");
    owner.ledger.accept(frame, Date.now());
    if (frame.type === "ENTRY_END") {
      const previous = finished.get(traceId);
      if (frame.payload.service !== entryService || frame.payload.gap || frame.payload.pending ||
          (previous && !isDeepStrictEqual(previous, frame.payload))) {
        throw new Rejection("ID_CONFLICT", "payload.traceId");
      }
      finished.set(traceId, frame.payload);
    } else {
      const { callId, selectedDigest, deliveredDigest, outcome } = frame.payload;
      const call = calls.get(callId);
      if (!call || call.traceId !== traceId || call.selectedDigest !== selectedDigest ||
          deliveredDigest !== selectedDigest || call.outcome !== outcome) {
        throw new Rejection("DIGEST_MISMATCH", "payload.deliveredDigest");
      }
      deliveries.set(callId, { ...call, deliveredDigest });
    }
    return { ...frame, type: "ACK", payload: { forType: frame.type } };
  }

  socket.on("close", () => invalidate());
  socket.on("error", () => invalidate());
  socket.on("message", (bytes, binary) => {
    let frame: Frame | undefined;
    try {
      if (failure) return;
      if (binary) throw new Rejection("INVALID_FRAME", "frame");
      frame = decode(bytes.toString());
      if (frame.sessionId !== sessionId || (generation && frame.generation !== generation)) {
        throw new Rejection("STALE_OWNER", "sessionId");
      }
      if (frame.deadlineMs <= Date.now()) throw new Rejection("DEADLINE_EXCEEDED", "deadlineMs");
      if (frame.type === "ERROR") throw new Rejection(frame.payload.code, frame.payload.path);
      const wait = pending.get(frame.requestId);
      if (wait) return wait.accept(frame);
      if (!engine || drained) throw new Rejection("STALE_OWNER", "generation");
      if (frame.type === "DECIDE") socket.send(encode(decide(frame, engine)));
      else if (frame.type === "RECEIPT" || frame.type === "ENTRY_END") socket.send(encode(record(frame, engine)));
      else throw new Rejection("INVALID_FRAME", "type");
    } catch (cause) {
      const error = cause instanceof Rejection ? cause : new Rejection("INVALID_FRAME", "frame");
      if (frame && generation && frame.type !== "ERROR" && socket.readyState === WebSocket.OPEN) {
        socket.send(encode({ ...frame, type: "ERROR", sessionId, generation,
          payload: { code: error.code, path: "frame" } }));
      }
      invalidate(error);
    }
  });

  try {
    await once(socket, "open");
    const ready = await request("REGISTER", registration);
    if (ready.type !== "READY" || !isDeepStrictEqual(ready.payload.targets, targets)) {
      throw new Rejection("STALE_OWNER", "payload.targets");
    }
    generation = ready.generation;
    expiry = setTimeout(() => invalidate(new Rejection("DEADLINE_EXCEEDED", "ttlMs")), registration.ttlMs);
    engine = new CallbackEngine(sessionId, generation, { handle: input.handle, samples });
  } catch (error) {
    invalidate(error instanceof Rejection ? error : undefined);
    throw failure;
  }

  async function admit(root: Admission) {
    if (sealed || closing || root.origin !== origin || root.method !== "POST" || roots.has(root.traceId) ||
        reserving.has(root.traceId) ||
        !Object.values(routes).some(route => route.entry === root.path)) {
      throw new Rejection("UNADMITTED_TRACE", "payload.traceId");
    }
    const saved = structuredClone(root);
    reserving.add(saved.traceId);
    const ack = await request("ADMIT", saved);
    if (ack.type !== "ACK" || ack.payload.forType !== "ADMIT" || ack.payload.sequence !== ++lastSequence) {
      invalidate(new Rejection("ID_CONFLICT", "payload.sequence"));
      throw failure;
    }
    reserving.delete(saved.traceId);
    roots.set(saved.traceId, saved);
    return ack.payload;
  }

  async function seal() {
    if (sealed || closing || reserving.size) throw new Rejection("STALE_OWNER", "sessionId");
    sealed = true;
    const response = await request("SEAL", { lastSequence });
    drained = true;
    if (response.type !== "DRAINED" || roots.size !== finished.size || calls.size !== deliveries.size) {
      return "INVALID" as const;
    }
    return response.payload.verdict;
  }

  function close() {
    return closing ??= (async () => {
      try { if (!failure) await request("CLOSE", {}); }
      finally { invalidate(); }
    })();
  }

  function history() {
    return Array.from(calls.keys()).flatMap(id => {
      const item = deliveries.get(id);
      return item ? [{ ...item }] : [];
    });
  }

  return { sessionId, origin, admit, seal, close, history };
}
