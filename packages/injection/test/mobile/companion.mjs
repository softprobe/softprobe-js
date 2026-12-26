import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { runMaestro } from "@softprobe/injection/maestro";
import { inject } from "@softprobe/injection/mobile";
import { relay } from "../relay.ts";
import { decline } from "./payment.ts";

const [, , platform, serial, origin, payload] = process.argv;
assert((platform === "android" || platform === "ios") && serial, "Expected platform and device identifier");
const fixture = origin ? undefined : await relay();
const baseURL = fixture?.baseURL ?? origin;
const endpoint = fixture?.endpoint;
const suiteRoot = resolve("test/mobile");
mkdirSync("test-results", { recursive: true });
const dir = mkdtempSync(resolve("test-results/maestro-"));
const flow = resolve(dir, "decline.yaml");
try {
  const catalog = await inject.inspect({ baseURL, endpoint });
  const authorize = catalog.operations.find(item => item.operation === "authorize");
  const ticketed = catalog.operations.find(item => item.operation === "ticketed");
  assert(authorize && ticketed);
  copyFileSync(resolve(suiteRoot, "ready.js"), resolve(dir, "ready.js"));
  let yaml = readFileSync(resolve(suiteRoot, "decline.yaml"), "utf8");
  if (origin) {
    yaml = yaml.replace("ENTRY: /pay", "ENTRY: " + authorize.entry)
      .replace("PAYMENT: e30=", "PAYMENT: " + readFileSync(payload).toString("base64"));
  }
  const execute = async check => {
    const abort = new AbortController();
    const operation = check === "wrong target" ? "ticketed" : "authorize";
    const source = check === "UI mismatch" ? yaml.replace("assertVisible: Declined", "assertVisible: Approved") : yaml;
    writeFileSync(flow, source, { mode: 0o600 });
    return runMaestro({
      baseURL, endpoint, platform, serial, suiteRoot, startupPath: "/", flow,
      name: "decline", targets: { authorize, ticketed }, expected: [{ operation, outcome: 402 }],
      signal: abort.signal,
      handle(ctx) {
        if (check === "interrupt") queueMicrotask(() => abort.abort());
        return decline(ctx);
      },
    });
  };
  const [first] = await execute("normal");
  assert.equal(first.outcome, 402);
  console.log(platform, fixture ? "fixture" : "classic", "Maestro decline verified");
  if (fixture) {
    await assert.rejects(execute("wrong target"), error =>
      /missing first hit for ticketed/.test(error.message) && !/Maestro exited/.test(error.message));
    console.log("Wrong target rejected independently of UI");
    await assert.rejects(execute("UI mismatch"), /Maestro exited 1/);
    console.log("Failed assertion propagated");
    await assert.rejects(execute("interrupt"), /Maestro exited (ABORT_ERR|SIGTERM)/);
    console.log("Interrupted flow refused");
    const [last] = await execute("restart");
    assert.equal(last.outcome, 402);
    assert.notEqual(last.sessionId, first.sessionId);
    assert.equal(fixture.requests.filter(row => row.type === "CLOSE").length, 5);
    console.log("Fresh launch passed and all five sessions revoked");
  }
} finally {
  fixture?.close();
  rmSync(dir, { recursive: true, force: true });
}
