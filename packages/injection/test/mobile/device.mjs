import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { inject } from "@softprobe/injection/mobile";
import { relay } from "../relay.ts";
import { decline } from "./payment.ts";

const [, , platform, serial, origin, payload] = process.argv;
assert((platform === "android" || platform === "ios") && serial, "Expected platform and device identifier");
const fixture = origin ? undefined : await relay();
const baseURL = fixture?.baseURL ?? origin;
const endpoint = fixture?.endpoint;
const { SP_TOKEN, SP_API_URL, SP_INGESTION_KEY, ...env } = process.env;
const command = (file, args) => promisify(execFile)(file, args, { env, timeout: 100_000 });
const app = "org.softprobe.payment";
const suiteRoot = resolve("test/mobile");

try {
  const catalog = await inject.inspect({ baseURL, endpoint });
  const authorize = catalog.operations.find(item => item.operation === "authorize");
  assert(authorize);
  const start = (handle) => inject.start({
    baseURL, endpoint, platform, serial, startupPath: "/", suiteRoot,
    targets: { authorize }, handle,
  });
  const body = payload && readFileSync(payload).toString("base64");
  const extra = !body ? [] : platform === "ios"
    ? ["-ENTRY", authorize.entry, "-PAYMENT", body]
    : ["--es", "ENTRY", authorize.entry, "--es", "PAYMENT", body];
  async function launch(args) {
    if (platform === "ios") {
      await command("xcrun", ["simctl", "launch", "--terminate-running-process", serial, app, ...args, ...extra]);
    } else {
      await command("adb", ["-s", serial, "shell", "am", "start", "-S", "-W", "-n", app + "/.PaymentActivity", ...args, ...extra]);
    }
  }

  const ignored = await start(decline);
  await launch([]);
  await assert.rejects(ignored.ready(1500), /startup/);
  assert.equal(ignored.history().length, 0);
  console.log(platform, "missing launch override refused before tap");
  let previous;
  for (const status of fixture ? [402, 200] : [402]) {
    const run = await start(status === 402 ? decline : ctx => ctx.reply(200, { approved: true }));
    try {
      assert(!JSON.stringify(run.launchArguments).includes(endpoint?.token ?? SP_TOKEN));
      assert(!JSON.stringify(run.launchArguments).includes(run.sessionId));
      await launch(run.launchArguments);
      await run.ready(15_000);
      await launch(run.launchArguments);
      if (previous) {
        assert.notEqual(previous.sessionId, run.sessionId);
        const stale = new URL(run.proxyOrigin);
        stale.pathname = new URL(previous.proxyOrigin).pathname + authorize.entry;
        assert.equal((await fetch(stale, { method: "POST" })).status, 403);
      }
      const expected = status === 402 ? "Declined" : "Approved";
      await command("maestro", ["--device", serial, "test", "-e", "EXPECTED=" + expected, "test/mobile/payment.yaml"]);
      const hits = await run.verify([{ operation: "authorize", outcome: status, attempt: 1 }]);
      assert.equal(hits[0].sessionId, run.sessionId);
      assert.equal(hits[0].selectedDigest, hits[0].deliveredDigest);
      assert.notEqual(previous?.traceId, hits[0].traceId);
      previous = { ...hits[0], proxyOrigin: run.proxyOrigin };
      console.log(platform, fixture ? "fixture" : "classic", expected, "after restart, receipt", status);
    } finally { await run.stop(); }
  }
} finally {
  fixture?.close();
}
