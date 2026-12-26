import { expect, test } from "@playwright/test";
import ts from "typescript";
import { CallbackEngine } from "../src/callback.ts";
import offer from "./offer.json" with { type: "json" };
import { invocation } from "./invocation.ts";

test("runs ordinary imports and closure state in the Playwright worker", () => {
  const request = invocation();
  const samples = { offer: { ...offer } };
  const pids: number[] = [];
  const engine = new CallbackEngine(request.sessionId, request.generation, {
    samples,
    handle(ctx) {
      pids.push(process.pid);
      const copy = ctx.sample("offer") as typeof offer;
      copy.fare += ctx.attempt;
      return ctx.reply(200, { ...copy, version: ts.version });
    },
  });
  samples.offer.fare = 0;
  const first = engine.decide(request, 1000);
  for (let i = 0; i < 10; i++) {
    const retry = engine.decide({ ...request, requestId: "retry-" + i }, 1100);
    expect(retry).toEqual(first);
  }
  const second = engine.decide(invocation("search-2"), 1200);
  expect(pids).toEqual([process.pid, process.pid]);
  for (const [index, result] of [first, second].entries()) {
    expect(result.attempt).toBe(index + 1);
    expect(result.decision).toEqual({
      kind: "json", status: 200, body: JSON.stringify({ fare: offer.fare + index + 1, version: ts.version }),
    });
  }
});
