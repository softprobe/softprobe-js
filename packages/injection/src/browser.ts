import type { bindWebAttempt } from "@softprobe/e2e";
import { prepare, type StartOptions } from "./session.ts";
import type { Run } from "./contract.ts";

export async function bindSession<Op extends string>(input: StartOptions<Op>,
    bind: (options: Parameters<typeof bindWebAttempt>[1]) => ReturnType<typeof bindWebAttempt>): Promise<Run<Op>> {
  const prepared = await prepare(input);
  let run: Awaited<ReturnType<typeof prepared.register>> | undefined;
  const attempt = await bind({
    baseURL: input.baseURL,
    paths: prepared.paths,
    async register(sessionId) {
      run = await prepared.register(sessionId);
      return { sessionId, origin: run.origin, dispatch: run.dispatch, close: run.stop };
    },
  });
  if (!run) {
    await attempt.stop();
    throw new Error("Browser attempt was not registered");
  }
  return {
    sessionId: run.sessionId,
    history: run.history,
    verify: run.verify,
    stop: attempt.stop,
    async post(path, json) {
      const response = await attempt.post(path, json);
      try {
        return { status: response.status(), json: await response.json() };
      } finally {
        await response.dispose();
      }
    },
  };
}
