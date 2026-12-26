import { CallbackEngine } from "../src/callback.ts";
import { invocation } from "./invocation.ts";

const request = invocation();
const engine = new CallbackEngine(request.sessionId, request.generation, {
  handle(ctx) {
    process.send?.("entered");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    return ctx.reply(200, {});
  },
});
process.send?.(engine.decide(request, 1000));
