import { dirname } from "node:path";
import { test, type BrowserContext } from "@playwright/test";
import { bindPlaywrightAttempt } from "@softprobe/e2e/playwright";
import ts from "typescript";
import { bindSession } from "./browser.ts";
import { inject as driver, type StartOptions } from "./session.ts";
import type { Run } from "./contract.ts";
export type * from "./contract.ts";

function suiteRoot() {
  const file = ts.findConfigFile(dirname(test.info().file), ts.sys.fileExists);
  if (!file) throw new Error("Expected a tsconfig.json for the Playwright suite");
  return dirname(file);
}

async function start<Op extends string>(input: StartOptions<Op> & { context: BrowserContext }): Promise<Run<Op>> {
  return bindSession({ ...input, suiteRoot: input.suiteRoot ?? suiteRoot() },
    options => bindPlaywrightAttempt(input.context, options));
}

export const inject = { inspect: driver.inspect, start };
