import { bindWebAttempt } from "@softprobe/e2e";
import { bindSession } from "./browser.ts";
import { inject as driver, type StartOptions } from "./session.ts";
import type { Run } from "./contract.ts";
export type * from "./contract.ts";

type Browser = Parameters<typeof bindWebAttempt>[0];

function start<Op extends string>(input: StartOptions<Op> & { browser: Browser }): Promise<Run<Op>> {
  return bindSession({ ...input, suiteRoot: input.suiteRoot ?? process.cwd() },
    options => bindWebAttempt(input.browser, options));
}

export const inject = { inspect: driver.inspect, start };
