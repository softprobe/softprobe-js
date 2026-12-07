import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

it.each(["cli", "installed", "embedded", "export-failure"])("runs a real Pi %s session and exports its prompt, tool call and answer", async (mode) => {
  const chunks: Buffer[] = [];
  const server = createServer((req, res) => {
    req.on("data", chunk => chunks.push(Buffer.from(chunk)));
    req.on("end", () => { res.writeHead(mode === "export-failure" ? 503 : 200, { "content-type": "application/x-protobuf" }); res.end(); });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No collector address");
  const dir = await mkdtemp(join(tmpdir(), "pi-blackbox-"));
  try {
    const cli = resolve("../../node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
    const extension = resolve("dist/index.js");
    const fixture = resolve("test/fake-provider.ts");
    if (mode === "installed") {
      const install = spawnSync(process.execPath, [cli, "install", resolve("."), "--approve"], { env: { ...process.env, PI_CODING_AGENT_DIR: dir }, encoding: "utf8" });
      expect({ code: install.status, output: install.stderr }).toMatchObject({ code: 0 });
    }
    const args = mode === "embedded" ? [resolve("test/embedded.mjs")] : [cli, "--offline", "--no-session", ...(mode !== "installed" ? ["--no-extensions"] : []), "--no-skills", "--no-context-files", "--agent-dir", dir, "-e", fixture, ...(mode !== "installed" ? ["-e", extension] : []), "--provider", "softprobe-test", "--model", "fixture", "--api-key", "fixture", "-p", "Use bash to print hello-pi"];
    const child = spawn(process.execPath, args, {
      env: { ...process.env, PI_CODING_AGENT_DIR: dir, OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${address.port}/v1/traces`, OTEL_EXPORTER_OTLP_TRACES_HEADERS: "Authorization=Bearer fixture" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", data => output += data);
    child.stderr.on("data", data => output += data);
    const code = await new Promise<number | null>((resolve, reject) => { child.on("error", reject); child.on("exit", resolve); });
    expect({ code, output }).toMatchObject({ code: 0 });
    expect(output).toContain("hello-pi");
    if (mode === "export-failure") return;
    const exported = Buffer.concat(chunks).toString("utf8");
    expect(exported).toContain("pi.turn");
    expect(exported).toContain("pi.generation");
    expect(exported).toContain("fixture-call");
    expect(exported).toContain("hello-pi");
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
