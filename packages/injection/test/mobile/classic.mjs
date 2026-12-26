import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { inject } from "@softprobe/injection/mobile";
import { runMaestro } from "@softprobe/injection/maestro";
import { decline } from "./payment.ts";

const [, , baseURL, file] = process.argv;
const body = readFileSync(file, "utf8");
const { operations } = await inject.inspect({ baseURL });
const authorize = operations.find(op => op.operation === "authorize");
assert(authorize);
const options = {
  baseURL, platform: "ios", serial: "web", startupPath: "/", suiteRoot: resolve("test/mobile"),
  targets: { authorize }, handle: decline,
};
const expected = [{ operation: "authorize", outcome: 402, attempt: 1 }];
const mobile = await inject.start(options);
try {
  assert.equal((await fetch(mobile.proxyOrigin + "/")).status, 200);
  await mobile.ready();
  const response = await fetch(mobile.proxyOrigin + authorize.entry, {
    method: "POST", body, headers: { "content-type": "application/json" },
  });
  assert.equal(response.status, 400);
  const [hit] = await mobile.verify(expected);
  assert.equal(hit.selectedDigest, hit.deliveredDigest);
  console.log("Host mobile proxy returned 400 with one 402 receipt");
} finally { await mobile.stop(); }

const dir = mkdtempSync(join(tmpdir(), "classic-payment-"));
try {
  const flow = join(dir, "decline.yaml");
  writeFileSync(flow, `url: ${baseURL}\n---\n- runScript: payment.js\n`);
  writeFileSync(join(dir, "payment.js"), `
    if (!http.get(AREX_BASE_URL + "/").ok) throw new Error("Missing startup");
    if (!http.get(AREX_DRIVER + "/ready/decline").ok) throw new Error("Missing readiness");
    var response = http.post(AREX_BASE_URL + ${JSON.stringify(authorize.entry)}, {
      headers: {"Content-Type": "application/json"}, body: ${JSON.stringify(body)}
    });
    if (response.status !== 400) throw new Error("Expected HTTP 400");
  `, { mode: 0o600 });
  const [hit] = await runMaestro({ ...options, name: "decline", flow, expected });
  assert.equal(hit.selectedDigest, hit.deliveredDigest);
  assert.notEqual(hit.sessionId, mobile.sessionId);
  console.log("Host Maestro runScript returned 400 with one 402 receipt");
} finally { rmSync(dir, { recursive: true, force: true }); }
