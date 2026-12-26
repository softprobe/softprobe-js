import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { relay } from "./relay.ts";

const app = await relay();
app.controls.requirePair = true;
try {
  const cli = createRequire(import.meta.url).resolve("@playwright/test/cli");
  const runner = spawn(process.execPath, [cli, "test", "--config=test/owners.config.ts", "--workers=2",
    "--retries=1", "--reporter=json"], {
    env: { ...process.env, OTA_BASE_URL: app.baseURL, SP_API_URL: app.endpoint.url, SP_TOKEN: app.endpoint.token },
    stdio: ["ignore", "pipe", "inherit"],
  });
  let text = "";
  runner.stdout.on("data", data => { text += data; });
  const [code] = await once(runner, "close");
  const report = JSON.parse(text);
  const attempts = report.suites.flatMap(suite => suite.specs.flatMap(spec => spec.tests.flatMap(test => test.results)));
  if (code !== 0) throw new Error(attempts.flatMap(a => a.errors.map(error => error.message)).join("\n"));
  assert.equal(app.controls.requirePair, false);
  assert.equal(attempts.length, 3);
  assert.equal(new Set(attempts.filter(a => a.retry === 0).map(a => a.workerIndex)).size, 2);
  const evidence = attempts.map(attempt => {
    const attachment = attempt.attachments.find(a => a.name === "evidence");
    const { pid, history } = JSON.parse(Buffer.from(attachment.body, "base64"));
    assert.equal(history.length, 1);
    const [item] = history;
    assert.equal(item.attempt, 1);
    assert.equal(item.deliveredDigest, item.selectedDigest);
    if (item.outcome === 401 && attempt.retry === 0) {
      assert.equal(attempt.status, "failed");
      assert.match(attempt.error.message, /Requested retry after delivery/);
    } else assert.equal(attempt.status, "passed");
    return { pid, ...item };
  });
  assert.deepEqual(evidence.map(item => item.outcome).sort(), [200, 401, 401]);
  for (const key of ["pid", "sessionId", "traceId", "callId"]) {
    assert.equal(new Set(evidence.map(item => item[key])).size, 3);
  }
  console.log("Two concurrent Playwright workers, one forced retry and three distinct attached deliveries verified");
} finally { app.close(); }
