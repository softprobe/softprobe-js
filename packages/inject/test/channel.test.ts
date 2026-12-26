import { fork } from "node:child_process";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { WebSocketServer, type WebSocket } from "ws";
import { connect, digest } from "../src/channel.ts";
import { decode, encode, type Frame } from "../src/wire.ts";
import { invocation } from "./invocation.ts";

async function fixture(t: test.TestContext) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  t.after(() => { for (const peer of server.clients) peer.terminate(); server.close(); });
  await once(server, "listening");
  const addr = server.address();
  assert(addr && typeof addr === "object");
  const { port } = addr;
  const peers = new Map<string, WebSocket>();
  const requests: Frame[] = [];
  let received = 0;
  server.on("connection", (socket, request) => {
    assert.equal(request.url, "/api/ws/inject/v1");
    assert.equal(request.headers.authorization, "Bearer driver");
    socket.on("message", bytes => {
      const msg = decode(bytes.toString());
      requests.push(msg);
      const reply = { ...msg, generation: 7 };
      if (msg.type === "REGISTER") {
        peers.set(msg.sessionId, socket);
        assert.equal(msg.payload.sampleDigests.fare, digest({ total: 100 }));
        socket.send(encode({ ...reply, type: "READY", payload: { targets: msg.payload.targets } }));
      } else if (msg.type === "ADMIT") {
        socket.send(encode({ ...reply, type: "ACK", payload: { forType: "ADMIT", sequence: 1 } }));
      } else if (msg.type === "SEAL") {
        socket.send(encode({ ...reply, type: "DRAINED", payload: { verdict: "COMPLETE" } }));
      } else if (msg.type === "CLOSE") {
        socket.send(encode({ ...reply, type: "REVOKED", payload: {} }));
      }
    });
  });

  async function session(status: number) {
    const sessionId = randomUUID();
    const channel = await connect({
      url: "http://127.0.0.1:" + port, token: "driver", app: "ota", build: "classic",
      entryService: "ota", origin: "https://app.test", sessionId,
      operations: { search: { entry: "/search", service: "airline", path: "/offers",
        client: "resttemplate", baseURL: "https://example.org" } },
      samples: { fare: { total: 100 } },
      handle(ctx) { received++; return ctx.reply(status, ctx.sample("fare")); },
    });
    const peer = peers.get(sessionId)!;
    const decide = invocation();
    decide.sessionId = sessionId;
    decide.deadlineMs = Date.now() + 10000;
    const { entry, call, traceId } = decide.payload;
    decide.payload.requestDigest = digest({ entry, call });
    await channel.admit({ traceId, parentSpanId: "2".repeat(16), origin: "https://app.test",
      method: "POST", path: "/search" });
    async function send(frame: Frame) {
      const next = once(peer, "message");
      peer.send(encode(frame));
      return decode((await next)[0].toString());
    }
    return { channel, send, decide, peer, sessionId };
  }
  return { session, count: () => received, requests, peers, port };
}

test("separate workers can share a trace without sharing decisions, retries or receipts", async t => {
  const { session, count } = await fixture(t);
  await Promise.all([200, 401].map(async status => {
    const { channel, decide, send, sessionId } = await session(status);
    const first = await send(decide);
    assert(first.type === "DECISION" && first.payload.decision.kind === "json");
    assert.equal(first.payload.decision.status, status);
    for (let i = 0; i < 10; i++) {
      const retry = await send({ ...decide, requestId: "retry-" + i });
      assert.deepEqual(retry.payload, first.payload);
    }
    const { selectedDigest, traceId, callId } = first.payload;
    const receipt = { ...decide, type: "RECEIPT", requestId: "receipt",
      payload: { traceId, callId, selectedDigest, deliveredDigest: selectedDigest, outcome: status } } as const;
    assert.equal((await send(receipt)).type, "ACK");
    assert.equal((await send(receipt)).type, "ACK");
    assert.equal((await send({ ...decide, type: "ENTRY_END", requestId: "end",
      payload: { traceId, service: "ota", spanId: "4".repeat(16), gap: false, pending: 0 } })).type, "ACK");
    assert.equal(await channel.seal(), "COMPLETE");
    await channel.close();
    await channel.close();
    assert.deepEqual(channel.history(), [{ traceId, sessionId, callId, selectedDigest,
      deliveredDigest: selectedDigest, operation: "search", outcome: status, attempt: 1 }]);
  }));
  assert.equal(count(), 2);
});

test("a positive relay verdict cannot conceal lost native or entry receipts", async t => {
  const { session } = await fixture(t);
  const { channel, send, decide } = await session(200);
  await send(decide);
  assert.equal(await channel.seal(), "INVALID");
  await channel.close();
});

test("stale bindings and changed calls never invoke user code", async t => {
  const { session, count } = await fixture(t);
  for (const change of ["trace", "generation", "path", "session", "digest"]) {
    const { channel, send, decide } = await session(200);
    if (change === "trace") decide.payload.traceId = "a".repeat(32);
    if (change === "generation") decide.generation++;
    if (change === "path") decide.payload.call.url += "/bad";
    if (change === "session") decide.sessionId = randomUUID();
    if (change === "digest") decide.payload.requestDigest = "5".repeat(64);
    assert.equal((await send(decide)).type, "ERROR");
    await assert.rejects(channel.seal());
    await channel.close();
  }
  assert.equal(count(), 0);
});

test("socket loss invalidates the owner and cannot trigger the handler", async t => {
  const { session, count } = await fixture(t);
  const { channel, peer } = await session(200);
  peer.terminate();
  await assert.rejects(channel.seal(), { code: "OWNER_UNREACHABLE" });
  await channel.close();
  assert.equal(count(), 0);
});

test("killing an owner never hands its calls to a different process", { timeout: 10_000 }, async t => {
  const { peers, port } = await fixture(t);
  const workers = await Promise.all([200, 401].map(async status => {
    const sessionId = randomUUID();
    const worker = fork(new URL("./channel-worker.ts", import.meta.url),
      ["http://127.0.0.1:" + port, sessionId, String(status)], { execArgv: [] });
    t.after(() => { worker.kill(); });
    await once(worker, "message");
    const peer = peers.get(sessionId)!;
    const frame = invocation();
    const { entry, call } = frame.payload;
    frame.payload.requestDigest = digest({ entry, call });
    frame.sessionId = sessionId;
    frame.deadlineMs = Date.now() + 5000;
    async function deliver() {
      const next = once(peer, "message");
      peer.send(encode(frame));
      const reply = decode((await next)[0].toString());
      assert(reply.type === "DECISION" && reply.payload.decision.kind === "json");
      assert.equal(reply.payload.decision.status, status);
      assert.deepEqual(JSON.parse(reply.payload.decision.body), { pid: worker.pid, attempt: 1 });
    }
    await deliver();
    return { worker, peer, deliver };
  }));
  const [a, b] = workers;
  assert(a && b);
  const lost = once(a.peer, "close");
  a.worker.kill("SIGKILL");
  await lost;
  await b.deliver();
  const exit = once(b.worker, "exit");
  b.worker.send("stop");
  assert.equal((await exit)[0], 0);
});

test("an unresolved delivery blocks the next attempt and conflicting evidence invalidates", async t => {
  const { session, count } = await fixture(t);
  for (const conflict of ["concurrent", "digest", "terminal gap", "duplicate"]) {
    const { channel, send, decide } = await session(200);
    const first = await send(decide);
    assert(first.type === "DECISION");
    const { traceId, callId, selectedDigest } = first.payload;
    const competing = structuredClone(decide);
    competing.payload.call.id = "new";
    competing.requestId = "next";
    competing.payload.requestDigest = digest({ entry: competing.payload.entry, call: competing.payload.call });
    const receipt = { ...decide, requestId: "native", type: "RECEIPT", payload: {
      traceId, callId, selectedDigest, deliveredDigest: selectedDigest, outcome: 200,
    } } as const;
    if (conflict === "duplicate") assert.equal((await send(receipt)).type, "ACK");
    const reply = await send(conflict === "concurrent" ? competing :
      conflict === "terminal gap" ? { ...decide, type: "ENTRY_END", requestId: "end",
        payload: { traceId, service: "ota", spanId: "4".repeat(16), pending: 0, gap: true } } :
        { ...receipt, payload: { ...receipt.payload, deliveredDigest: "5".repeat(64) } });
    assert.equal(reply.type, "ERROR");
    await assert.rejects(channel.seal());
    await channel.close();
  }
  assert.equal(count(), 4);
});
