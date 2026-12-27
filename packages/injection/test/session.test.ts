import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { inject, type Context } from "../src/index.ts";
import { relay } from "./relay.ts";

async function setup(t: test.TestContext) {
  const fixture = await relay(t);
  const { baseURL, endpoint, target, notification } = fixture;
  const input = {
    baseURL, endpoint, targets: { authorize: target, ticketed: notification },
    handle(ctx: Context<"authorize" | "ticketed">) { return ctx.reply(402, {}); },
  };
  async function pay(run: Pick<Awaited<ReturnType<typeof inject.start>>, "sessionId" | "dispatch">) {
    const traceId = randomBytes(16).toString("hex");
    const replayId = run.dispatch({ origin: baseURL, method: "POST", path: target.entry, traceId });
    return fixture.submit(run.sessionId, traceId, replayId);
  }
  return { ...fixture, input, pay };
}

test("P15 submissions have distinct attempts, RPC retries reuse selections and samples are pinned", async t => {
  const { input, pay, controls, requests } = await setup(t);
  const local = { pinnedOffer: { total: 100 } };
  let calls = 0;
  const run = await inject.start({
    ...input, samples: local, recordings: { other: "pinned" },
    handle(ctx) {
      calls++;
      const copy = ctx.sample("pinnedOffer") as { total: number };
      copy.total = 10;
      assert.deepEqual(ctx.sample("pinnedOffer"), { total: 100 });
      assert.deepEqual(ctx.sample("other"), { total: 101 });
      return ctx.reply(ctx.attempt === 1 ? 503 : 200, copy);
    },
  });
  local.pinnedOffer.total++;
  controls.sample.total++;
  assert.equal(await pay(run), 503);
  const first = run.history();
  first[0]!.outcome = 300;
  assert.equal(run.history()[0]!.outcome, 503);
  assert.equal(await pay(run), 200);
  const items = await run.verify([
    { operation: "authorize", outcome: 503, attempt: 1 }, { operation: "authorize", outcome: 200, attempt: 2 },
  ]);
  assert.equal(calls, 2);
  assert.equal(controls.sampleGets, 1);
  assert.notEqual(items[0]!.traceId, items[1]!.traceId);
  assert.notEqual(items[0]!.callId, items[1]!.callId);
  assert.notEqual(items[0]!.replayId, items[1]!.replayId);
  assert.deepEqual(requests.find(row => row.type === "SEAL")?.payload.replayIds, items.map(row => row.replayId));
  await run.stop();
  await run.stop();
  assert.deepEqual(run.history(), items);
  assert.equal(requests.filter(item => item.type === "CLOSE").length, 1);
});

test("a missing suite import stops the real startup path before discovery or registration", async t => {
  const { input, requests, controls } = await setup(t);
  const root = mkdtempSync(join(tmpdir(), "inject-ts-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "tsconfig.json"), '{"compilerOptions":{"strict":true,"skipLibCheck":true}}');
  writeFileSync(join(root, "suite.ts"), 'import { x } from "missing-suite-import"; console.log(x);');
  await assert.rejects(inject.start({ ...input, suiteRoot: root }), /missing-suite-import/);
  assert.equal(requests.length, 0);
  assert.equal(controls.inspectGets, 0);
});

test("invalid targets, unsupported capabilities, clients and samples register nothing", async t => {
  for (const scenario of ["origin", "absent", "client", "fault", "fields", "ambiguous", "handle", "digest", "credential"]) {
    const { input, operations, catalog, requests, controls } = await setup(t);
    if (scenario === "origin") catalog.origin = "https://elsewhere.test";
    if (scenario === "absent") operations.pop();
    if (scenario === "client") operations[0]!.client = "unsupported";
    if (scenario === "fields") operations[0]!.fields = [];
    if (scenario === "fault") operations[0]!.capabilities = ["json"];
    if (scenario === "ambiguous") operations.push({ ...operations[0]!, operation: "duplicate" });
    if (scenario === "digest") controls.sampleDigest = "a".repeat(64);
    if (scenario === "credential") input.endpoint = { ...input.endpoint, token: "wrong" };
    await assert.rejects(inject.start({ ...input, recordings: { fare: scenario === "handle" ? "unknown" : "pinned" } }));
    assert.deepEqual(requests, []);
  }
});

test("verification distinguishes incomplete evidence, missing retries and forbidden calls", async t => {
  for (const [scenario, verdict] of [
    ["first", "INVALID"], ["receipt", "INVALID"], ["retry", "FAIL"], ["outcome", "FAIL"],
    ["extra", "FAIL"], ["order", "FAIL"], ["attempt", "FAIL"],
  ]) {
    const { input, pay, controls } = await setup(t);
    controls.omitReceipt = scenario === "receipt";
    controls.extraMail = scenario === "extra" || scenario === "order";
    const run = await inject.start(input);
    if (scenario !== "first") await pay(run);
    const authorize = { operation: "authorize", outcome: scenario === "outcome" ? 401 : 402,
      attempt: scenario === "attempt" ? 2 : 1 } as const;
    const expected = scenario === "order" ? [{ operation: "ticketed", outcome: 402 } as const, authorize] :
      scenario === "retry" ? [authorize, authorize] : [authorize];
    await assert.rejects(run.verify(expected), { verdict });
    await run.stop();
  }
});

test("a UI failure preserves delivery evidence plus unverified calls and failed revocation", async t => {
  const { input, pay, controls } = await setup(t);
  const run = await inject.start(input);
  await pay(run);
  controls.loseRevoke = true;
  const results = await Promise.allSettled([Promise.reject(new Error("UI mismatch")), run.stop()]);
  assert.equal(results[0].status, "rejected");
  assert(results[1].status === "rejected" && results[1].reason instanceof AggregateError);
  assert.equal(results[1].reason.errors.length, 2);
  assert.equal(run.history()[0]!.outcome, 402);
});
