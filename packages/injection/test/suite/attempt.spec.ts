import { expect, test, type BrowserContext } from "@playwright/test";
import { inject } from "@softprobe/injection/playwright";
import { relay } from "../relay.ts";

test.use({ serviceWorkers: "block" });
test("independent browser contexts, API calls and rebinding share no attempt state", async ({ browser }) => {
  const app = await relay();
  const { baseURL, endpoint, target } = app;
  const [left, right] = await Promise.all([browser.newContext(), browser.newContext()]);
  const hits = new Map<string, number>();
  async function start(context: BrowserContext, status: number) {
    return inject.start({
      baseURL, endpoint, context, targets: { authorize: target },
      handle(ctx) {
        hits.set(ctx.sessionId, 1 + (hits.get(ctx.sessionId) ?? 0));
        return ctx.reply(status, { attempt: ctx.attempt });
      },
    });
  }
  try {
    const [a, b] = await Promise.all([start(left, 200), start(right, 401)]);
    const page = await left.newPage();
    await page.goto(baseURL);
    const [normal, denied, unbound] = await Promise.all([
      page.evaluate(path => fetch(path, { method: "POST", headers: { baggage: "color=green" } }).then(r => r.json()), target.entry),
      b.post(target.entry, {}),
      fetch(baseURL + target.entry, { method: "POST" }),
    ]);
    expect(normal).toMatchObject({ status: 200, sessionId: a.sessionId });
    expect(denied.json).toMatchObject({ status: 401, sessionId: b.sessionId });
    expect(unbound.status).toBe(403);
    expect(a.sessionId).not.toBe(b.sessionId);
    const again = await a.post(target.entry, {});
    expect(again.status).toBe(200);
    const [one, two] = await a.verify([{ operation: "authorize", outcome: 200, attempt: 1 },
      { operation: "authorize", outcome: 200, attempt: 2 }]);
    expect(one!.traceId).not.toBe(two!.traceId);
    await b.verify([{ operation: "authorize", outcome: 401, attempt: 1 }]);
    expect(hits.get(a.sessionId)).toBe(2);
    expect(hits.get(b.sessionId)).toBe(1);
    await Promise.all([a.stop(), b.stop()]);
    await a.stop();
    expect(a.history()).toHaveLength(2);
    await expect(a.post(target.entry, {})).rejects.toThrow();
    const replacement = await start(left, 402);
    expect(replacement.sessionId).not.toBe(a.sessionId);
    await replacement.post(target.entry, {});
    await replacement.verify([{ operation: "authorize", outcome: 402, attempt: 1 }]);
    await replacement.stop();
  } finally {
    await Promise.all([left.close(), right.close()]);
    app.close();
  }
});
