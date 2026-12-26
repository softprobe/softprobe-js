import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { relay } from "./relay.ts";

const sp = process.argv[2];
const command = sp ? resolve(sp) : process.execPath;
const tmp = mkdtempSync(join(tmpdir(), "sp-inject-"));
const socket = join(tmp, "test.sock");
const handlers = join(tmp, "handlers.mjs");
writeFileSync(handlers, `export const decline = () => {
  let call = 0;
  return ctx => ctx.reply(++call === 1 ? 402 : 500, { code: "CARD_DECLINED" });
};`);
const live = process.argv[3];
const invalid = join(tmp, "broken.mts");
writeFileSync(invalid, 'import {missing} from "missing-dependency"; export const bad = () => missing;');
writeFileSync(join(tmp, "tsconfig.json"), '{"compilerOptions":{"strict":true,"skipLibCheck":true}}');
const app = live ? undefined : await relay();
const baseURL = app?.baseURL ?? live;
const json = live ? JSON.parse(readFileSync(process.argv[4], "utf8")) : { bookingId: "synthetic" };
const env = app ? { ...process.env, XDG_CONFIG_HOME: tmp, SP_API_URL: app.endpoint.url, SP_TOKEN: app.endpoint.token } :
  process.env;
assert(env.SP_TOKEN && env.SP_API_URL);
function args(action, path = socket, module) {
  if (!sp) {
    const entry = "import { main } from '@softprobe/injection/control'; await main()";
    return ["--input-type=module", "--eval", entry, "--", "driver", action, path, module ?? ""];
  }
  const flags = ["inject", action, "--socket", path];
  if (module) flags.push("--handlers", module);
  else if (action !== "mcp") flags.push("--json");
  return flags;
}

let target;
const host = spawn(command, args("serve", socket, handlers), {
  env, stdio: ["ignore", "pipe", "inherit"],
});
const client = new Client({ name: "driver-user", version: "1" });
async function cli(action, input) {
  const child = spawn(command, args(action), {
    env: { PATH: process.env.PATH, HOME: tmp }, stdio: ["pipe", "pipe", "pipe"],
  });
  let text = "";
  child.stdout.on("data", chunk => { text += chunk; });
  let errors = "";
  child.stderr.on("data", chunk => { errors += chunk; });
  child.stdin.end(JSON.stringify(input));
  const [code] = await once(child, "close");
  assert(!text.includes(env.SP_TOKEN) && !errors.includes(env.SP_TOKEN));
  const result = JSON.parse(code ? errors : text);
  assert.equal(code, result.ok ? 0 : 1);
  return result;
}
async function mcp(action, input) {
  const result = await client.callTool({ name: "inject_" + action, arguments: input });
  const text = result.content[0].text;
  assert(!text.includes(env.SP_TOKEN));
  const payload = JSON.parse(text);
  assert.equal(!!result.isError, !payload.ok);
  return payload;
}
try {
  const output = createInterface({ input: host.stdout });
  const ready = await Promise.race([
    once(output, "line"), once(host, "exit").then(() => { throw new Error("Driver stopped before ready"); }),
  ]);
  assert(JSON.parse(ready[0]).ok, ready[0]);
  const broken = spawn(command, args("serve", join(tmp, "bad.sock"), invalid),
    { env, stdio: ["ignore", "ignore", "ignore"] });
  assert.equal((await once(broken, "exit"))[0], 1);
  if (app) assert.equal(app.controls.inspectGets, 0);
  await client.connect(new StdioClientTransport({ command, args: args("mcp") }));
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map(tool => tool.name).sort(),
    ["history", "inspect", "post", "start", "stop", "verify"].map(name => "inject_" + name));
  for (const send of [cli, mcp]) {
    const catalog = await send("inspect", { baseURL });
    assert(catalog.ok, JSON.stringify(catalog));
    const { entry, service, path } = catalog.data.operations.find(op => op.operation === "authorize");
    target = { entry, service, path };
    const expected = [{ operation: "authorize", outcome: 402 }];
    const input = { baseURL, targets: { authorize: { entry, service, path } },
      ...(send === cli ? { reply: { status: 402, body: { code: "CARD_DECLINED" } } } : { handler: "decline" }) };
    assert.equal((await send("start", { ...input, module: "./arbitrary-file" })).error.code, "INVALID_ARGUMENT");
    const start = await send("start", input);
    assert(start.ok, JSON.stringify(start));
    const action = await send("post", { ...start.data, path: entry, json });
    assert.equal(action.data.status, live ? 400 : 200);
    const receipt = await send("history", start.data);
    assert.equal(receipt.data.history[0].outcome, 402);
    assert.equal(receipt.data.history[0].traceId, action.data.traceId);
    const check = await send("verify", { ...start.data, expected });
    assert.equal(check.data.verdict, "COMPLETE");
    assert((await send("stop", start.data)).ok);
    const idle = await send("start", input);
    assert.equal((await send("verify", { ...idle.data, expected })).error.code, "INVALID");
    assert((await send("stop", idle.data)).ok);
    console.log(send.name + " verified P06 receipt, missing first hit and rejected module path");
  }
  const lost = await cli("start", { baseURL, targets: { authorize: target }, handler: "decline" });
  host.kill("SIGKILL");
  await once(host, "exit");
  for (const send of [cli, mcp]) {
    const result = await send("verify", { ...lost.data, expected: [] });
    assert.equal(result.error.code, "INVALID");
  }
  console.log("Both clients report INVALID after driver loss");
} finally {
  await client.close();
  host.kill();
  app?.close();
  rmSync(tmp, { recursive: true, force: true });
}
