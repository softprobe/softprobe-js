import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "@playwright/test";
import { afterAll, beforeAll, expect, test } from "vitest";
import { bindPlaywrightAttempt, createPlaywrightTraceScope, type RootAdmission } from "../../src/playwright.js";

const hits: IncomingHttpHeaders[] = [];
const foreign: IncomingHttpHeaders[] = [];
const external = createServer((req, res) => {
  foreign.push(req.headers);
  res.end("external");
});
const path = "/api/flights/search";
const change = "/api/flights/change";
let origin: string;
let other: string;
let browser: Browser;
const server = createServer((req, res) => {
  if (req.url === "/") {
    res.setHeader("content-type", "text/html");
    res.end("<html></html>");
    return;
  }
  if (req.method === "POST") hits.push(req.headers);
  if (req.url === path + "?redirect") res.writeHead(307, { location: other + path });
  res.end("ok");
});

async function listen(s: typeof server) {
  await new Promise<void>(resolve => s.listen(0, "127.0.0.1", resolve));
  return "http://127.0.0.1:" + (s.address() as AddressInfo).port;
}
beforeAll(async () => {
  origin = await listen(server);
  other = await listen(external);
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
  server.close();
  external.close();
});

function registration() {
  const roots: RootAdmission[] = [];
  let closed = 0;
  return {
    roots, get closed() { return closed; },
    async register(sessionId: string) {
      return {
        sessionId, origin,
        async admit(root: RootAdmission) {
          roots.push(root);
          return { forType: "ADMIT" as const, sequence: roots.length };
        },
        async close() { closed++; },
      };
    },
  };
}

test("X01, X03 and P15 share the trace ledger but isolate simultaneous contexts and retries", async () => {
  hits.length = 0;
  const a = await browser.newContext({ serviceWorkers: "block" });
  const b = await browser.newContext({ serviceWorkers: "block" });
  const page = await a.newPage();
  await page.goto(origin);
  const left = registration();
  const right = registration();
  const trace = await createPlaywrightTraceScope(a, { baseUrl: origin });
  const start = () => bindPlaywrightAttempt(a, { baseURL: origin, paths: [path, change], register: left.register });
  const first = await start();
  const second = await bindPlaywrightAttempt(b, { baseURL: origin, paths: [path], register: right.register });
  await expect(start()).rejects.toThrow();
  expect(first.sessionId).not.toEqual(second.sessionId);
  await Promise.all([
    page.evaluate(p => fetch(p, { method: "POST", headers: { baggage: "color=blue", tracestate: "acme=1" } }).then(r => r.text()), path),
    first.post(change, { bookingId: "same" }),
    second.post(path, { bookingId: "same" }),
    fetch(origin + path, { method: "POST" }),
  ]);
  await first.post(change, { bookingId: "same" });
  expect(new Set([...left.roots, ...right.roots].map(r => r.traceId)).size).toEqual(4);
  expect(hits.filter(h => h.baggage === undefined)).toHaveLength(1);
  expect(hits.find(h => !h.baggage)?.["x-sp-inject-entry"]).toBeUndefined();
  for (const [owner, roots] of [[first, left.roots], [second, right.roots]] as const) {
    for (const r of roots) {
      const received = hits.find(h => h.traceparent === `00-${r.traceId}-${r.parentSpanId}-01`);
      expect(received?.["x-sp-inject-entry"]).toBe("1");
      expect(received?.baggage).toContain("sp.session.id=" + owner.sessionId);
      expect(r.origin).toBe(origin);
      expect(r.method).toBe("POST");
    }
  }
  expect(hits.find(h => h.tracestate === "acme=1")?.baggage).toBe("color=blue,sp.session.id=" + first.sessionId);
  await first.stop();
  await first.stop();
  expect(left.closed).toBe(1);
  await expect(first.post(path, {})).rejects.toThrow();
  await page.evaluate(p => fetch(p, { method: "POST" }), path);
  expect(hits.at(-1)?.baggage).toBeUndefined();
  expect(hits.at(-1)?.["x-sp-inject-entry"]).toBeUndefined();
  const rebound = await start();
  expect(rebound.sessionId).not.toBe(first.sessionId);
  await rebound.stop();
  await second.stop();
  await trace.dispose();
  await a.close();
  await b.close();
});

test("X02 rejects copied keys, conflicting context, foreign destinations and redirects before leakage", async () => {
  hits.length = 0;
  const context = await browser.newContext({ serviceWorkers: "block" });
  const page = await context.newPage();
  await page.goto(origin);
  const owner = registration();
  const attempt = await bindPlaywrightAttempt(context, { baseURL: origin, paths: [path], register: owner.register });
  for (const headers of [
    { baggage: "sp.session.id=a,%73p.session.id=b" },
    { baggage: "sp.session%2eid=" + attempt.sessionId },
    { traceparent: "00-" + "a".repeat(32) + "-" + "b".repeat(16) + "-01" },
    { tracestate: "sp=tid:abc" },
    { "sp-schedule-replay": "true" },
    { "x-sp-replay-sig": "other" },
    { "x-sp-inject-entry": "1" },
    { "x-session-id": "other" },
    { "sp-session-id": "other" },
  ]) {
    const outcome = await page.evaluate(({ p, h }) =>
      fetch(p, { method: "POST", headers: h }).then(() => "sent", () => "blocked"), { p: path, h: headers });
    expect(outcome).toBe("blocked");
  }
  await expect(attempt.post(other + path, {})).rejects.toThrow();
  await expect(attempt.post("//other.test" + path, {})).rejects.toThrow();
  await expect(attempt.post("/other", {})).rejects.toThrow();
  expect(owner.roots).toHaveLength(0);
  expect(hits).toHaveLength(0);
  await expect(attempt.post(path + "?redirect", {})).rejects.toThrow();
  const result = await page.evaluate(p => fetch(p, { method: "POST" }).then(() => "sent", () => "blocked"), path + "?redirect");
  expect(result).toBe("blocked");
  expect(foreign).toHaveLength(0);
  await page.evaluate(url => fetch(url, { method: "POST", mode: "no-cors" }).then(() => true), other + path);
  expect(foreign).toHaveLength(1);
  expect(foreign[0]?.baggage).toBeUndefined();
  expect(foreign[0]?.traceparent).toBeUndefined();
  expect(foreign[0]?.["x-sp-inject-entry"]).toBeUndefined();
  await attempt.stop();
  await context.close();
});

test("an in-flight admission cannot release a request after stop", async () => {
  hits.length = 0;
  const context = await browser.newContext({ serviceWorkers: "block" });
  const started = Promise.withResolvers<void>();
  const ack = Promise.withResolvers<{ forType: "ADMIT"; sequence: number }>();
  const attempt = await bindPlaywrightAttempt(context, {
    baseURL: origin, paths: [path],
    register: async sessionId => ({
      sessionId, origin, close: async () => {},
      admit() { started.resolve(); return ack.promise; },
    }),
  });
  const pending = attempt.post(path, {});
  await started.promise;
  expect(hits).toHaveLength(0);
  await attempt.stop();
  ack.resolve({ forType: "ADMIT", sequence: 1 });
  await expect(pending).rejects.toThrow();
  expect(hits).toHaveLength(0);
  await context.close();
});

test("registration rollback and rejected ACKs leave the browser and API unbound", async () => {
  hits.length = 0;
  const context = await browser.newContext({ serviceWorkers: "block" });
  const page = await context.newPage();
  await page.goto(origin);
  const owner = registration();
  await expect(bindPlaywrightAttempt(context, {
    baseURL: origin, paths: [path],
    register: async id => ({ ...await owner.register(id), origin: other }),
  })).rejects.toThrow("Wrong session or origin");
  expect(owner.closed).toBe(1);
  const attempt = await bindPlaywrightAttempt(context, {
    baseURL: origin, paths: [path],
    register: async id => ({
      ...await owner.register(id),
      admit: async () => ({ forType: "ADMIT", sequence: 0 }),
    }),
  });
  const trace = await createPlaywrightTraceScope(context, { baseUrl: origin });
  await expect(attempt.post(path, {})).rejects.toThrow("Admission rejected");
  const outcome = await page.evaluate(p =>
    fetch(p, { method: "POST" }).then(() => "sent", () => "blocked"), path);
  expect(outcome).toBe("blocked");
  expect(hits).toHaveLength(0);
  await trace.dispose();
  await attempt.stop();
  await context.close();
});
