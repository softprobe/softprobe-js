import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { run } from "e2e/runner";
import { relay } from "./relay.ts";

const [, , origin, input] = process.argv;
const fixture = origin ? undefined : await relay();
const baseURL = fixture?.baseURL ?? origin;
if (fixture) {
  process.env.SP_API_URL = fixture.endpoint.url;
  process.env.SP_TOKEN = fixture.endpoint.token;
}
assert(process.env.SP_TOKEN && process.env.SP_API_URL);
process.env.E2E_TELEMETRY_DISABLED = "1";
mkdirSync("test-results", { recursive: true });
try {
  for (const extraMail of fixture ? [false, true] : [false]) {
    if (fixture) fixture.controls.extraMail = extraMail;
    const root = mkdtempSync(resolve("test-results/web-"));
    const config = resolve(root, "e2e.config.ts");
    try {
      const payment = input ? JSON.parse(readFileSync(input, "utf8")) : {};
      writeFileSync(resolve(root, "input.json"), JSON.stringify({ root, live: !!origin, payment, extraMail }), { mode: 0o600 });
      copyFileSync("test/payment.e2e.ts", resolve(root, "payment.e2e.ts"));
      writeFileSync(resolve(root, "tsconfig.json"), JSON.stringify({
        compilerOptions: { strict: true, module: "NodeNext", target: "ES2022", skipLibCheck: true, noEmit: true },
        include: ["payment.e2e.ts"],
      }));
      writeFileSync(config, `
        import { softprobeWeb, softprobeReporter } from "@softprobe/e2e";
        export default {
          projectId: "payment-decline", workers: 1, retries: 0, tests: "payment.e2e.ts",
          targets: [{
            name: "classic", app: { url: ${JSON.stringify(baseURL)}, identity: "classic" },
            engine: softprobeWeb({
              sink: { kind: "arex", endpoint: process.env.SP_API_URL, token: process.env.SP_TOKEN, appId: "travel-ota", tenantId: "isolated" },
              pollTimeoutMs: 4000, pollIntervalMs: 50, settleMs: 80,
            }),
          }],
          reporters: [softprobeReporter()],
        };`);
      const outcome = await run({ cwd: root, config });
      if (outcome.status !== "passed") {
        if (fixture) console.error(JSON.stringify(outcome.report).replaceAll(process.env.SP_TOKEN, "[redacted]").slice(0, 3200));
        throw new Error("Web payment check returned " + outcome.status);
      }
      assert.equal(outcome.report.run.summary.passed, 1);
      if (fixture) {
        const report = JSON.parse(readFileSync(resolve(root, ".e2e/softprobe-traces.json"), "utf8"));
        assert(!JSON.stringify(report).includes(process.env.SP_TOKEN));
      }
      console.log(extraMail ? "Extra ticket notification rejected on the same declined screen" :
        origin ? "Live classic web payment returned 400 with one 402 delivery" : "Decline receipt matched its web trace window");
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
} finally { fixture?.close(); }
