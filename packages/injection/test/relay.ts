import { once } from "node:events";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { WebSocketServer, type WebSocket } from "ws";
import { digest } from "../src/channel.ts";
import { decode, encode, type Frame } from "../src/wire.ts";
import { invocation } from "./invocation.ts";

export async function relay(t?: Pick<TestContext, "after">) {
  const app = createServer();
  const ws = new WebSocketServer({ server: app, path: "/api/ws/inject/v1" });
  await new Promise<void>(resolve => app.listen(0, "127.0.0.1", resolve));
  const address = app.address();
  if (!address || typeof address !== "object") throw new Error("No listener");
  const baseURL = "http://127.0.0.1:" + address.port;
  const endpoint = { url: baseURL, token: String(randomUUID()) };
  const target = { entry: "/pay", service: "payment", path: "/authorize" };
  const notification = { entry: "/pay", service: "mail", path: "/notify" };
  const fields = ["origin"];
  const capabilities = ["json", "raw", "timeout", "fail"];
  const client = "resttemplate";
  const operations = [
    { operation: "authorize", ...target, fields, capabilities, client, baseURL, samples: ["pinned"] },
    { operation: "ticketed", ...notification, fields, capabilities, client, baseURL, samples: [] },
  ];
  const catalog = { app: "travel-ota", build: "classic", origin: baseURL, entryService: "ota", operations };
  const peers = new Map<string, WebSocket>();
  const requests: Frame[] = [];
  const traces = new Map<string, { method: string; url: string; status: number }[]>();
  const waiting: Array<() => void> = [];
  const controls = {
    requirePair: false,
    omitReceipt: false, loseRevoke: false, extraMail: false, sample: { total: 101 },
    sampleDigest: digest({ total: 101 }), sampleGets: 0, inspectGets: 0,
  };
  ws.on("connection", (socket, request) => {
    if (request.headers.authorization !== "Bearer " + endpoint.token) return socket.terminate();
    socket.on("message", data => {
      const frame = decode(data.toString());
      requests.push(frame);
      const reply = { ...frame, generation: 7 };
      if (frame.type === "REGISTER") {
        peers.set(frame.sessionId, socket);
        const ready = () => socket.send(encode({ ...reply, type: "READY", payload: { targets: frame.payload.targets } }));
        if (!controls.requirePair) return ready();
        waiting.push(ready);
        if (waiting.length === 2) {
          controls.requirePair = false;
          for (const release of waiting.splice(0)) release();
        }
      } else if (frame.type === "SEAL") {
        socket.send(encode({ ...reply, type: "DRAINED", payload: { verdict: "COMPLETE" } }));
      } else if (frame.type === "CLOSE") {
        if (controls.loseRevoke) return socket.terminate();
        socket.send(encode({ ...reply, type: "REVOKED", payload: {} }));
      }
    });
  });

  async function submit(sessionId: string, traceId: string, replayId: string) {
    const peer = peers.get(sessionId);
    if (!peer) throw new Error("Missing peer");
    async function send(frame: Frame) {
      const next = once(peer!, "message", { signal: AbortSignal.timeout(3_000) });
      peer!.send(encode(frame));
      return decode((await next)[0].toString());
    }
    const frame = invocation(randomUUID());
    frame.sessionId = sessionId;
    frame.deadlineMs = Date.now() + 10_000;
    frame.payload.traceId = traceId;
    frame.payload.replayId = replayId;
    frame.payload.entry.path = target.entry;
    let status = 500;
    for (const op of operations.slice(0, controls.extraMail ? 2 : 1)) {
      const { entry, call } = frame.payload;
      call.id = randomUUID();
      call.url = op.baseURL + op.path;
      frame.payload.operation = op.operation;
      frame.payload.requestDigest = digest({ entry, call });
      const first = await send({ ...frame, requestId: randomUUID() });
      const retry = await send({ ...frame, requestId: randomUUID() });
      if (first.type !== "DECISION" || retry.type !== "DECISION" ||
          first.payload.selectedDigest !== retry.payload.selectedDigest) throw new Error("Expected cached decision");
      const { callId, selectedDigest, decision } = first.payload;
      const outcome = decision.kind === "fail" ? "blocked" : decision.kind === "timeout" ? "timeout" : decision.status;
      if (typeof outcome === "number") {
        if (op.operation === "authorize") status = outcome;
        const calls = traces.get(traceId) ?? [];
        calls.push({ method: "POST", url: call.url, status: outcome });
        traces.set(traceId, calls);
      }
      if (!controls.omitReceipt) {
        const ack = await send({ ...frame, type: "RECEIPT", requestId: randomUUID(),
          payload: { traceId, replayId, callId, outcome, selectedDigest, deliveredDigest: selectedDigest } });
        if (ack.type !== "ACK") throw new Error("Receipt rejected");
      }
    }
    await send({ ...frame, type: "ENTRY_END", requestId: randomUUID(),
      payload: { traceId, replayId, service: "ota", spanId: "a".repeat(16), pending: 0, gap: false } });
    return status;
  }

  app.on("request", async (request, response) => {
    const { url, headers } = request;
    if (url === "/") {
      response.setHeader("content-type", "text/html");
      return response.end(`<button>Pay</button><output></output>
        <script>document.querySelector("button").onclick = async () => {
          const response = await fetch("/pay", { method: "POST" });
          const result = await response.json();
          document.querySelector("output").textContent = result.status === 402 ? "Declined" : "Accepted";
        };</script>`);
    }
    response.setHeader("content-type", "application/json");
    if (url === target.entry) {
      const sessionId = /sp\.session\.id=([^,;]+)/.exec(String(headers.baggage))?.[1];
      const traceId = String(headers.traceparent).split("-")[1];
      const replay = /^sp=mode:replay;tid:([a-f0-9]{32});rid:([a-f0-9]{32})(,|$)/.exec(String(headers.tracestate));
      if (!sessionId || !traceId || !replay?.[2] || replay[1] !== traceId) return response.writeHead(403).end("{}");
      try {
        const status = await submit(sessionId, traceId, replay[2]);
        response.end(JSON.stringify({ status, traceId, sessionId }));
      } catch { response.writeHead(500).end("{}"); }
      return;
    }
    if (headers.authorization !== "Bearer " + endpoint.token) return response.writeHead(403).end("{}");
    const traceId = /^\/api\/traces\/([0-9a-f]{32})\/outbound-http\?/.exec(url ?? "")?.[1];
    if (traceId && traces.has(traceId)) {
      return response.end(JSON.stringify({ body: {
        state: "ingested", traceId,
        serverEntry: { method: "POST", path: target.entry, serviceName: "ota", status: 200 },
        outboundHttp: traces.get(traceId),
      } }));
    }
    if (url === "/api/inject/v1/inspect") {
      controls.inspectGets++;
      return response.end(JSON.stringify(catalog));
    }
    if (url === "/api/inject/v1/samples/pinned") {
      controls.sampleGets++;
      return response.end(JSON.stringify({ body: controls.sample, digest: controls.sampleDigest }));
    }
    response.writeHead(404).end("{}");
  });
  function close() {
    for (const peer of ws.clients) peer.terminate();
    ws.close();
    app.close();
    app.closeAllConnections();
  }
  t?.after(close);
  return { baseURL, target, notification, controls, requests, operations, catalog, peers, endpoint, submit, close };
}
