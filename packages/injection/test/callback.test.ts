import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CallbackEngine, checkSuite } from "../src/callback.ts";
import type { Decision } from "../src/contract.ts";
import { invocation } from "./invocation.ts";

test("type errors and missing or lazy imports stop registration", () => {
  const dir = mkdtempSync(join(tmpdir(), "inject-check-"));
  try {
    let registrations = 0;
    const start = () => {
      checkSuite(dir);
      registrations++;
    };
    writeFileSync(join(dir, "tsconfig.json"), '{"compilerOptions":{"strict":true, "skipLibCheck": true}}');
    writeFileSync(join(dir, "test.ts"), 'import { value } from "absent-package"; console.log(value);');
    assert.throws(start, /absent-package/);
    writeFileSync(join(dir, "test.ts"), 'const value: number = "bad";');
    assert.throws(start, /TS2322/);
    writeFileSync(join(dir, "test.ts"), 'import("absent-package")');
    assert.throws(start, /static imports/);
    assert.equal(registrations, 0);
    writeFileSync(join(dir, "test.ts"), "const value: number = 1;");
    start();
    assert.equal(registrations, 1);
    start();
    writeFileSync(join(dir, "test.ts"), 'import { value } from "new-missing-dependency";');
    assert.throws(start, /new-missing-dependency/);
    assert.equal(registrations, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("invalid, asynchronous and throwing callbacks cannot produce a provider decision or run twice", () => {
  const request = invocation();
  const bad = [
    () => { throw new Error("private-marker"); },
    () => Promise.reject(new Error("private-marker")),
    () => null,
    () => ({ kind: "json", status: 200, body: { fare: NaN } }),
    () => ({ kind: "proceed" }),
  ];
  for (const callback of bad) {
    let calls = 0;
    const engine = new CallbackEngine(request.sessionId, 7, {
      handle() { calls++; return callback() as Decision; },
    });
    assert.throws(() => engine.decide(request, 1200), { code: "HANDLER_ERROR", path: "handle" });
    assert.throws(() => engine.decide(request, 1300), { code: "HANDLER_ERROR" });
    assert.equal(calls, 1);
  }
});

test("rejects foreign and expired calls and conflicting identities", () => {
  let attempts = 0;
  const request = invocation();
  const engine = new CallbackEngine(request.sessionId, 7, {
    handle(ctx) { attempts++; return ctx.timeout("read"); },
  });
  assert.throws(() => engine.decide({ ...request, generation: 8 }, 1000), { code: "STALE_OWNER" });
  assert.throws(() => engine.decide(request, 5000), { code: "DEADLINE_EXCEEDED" });
  assert.equal(engine.decide(request, 1000).attempt, 1);
  const conflict = invocation();
  conflict.payload.requestDigest = "4".repeat(64);
  assert.throws(() => engine.decide(conflict, 1200), { code: "ID_CONFLICT" });
  engine.close();
  assert.throws(() => engine.decide(request, 1200), { code: "OWNER_UNREACHABLE" });
  assert.equal(attempts, 1);
});

test("a blocked handler cannot deliver after the owner process is revoked", { timeout: 10000 }, async () => {
  const child = fork(new URL("./stalled-worker.ts", import.meta.url), { execArgv: [] });
  try {
    const [signal] = await once(child, "message");
    assert.equal(signal, "entered");
    const delivered = once(child, "message").then(() => "unexpected decision");
    assert.equal(await Promise.race([delivered, wait(100, "deadline")]), "deadline");
  } finally {
    const exit = once(child, "exit");
    child.kill("SIGKILL");
    await exit;
  }
});
