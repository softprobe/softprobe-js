import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { TwrightRuntime } from "./internal/twright-types.js";

export type * from "./internal/twright-types.js";
export { author, authorMaestro, generate } from "./internal/twright-codex.js";

// Keep discovery inside this opt-in entry point. The binary owns the runtime,
// so the CLI and JS callers use the same Markdown and plan validation rules.
async function loadRuntime(): Promise<TwrightRuntime> {
  let file: string;
  try {
    const result = await promisify(execFile)("twright", ["runtime"]);
    file = result.stdout.trim();
  } catch (cause) {
    throw new Error("Cannot run 'twright runtime'. Install the Twright executable on PATH.", { cause });
  }
  if (!isAbsolute(file)) throw new Error("Expected an absolute file path from 'twright runtime'.");
  return import(pathToFileURL(file).href);
}

const runtime = await loadRuntime();
export const FlowError: TwrightRuntime["FlowError"] = runtime.FlowError;
export const approveOutcomes: TwrightRuntime["approveOutcomes"] = runtime.approveOutcomes;
export const createAgentPlanner: TwrightRuntime["createAgentPlanner"] = runtime.createAgentPlanner;
export const createSuiteAuthor: TwrightRuntime["createSuiteAuthor"] = runtime.createSuiteAuthor;
export const createVerifiedPlanner: TwrightRuntime["createVerifiedPlanner"] = runtime.createVerifiedPlanner;
export const createVerifiedSuiteAuthor: TwrightRuntime["createVerifiedSuiteAuthor"] = runtime.createVerifiedSuiteAuthor;
export const driverContract: TwrightRuntime["driverContract"] = runtime.driverContract;
export const forkSession: TwrightRuntime["forkSession"] = runtime.forkSession;
export const loadWorkspace: TwrightRuntime["loadWorkspace"] = runtime.loadWorkspace;
export const proposeChecks: TwrightRuntime["proposeChecks"] = runtime.proposeChecks;
export const reviewOutcomes: TwrightRuntime["reviewOutcomes"] = runtime.reviewOutcomes;
export const reviewedSpec: TwrightRuntime["reviewedSpec"] = runtime.reviewedSpec;
export const runFlow: TwrightRuntime["runFlow"] = runtime.runFlow;
export const runMaestroPlan: TwrightRuntime["runMaestroPlan"] = runtime.runMaestroPlan;
export const runPlaywrightFlow: TwrightRuntime["runPlaywrightFlow"] = runtime.runPlaywrightFlow;
export const runSuite: TwrightRuntime["runSuite"] = runtime.runSuite;
export const watchAgentPlan: TwrightRuntime["watchAgentPlan"] = runtime.watchAgentPlan;
export const watchSuite: TwrightRuntime["watchSuite"] = runtime.watchSuite;
export type FlowError = InstanceType<typeof FlowError>;
