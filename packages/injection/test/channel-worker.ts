import { connect } from "../src/channel.ts";

const [, , url, sessionId, status] = process.argv;
if (!url || !sessionId || !status) throw new Error("Missing fixture arguments");
const owner = await connect({
  url, token: "driver", app: "ota", build: "classic", sessionId,
  entryService: "ota", origin: "https://app.test", samples: { fare: { total: 100 } },
  operations: { search: { entry: "/search", service: "airline", path: "/offers",
    client: "resttemplate", baseURL: "https://example.org" } },
  handle(ctx) { return ctx.reply(Number(status), { pid: process.pid, attempt: ctx.attempt }); },
});
const replayId = owner.dispatch({ traceId: "1".repeat(32),
  origin: owner.origin, method: "POST", path: "/search" });
process.send?.(replayId);
process.once("message", async () => {
  await owner.close();
  process.disconnect?.();
});
