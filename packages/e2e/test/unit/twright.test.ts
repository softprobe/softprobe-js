import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("Twright executable discovery", () => {
  let bin: string;
  beforeEach(() => {
    bin = mkdtempSync(join(tmpdir(), "twright test "));
    vi.stubEnv("PATH", bin);
    vi.resetModules();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(bin, { recursive: true, force: true });
  });

  it("keeps Twright optional for the base SDK and explains a missing executable", async () => {
    const sdk = await import("../../src/index.js");
    expect(sdk.softprobeWeb).toBeTypeOf("function");
    await expect(import("../../src/twright.js")).rejects.toThrow("Install the Twright executable on PATH");
  });

  it("only loads an absolute path returned by the runtime command", async () => {
    writeFileSync(join(bin, "twright"), '#!/bin/sh\necho "./project.js"\n', { mode: 0o755 });
    await expect(import("../../src/twright.js")).rejects.toThrow("absolute file path");
  });

  it("loads the installed runtime from paths containing spaces", async () => {
    writeFileSync(join(bin, "twright"), '#!/bin/sh\n[ "$1" = runtime ] || exit 1\necho "$PATH/engine.mjs"\n', { mode: 0o755 });
    writeFileSync(join(bin, "engine.mjs"), 'export const loadWorkspace = async () => ({ projectDir: "fixture" });');
    const sdk = await import("../../src/twright.js");
    expect((await sdk.loadWorkspace()).projectDir).toBe("fixture");
    expect(sdk.author).toBeTypeOf("function");
    expect(sdk.authorMaestro).toBeTypeOf("function");
  });
});
