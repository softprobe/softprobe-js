import { test, expect } from "@playwright/test";
import { arex, type ArexOptions, type Run } from "@softprobe/injection/uwright";
import { relay } from "../relay.ts";

test.use({ serviceWorkers: "block" });

test("Uwright reconciles both replay IDs on retry and isolates the next run", async ({ context, page }) => {
  const app = await relay();
  const { endpoint, baseURL, target } = app;
  const flow = "retry.flow.md";
  const input = { root: import.meta.dirname, flow, baseURL, context };
  let owner: Run<"authorize">;
  const start = arex({
    endpoint, targets: { authorize: target },
    onStart(run) { owner = run; },
    handle(ctx) {
      if (ctx.sessionId !== owner.sessionId) return ctx.fail("Wrong owner");
      return ctx.reply(ctx.attempt === 1 ? 503 : 200, {});
    },
    beforeStep(step, run) {
      expect(step.page).toBe(page);
      expect(run.history()).toMatchObject([{ attempt: 1, outcome: 503 }]);
    },
    async verify(run, surface) {
      expect(surface.page).toBe(page);
      const [first, retry] = await run.verify([
        { operation: "authorize", outcome: 503, attempt: 1 },
        { operation: "authorize", outcome: 200, attempt: 2 },
      ]);
      expect(first!.traceId).not.toBe(retry!.traceId);
      expect(first!.replayId).not.toBe(retry!.replayId);
      expect(app.requests.filter(frame => frame.type === "REGISTER")).toMatchObject([
        { sessionId: run.sessionId },
      ]);
      expect(app.requests.filter(frame => frame.type === "SEAL")).toMatchObject([
        { sessionId: run.sessionId, payload: { replayIds: [first!.replayId, retry!.replayId] } },
      ]);
    },
  });
  const submit = () => page.evaluate(path => fetch(path, { method: "POST" }).then(r => r.json()), target.entry);
  try {
    const hooks = await start(input);
    try {
      await page.goto(baseURL);
      expect(await submit()).toMatchObject({ sessionId: owner!.sessionId, status: 503 });
      await hooks.beforeStep({ flow, page, source: flow, line: 6, index: 2, section: "steps",
        text: "Retry payment.", kind: "action", id: flow + ":6" });
      expect(await submit()).toMatchObject({ sessionId: owner!.sessionId, status: 200 });
      await hooks.verify({ page });
    } finally {
      await hooks.stop();
    }
    await hooks.stop();
    const previous = owner!;
    expect(app.requests.at(-1)?.type).toBe("CLOSE");

    const next = await start(input);
    try {
      expect(owner!.sessionId).not.toBe(previous.sessionId);
      expect(await submit()).toMatchObject({ sessionId: owner!.sessionId, status: 503 });
      app.controls.omitReceipt = true;
      expect(await submit()).toMatchObject({ sessionId: owner!.sessionId, status: 200 });
      await expect(next.verify({ page })).rejects.toMatchObject({ verdict: "INVALID" });
      expect(owner!.history()).toMatchObject([{ attempt: 1, outcome: 503 }]);
      expect(previous.history()).toHaveLength(2);
    } finally {
      await next.stop();
    }
  } finally { app.close(); }
});

test("Uwright rejects missing, swallowed and unawaited checks and validates exact negative controls",
  async ({ context, page }) => {
    const app = await relay();
    const { endpoint, baseURL, target } = app;
    const input = { root: import.meta.dirname, flow: "payment.flow.md", baseURL, context };
    const options = {
      endpoint, targets: { authorize: target },
      handle: ctx => ctx.reply(402, {}),
    } satisfies Omit<ArexOptions<"authorize">, "verify">;
    async function check(verify: ArexOptions<"authorize">["verify"]) {
      const hooks = await arex({ ...options, verify })(input);
      try { await hooks.verify({ page }); } finally { await hooks.stop(); }
    }
    const mismatch = "FAIL · authorize#1 delivered 402 at index 0, expected 0 deliveries, saw 1";
    try {
      await expect(arex({ ...options, onStart() { throw new Error("Startup failed"); }, verify() {} })(input))
        .rejects.toThrow("Startup failed");
      expect(app.requests.at(-1)?.type).toBe("CLOSE");
      await expect(arex({
        ...options, async onStart(run) { await run.verify([]); }, verify() {},
      })(input)).rejects.toThrow("call run.verify inside the verify callback");
      await expect(check(() => {})).rejects.toThrow("missing run.verify");
      for (const args of [[[]], [[], "   "], [[], 42]]) {
        await expect(check(async run => {
          await Reflect.apply(run.verifyFailure, run, args);
        })).rejects.toThrow("nonblank failure message");
      }
      await expect(check(async run => {
        try { await Reflect.apply(run.verifyFailure, run, [[]]); } catch {}
      })).rejects.toThrow("missing run.verify");
      await expect(check(async run => {
        await run.post(target.entry, {});
        await run.verify([]).catch(() => {});
      })).rejects.toThrow(mismatch);
      await expect(check(async run => {
        await run.post(target.entry, {});
        void run.verify([]);
        await expect.poll(() => app.requests.at(-1)?.type).toBe("SEAL");
      })).rejects.toThrow(mismatch);
      await check(async run => {
        await run.post(target.entry, {});
        expect(await run.verifyFailure([], mismatch)).toMatchObject([{ outcome: 402 }]);
      });
      await expect(check(async run => {
        await run.post(target.entry, {});
        await run.verifyFailure([], "Different failure");
      })).rejects.toThrow(mismatch);
      await expect(check(async run => {
        await run.verifyFailure([], mismatch);
      })).rejects.toThrow("expected verification to fail");
      await expect(check(async run => {
        await run.verifyFailure([{ operation: "authorize", outcome: 200 }],
          "INVALID · expected 1 deliveries, saw 0, missing first hit for authorize");
      })).rejects.toThrow("missing first hit");
    } finally { app.close(); }
  });
