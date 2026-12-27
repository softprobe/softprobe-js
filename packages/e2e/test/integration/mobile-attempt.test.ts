import { createServer } from "node:http";
import { once } from "node:events";
import { expect, test, vi } from "vitest";
import { bindMobileAttempt } from "../../src/mobile.js";

test("a device can restart but a stale URL cannot cross attempts", async () => {
  const hits: string[] = [];
  const server = createServer((request, response) => {
    hits.push(request.url!);
    if (request.url === "/pay") {
      expect(request.headers.baggage).toBe("color=green,sp.session.id=" + run.sessionId);
      const traceId = dispatch.mock.calls.at(-1)?.[0].traceId;
      expect(request.headers.traceparent).toContain(traceId);
      expect(request.headers.tracestate).toBe(`sp=mode:replay;tid:${traceId};rid:${dispatch.mock.results.at(-1)?.value},acme=1`);
    }
    response.writeHead(request.url === "/expired" ? 302 : 200).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Missing port");
  const baseURL = "http://127.0.0.1:" + addr.port;
  const dispatch = vi.fn((_request: { traceId: string }) => crypto.randomUUID().replaceAll("-", ""));
  const close = vi.fn(async () => {});
  const start = (startupPath = "/") => bindMobileAttempt({
    platform: "ios", baseURL, paths: ["/pay"], startupPath,
    async register(sessionId) { return { sessionId, origin: baseURL, dispatch, close }; },
  });
  let run = await start();
  try {
    const old = run.proxyOrigin;
    const pay = (headers: Record<string, string> = { baggage: "color=green", tracestate: "acme=1" }) =>
      fetch(run.proxyOrigin + "/pay", { method: "POST", headers });
    expect((await pay()).status).toBe(403);
    expect((await fetch(old + "/")).status).toBe(200);
    await run.ready();
    expect((await pay({ baggage: "sp.session.id=alien" })).status).toBe(403);
    expect((await pay()).status).toBe(200);
    expect((await fetch(old + "/")).status).toBe(200);
    expect((await pay()).status).toBe(200);
    expect(new Set(dispatch.mock.calls.map(([root]) => root.traceId)).size).toBe(2);
    await Promise.all([run.stop(), run.stop()]);
    expect(close).toHaveBeenCalledTimes(1);
    run = await start();
    const current = new URL(run.proxyOrigin);
    current.pathname = new URL(old).pathname + "/pay";
    expect((await fetch(current, { method: "POST" })).status).toBe(403);
    await fetch(run.proxyOrigin + "/");
    await run.ready();
    dispatch.mockImplementationOnce(() => { throw new Error("owner expired"); });
    expect((await pay()).status).toBe(403);
    await run.stop();
    run = await start("/expired");
    expect((await fetch(run.proxyOrigin + "/expired")).status).toBe(403);
    await expect(run.ready(60)).rejects.toThrow("startup");
    expect(hits).toEqual(["/", "/pay", "/", "/pay", "/", "/expired"]);
  } finally {
    await run.stop();
    server.closeAllConnections();
    server.close();
  }
});
