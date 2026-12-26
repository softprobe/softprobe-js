import { expect, test } from "@playwright/test";
import { inject } from "@softprobe/injection/playwright";

test.describe.configure({ mode: "parallel" });
test.use({ serviceWorkers: "block" });

for (const status of [200, 401]) {
  test(`owner accepts ${status}`, async ({ page }, info) => {
    const baseURL = process.env.OTA_BASE_URL!;
    const run = await inject.start({
      context: page.context(), baseURL,
      targets: { authorize: { entry: "/pay", service: "payment", path: "/authorize" } },
      handle(ctx) { return ctx.reply(status, { decision: "test" }); },
    });
    try {
      await page.goto(baseURL);
      const result = await page.evaluate(() => fetch("/pay", { method: "POST" }).then(r => r.json()));
      expect(result).toMatchObject({ status, sessionId: run.sessionId });
      await run.verify([{ operation: "authorize", outcome: status, attempt: 1 }]);
      if (status === 401 && info.retry === 0) throw new Error("Requested retry after delivery");
    } finally {
      await info.attach("evidence", {
        body: JSON.stringify({ pid: process.pid, history: run.history() }), contentType: "application/json",
      });
      await run.stop();
    }
  });
}
