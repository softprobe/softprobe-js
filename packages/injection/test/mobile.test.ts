import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { inject } from "../src/mobile.ts";
import { relay } from "./relay.ts";

test("a restarted device and its replacement deliver only their own decisions", async t => {
  const { baseURL, endpoint, target, requests } = await relay(t);
  let stale = "";
  const sessions = new Set<string>();
  for (const status of [402, 200]) {
    const run = await inject.start({
      platform: "ios", baseURL, endpoint, suiteRoot: resolve("test/mobile"),
      targets: { authorize: target }, startupPath: "/", handle: ctx => ctx.reply(status, {}),
    });
    try {
      assert.deepEqual(run.launchArguments, ["-API_BASE_URL", run.proxyOrigin]);
      assert(!run.proxyOrigin.includes(run.sessionId) && !run.proxyOrigin.includes(endpoint.token));
      const url = new URL(run.proxyOrigin);
      if (stale) {
        url.pathname = stale + "/pay";
        assert.equal((await fetch(url, { method: "POST" })).status, 403);
      }
      stale = new URL(run.proxyOrigin).pathname;
      for (let repeat = 0; repeat < 2; repeat++) {
        assert.equal((await fetch(run.proxyOrigin + "/")).status, 200);
        await run.ready();
      }
      const response = await fetch(run.proxyOrigin + "/pay", { method: "POST" });
      assert.equal((await response.json()).status, status);
      const [hit] = await run.verify([{ operation: "authorize", outcome: status, attempt: 1 }]);
      assert.equal(hit?.sessionId, run.sessionId);
      sessions.add(run.sessionId);
    } finally { await run.stop(); }
  }
  assert.equal(sessions.size, 2);
  assert.deepEqual(requests.filter(row => row.type === "SEAL").map(row => row.payload.replayIds.length), [1, 1]);
});

test("a missing startup closes the owner before any action", async t => {
  const { baseURL, endpoint, target, requests } = await relay(t);
  const run = await inject.start({
    platform: "ios", baseURL, endpoint, suiteRoot: resolve("test/mobile"),
    targets: { authorize: target }, startupPath: "/", handle: ctx => ctx.reply(402, {}),
  });
  await assert.rejects(run.ready(20), /startup/);
  await run.stop();
  assert.deepEqual(requests.map(row => row.type), ["REGISTER", "CLOSE"]);
});
