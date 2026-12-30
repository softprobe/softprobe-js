import type { BrowserContext, Page } from "@playwright/test";
import type { Delivery, ExpectedAttempt, Run } from "./contract.ts";
import { inject } from "./playwright.ts";
import { VerificationError, type StartOptions } from "./session.ts";

export type * from "./contract.ts";

// Structural types keep Twright optional for other injection consumers.
interface FlowStart {
  root: string;
  flow: string;
  baseURL: string;
  context: BrowserContext;
}

interface FlowStep {
  page: Page;
  flow: string;
  source: string;
  section: "setup" | "steps" | "expected outcome" | "postconditions" | "teardown";
  index: number;
  line: number;
  text: string;
  id: string;
  parentId?: string;
  kind: "action" | "skill" | "check";
}

interface FlowRun<Op extends string> extends Run<Op> {
  verifyFailure(expected: ExpectedAttempt<Op>[], exactMessage: string): Promise<Delivery<Op>[]>;
}

export interface ArexOptions<Op extends string> extends Omit<StartOptions<Op>, "baseURL"> {
  onStart?(run: Run<Op>): void | Promise<void>;
  beforeStep?(step: FlowStep, run: Run<Op>): void | Promise<void>;
  verify(run: FlowRun<Op>, surface: { page: Page }): void | Promise<void>;
}

export function arex<Op extends string>({ onStart, beforeStep, verify, ...options }: ArexOptions<Op>) {
  if (typeof verify !== "function") throw new TypeError("Arex requires a verify callback");
  return async ({ context, baseURL, root }: FlowStart) => {
    const session = await inject.start({ ...options, context, baseURL, suiteRoot: options.suiteRoot ?? root });
    // Recheck the same promise even if the scenario forgets to await or catches it.
    let verifying = false;
    let verification: Promise<Delivery<Op>[]> | undefined;
    function check(expected: ExpectedAttempt<Op>[], failure?: string) {
      if (!verifying) throw new VerificationError("INVALID", "call run.verify inside the verify callback");
      if (verification) throw new VerificationError("INVALID", "session already sealed");
      verification = session.verify(expected).then(receipts => {
        if (failure !== undefined) throw new VerificationError("INVALID", "expected verification to fail");
        return receipts;
      }, error => {
        if (error instanceof VerificationError && error.verdict === "FAIL" && error.message === failure) {
          return session.history();
        }
        throw error;
      });
      // The callback may still be awaiting UI assertions when verification rejects.
      void verification.catch(() => {});
      return verification;
    }
    const run: FlowRun<Op> = {
      ...session,
      verify: expected => check(expected),
      verifyFailure(expected, message) {
        if (typeof message !== "string" || !message.trim()) {
          throw new VerificationError("INVALID", "run.verifyFailure requires a nonblank failure message");
        }
        return check(expected, message);
      },
    };
    try {
      await onStart?.(run);
    } catch (error) {
      try { await session.stop(); } catch (cleanup) {
        throw new AggregateError([error, cleanup], "Arex startup and cleanup failed");
      }
      throw error;
    }
    return {
      beforeStep: (step: FlowStep) => beforeStep?.(step, run),
      async verify(surface: { page: Page }) {
        verifying = true;
        try { await verify(run, surface); } finally { verifying = false; }
        if (!verification) throw new VerificationError("INVALID", "missing run.verify(expected)");
        await verification;
      },
      stop: session.stop,
    };
  };
}
