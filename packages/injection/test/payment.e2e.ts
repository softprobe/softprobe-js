import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { expect, test } from "@softprobe/e2e";
import { inject } from "@softprobe/injection/web";

test("a decline forbids ticket notification even when the screen agrees", async ({ app, browser, screen, trace }) => {
  const { root, live, payment, extraMail } = JSON.parse(readFileSync(new URL("./input.json", import.meta.url), "utf8"));
  const baseURL = app.baseUrl;
  const catalog = await inject.inspect({ baseURL });
  const authorize = catalog.operations.find(op => op.operation === "authorize");
  const ticketed = catalog.operations.find(op => op.operation === "ticketed");
  assert(authorize && ticketed);
  const run = await inject.start({
    browser, baseURL, suiteRoot: root, targets: { authorize, ticketed },
    handle(ctx) {
      return ctx.operation === "authorize" ? ctx.reply(402, { code: "CARD_DECLINED" }) : ctx.reply(200, { sent: true });
    },
  });
  try {
    await app.open("/");
    const window = await trace.window(async () => {
      if (live) {
        const status = await browser.evaluate(async ({ path, body }) => {
          const result = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body });
          return result.status;
        }, { path: authorize.entry, body: JSON.stringify(payment) });
        assert.equal(status, 400);
      } else {
        await screen.getByRole("button", "Pay").tap();
        await expect(screen.getByRole("status")).toContainText("Declined");
      }
    });
    const check = run.verify([{ operation: "authorize", outcome: 402 }]);
    if (extraMail) await assert.rejects(check, { verdict: "FAIL" });
    else await check;
    const receipts = run.history();
    assert.deepEqual(receipts.map(item => item.operation), extraMail ? ["authorize", "ticketed"] : ["authorize"]);
    if (!live) {
      const trigger = { method: "POST", path: authorize.entry };
      const call = await window.outboundHttp({ triggeredBy: trigger, method: "POST", url: /\/authorize$/ });
      assert.equal(call.traceId, receipts[0]!.traceId);
      assert.equal(call.status, 402);
      if (extraMail) {
        const forbidden = await window.outboundHttp({ triggeredBy: trigger, method: "POST", url: /\/notify$/ });
        assert.equal(forbidden.traceId, receipts[1]!.traceId);
      }
    }
  } finally { await run.stop(); }
});
