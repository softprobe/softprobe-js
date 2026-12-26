import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { runMaestro } from "../src/maestro.ts";
import { relay } from "./relay.ts";
import { decline } from "./mobile/payment.ts";

test("the companion checks receipts separately from the flow process", async t => {
  const { baseURL, endpoint, target, notification, requests } = await relay(t);
  const dir = mkdtempSync(join(tmpdir(), "maestro-sidecar-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const original = process.env;
  process.env = {
    ...original, PATH: dir + ":" + original.PATH,
    SP_TOKEN: "driver-canary", SP_INGESTION_KEY: "agent-canary", SP_API_URL: baseURL,
  };
  t.after(() => { process.env = original; });
  writeFileSync(join(dir, "maestro"), `#!/usr/bin/env node
const assert = require("node:assert/strict");
(async () => {
  const args = Object.fromEntries(process.argv.filter(a => a.startsWith("AREX_")).map(a => a.split("=")));
  const path = process.argv.at(-1);
  assert(!process.env.SP_TOKEN && !process.env.SP_API_URL && !process.env.SP_INGESTION_KEY);
  assert(!process.argv.join(" ").includes("canary"));
  if (path === "no-handshake") return;
  const { AREX_BASE_URL: app, AREX_DRIVER: url } = args;
  await fetch(app + "/");
  assert.equal((await fetch(url + "/ready/foreign")).status, 404);
  assert.equal((await fetch(url + "/ready/decline")).status, 200);
  const response = await fetch(app + "/pay", {method: "POST"});
  assert.equal((await response.json()).status, 402);
  if (path === "failed-screen") process.exitCode = 1;
  if (path === "interrupted") process.kill(process.pid, "SIGKILL");
})();`, { mode: 0o700 });

  const execute = (flow: string, operation = "authorize") => runMaestro({
    flow, baseURL, endpoint, name: "decline", platform: "ios", serial: "test",
    suiteRoot: resolve("test/mobile"), startupPath: "/",
    targets: { authorize: target, ticketed: notification },
    handle: decline, expected: [{ operation, outcome: 402 }],
  });
  const first = await execute("normal");
  await assert.rejects(execute("wrong-target", "ticketed"), /missing first hit/);
  await assert.rejects(execute("failed-screen"), /Maestro exited/);
  await assert.rejects(execute("interrupted"), /SIGKILL/);
  await assert.rejects(execute("no-handshake"), /readiness/);
  const last = await execute("normal");
  assert.notEqual(first[0]?.sessionId, last[0]?.sessionId);
  assert.equal(requests.filter(row => row.type === "SEAL").length, 6);
  assert.equal(requests.filter(row => row.type === "CLOSE").length, 6);
});
