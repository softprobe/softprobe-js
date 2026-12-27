import { randomUUID } from "node:crypto";
import { checkSuite, type Handler } from "./callback.ts";
import { connect, type RootRequest } from "./channel.ts";
import { credentials, inspect, pin, resolveTargets, type Deployment } from "./catalog.ts";
import type { Delivery, ExpectedAttempt, Target } from "./contract.ts";
export type * from "./contract.ts";
export type { Catalog, Deployment, Operation } from "./catalog.ts";
export type { RootRequest } from "./channel.ts";

export interface StartOptions<Op extends string> extends Deployment, Handler<Op> {
  targets: Partial<Record<Op, Target>>;
  recordings?: Record<string, string>;
  suiteRoot?: string;
}

export class VerificationError extends Error {
  readonly verdict: "FAIL" | "INVALID";
  constructor(verdict: "FAIL" | "INVALID", message: string, options?: ErrorOptions) {
    super(`${verdict} · ${message}`, options);
    this.verdict = verdict;
  }
}

function compare<Op extends string>(actual: Delivery<Op>[], expected: ExpectedAttempt<Op>[],
    verdict: "INVALID" | "FAIL" | "COMPLETE") {
  const missing = expected.find(item => !actual.some(hit => hit.operation === item.operation));
  const blocked = actual.some(hit => hit.outcome === "blocked");
  const mismatches = actual.flatMap((hit, i) => {
    const want = expected[i];
    return !want || want.operation !== hit.operation || want.outcome !== hit.outcome ||
      (want.attempt !== undefined && hit.attempt !== want.attempt)
      ? [`${hit.operation}#${hit.attempt} delivered ${hit.outcome} at index ${i}`] : [];
  });
  if (actual.length !== expected.length) mismatches.push(`expected ${expected.length} deliveries, saw ${actual.length}`);
  if (missing) mismatches.push("missing first hit for " + missing.operation);
  if (verdict !== "COMPLETE") mismatches.push("relay verdict " + verdict);
  if (verdict === "INVALID" || missing || actual.some(hit => hit.deliveredDigest !== hit.selectedDigest)) {
    throw new VerificationError("INVALID", mismatches.join(", ") || "delivery digest mismatch");
  }
  if (blocked || mismatches.length) throw new VerificationError("FAIL", mismatches.join(", ") || "blocked call");
  return actual;
}

export async function prepare<Op extends string>(input: StartOptions<Op>) {
  if (input.suiteRoot) checkSuite(input.suiteRoot);
  if (typeof input.handle !== "function") throw new TypeError("A synchronous handler is required");
  const { baseURL, handle } = input;
  const auth = { ...credentials(input) };
  const plan = structuredClone({ targets: input.targets, samples: input.samples, recordings: input.recordings });
  const catalog = await inspect({ baseURL, endpoint: auth });
  const operations = resolveTargets(catalog, plan.targets);
  const samples = await pin(auth, operations, plan.samples, plan.recordings);

  async function register(sessionId: string) {
    const owner = await connect<Op>({ ...catalog, ...auth, operations, samples, handle, sessionId });
    let active = false;
    let checked = false;
    let stopTask: Promise<void> | undefined;
    function dispatch(root: RootRequest) {
      const id = owner.dispatch(root);
      active = true;
      return id;
    }
    async function verify(expected: ExpectedAttempt<Op>[]) {
      if (checked || stopTask) throw new VerificationError("INVALID", "session already sealed");
      checked = true;
      const sequence = structuredClone(expected);
      try {
        const verdict = await owner.seal();
        return compare(owner.history(), sequence, verdict);
      } catch (cause) {
        if (cause instanceof VerificationError) throw cause;
        throw new VerificationError("INVALID", "cannot confirm delivery", { cause });
      }
    }
    function stop() {
      return stopTask ??= (async () => {
        const errors: unknown[] = [];
        if (!checked && active) {
          try { await verify([]); } catch (error) { errors.push(error); }
          if (!errors.length) errors.push(new VerificationError("INVALID", "unverified activity"));
        }
        try { await owner.close(); } catch (error) { errors.push(error); }
        if (errors.length) throw new AggregateError(errors, "Injection teardown failed");
      })();
    }
    return { sessionId, origin: owner.origin, dispatch, history: owner.history, verify, stop };
  }
  return { paths: Object.values(operations).map(op => op.entry), register };
}

async function start<Op extends string>(input: StartOptions<Op>) {
  const prepared = await prepare(input);
  return prepared.register(randomUUID());
}

export const inject = { inspect, start };
