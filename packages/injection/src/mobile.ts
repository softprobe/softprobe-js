import { bindMobileAttempt, type MobileAttemptOptions } from "@softprobe/e2e/mobile";
import { inject as driver, prepare, type StartOptions } from "./session.ts";
export type * from "./contract.ts";

type MobileOptions<Op extends string> = StartOptions<Op> &
  Pick<MobileAttemptOptions, "platform" | "serial" | "startupPath">;

async function start<Op extends string>(input: MobileOptions<Op>) {
  const prepared = await prepare({ ...input, suiteRoot: input.suiteRoot ?? process.cwd() });
  let run: Awaited<ReturnType<typeof prepared.register>> | undefined;
  const binding = await bindMobileAttempt({
    baseURL: input.baseURL,
    paths: prepared.paths,
    platform: input.platform,
    serial: input.serial,
    startupPath: input.startupPath,
    async register(sessionId) {
      run = await prepared.register(sessionId);
      return { sessionId, origin: run.origin, dispatch: run.dispatch, close: run.stop };
    },
  });
  if (!run) {
    await binding.stop();
    throw new Error("Mobile attempt was not registered");
  }
  return { ...binding, history: run.history, verify: run.verify };
}

export const inject = { inspect: driver.inspect, start };
