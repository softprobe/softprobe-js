import type { BrowserContext, Page } from "@playwright/test";
import type { JsonValue } from "@softprobe/tracing";

type Awaitable<T> = T | Promise<T>;
type Driver = "playwright" | "e2e" | "maestro";
type Item = {
  id: string;
  section: "setup" | "steps" | "expected outcome" | "teardown";
  index: number;
  line: number;
  text: string;
  kind: "action" | "check";
  assertion?: Assertion;
};
export type FlowStep<P = Page> = Omit<Item, "section" | "kind" | "assertion"> & {
  page: P;
  flow: string;
  source: string;
  parentId?: string;
  section: Item["section"] | "postconditions";
  kind: Item["kind"] | "skill";
};
export type FlowContext<C = BrowserContext> = { root: string; flow: string; baseURL: string; context: C };
export interface FlowLifecycle<P = Page> {
  beforeStep?(step: FlowStep<P>): Awaitable<void>;
  verify(input: { page: P }): Awaitable<void>;
  stop(): Awaitable<void>;
}
export type StartFlow<P = Page, C = BrowserContext> = (input: FlowContext<C>) => Awaitable<FlowLifecycle<P>>;
type Flow = { root?: string; flow: string };
type Source = { path: string; source: string };
type Document = Source & {
  frontmatter: { name?: string; timeout_sec: number; tags: string[]; secrets: string[] };
  sections: Record<string, { text: string; line: number }[]>;
};
type Workspace = {
  root: string;
  projectDir: string;
  config: { target: { baseUrl: string }; execution: { runtime: string } };
  flows: Document[];
  contexts: Document[];
  skills: Document[];
};
type Dependency = { source: string; hash: string };
type Revision = { reviewRevision?: string; outcomes?: string[]; verifierHash?: string };
type Spec = Revision & {
  flow: string;
  source: string;
  frontmatter: Document["frontmatter"];
  items: Item[];
  contexts: Source[];
  skills: Source[];
  dependencies: Dependency[];
};
type Assertion = { visible: string; selector?: string } | { check: string; args?: JsonValue };
export type CheckProof = {
  checks: { id: string; outcomes: number[]; description: string; afterStep?: number; assertion: Assertion }[];
  verifierHash?: string;
};
type Review = {
  flow: string; outcomes: string[]; revision: string; sourceHash?: string; proof?: CheckProof;
  source?: string; before?: string[]; beforeSource?: string; beforeProof?: CheckProof;
  changed: boolean; required: boolean; reason?: string; staleProof: boolean;
};
export type OutcomeResult = {
  status: "passed" | "failed" | "unreviewed" | "inconclusive";
  expected: Assertion | null; observed?: string; findings?: string[]; error?: string;
};
type Observation = FlowContext & { page: Page; runDir: string; source: string; signal: AbortSignal };
export type OutcomeInput = Observation & { id: string; args: unknown; observations: unknown };
export type OutcomeChecks = Record<string, (input: OutcomeInput) => Awaitable<
  string | { observed: string; findings?: string[] } | { inconclusive: string }
>>;
export interface OutcomeOptions {
  verifierHash?: string;
  checks?: OutcomeChecks;
  observe?(input: Observation): unknown;
  afterStep?(input: Observation & { step: FlowStep; observations: unknown }): Awaitable<void>;
}
type Binding = { use: string; args?: JsonValue };
type Commands = { commands: number };
export type Draft = { source: string; injection?: string } & (
  | { driver: "playwright" | "e2e"; bindings: ({ id: string } & Binding)[] }
  | { driver: "maestro"; bindings: ({ id: string } & Commands)[] }
);
type Plan = Revision & {
  version: 1; driver: Driver; flow: string; module: string; injection?: string;
  bindingHash: string; dependencies: Dependency[]; items: (Item & { binding: Binding | Commands })[];
};
type Result = {
  planHash: string; passed: boolean; error?: string; inconclusive?: boolean; repairable?: boolean; diagnostics?: string;
  items: { id: string; status: "passed" | "failed" | "skipped"; evidence?: string; error?: string; outcome?: OutcomeResult }[];
};
type Save = { root: string; flow: string; content: string; items: Item[]; log(text: string): void; action(detail: string, id?: string): void };
type Planner = (input: Save) => Promise<string>;
export type AgentGenerator = (input: Save & { spec: Spec }) => Awaitable<Draft>;
type Request = { kind: string; input: string };
type Turn = {
  spec: Spec; tools: Record<string, string>; observations: (Request & { result: unknown })[];
  attempt: number; remainingObservations: number; previous?: { draft: Draft; result: Result };
};
type Reply = Draft | { requests: Request[] };
export interface VerifiedPlannerOptions {
  tools: Turn["tools"];
  author(turn: Turn): Awaitable<Reply>;
  observe(request: Request): unknown;
  verify(input: { root: string; planFile: string; plan: Plan; attempt: number }): Promise<Result>;
  validateDraft?(input: MaestroSource): Awaitable<void>;
  maxAttempts?: number;
  maxObservations?: number;
}
export type MaestroSource = {
  source: string; injection?: string; commands: unknown[];
  header: { appId?: string; url?: string; env?: Record<string, string>; [key: string]: unknown };
};
export interface MaestroOptions {
  device?: string;
  signal?: AbortSignal;
  withMaestro?(input: MaestroSource & {
    root: string; plan: Plan; runDir: string; device?: string; signal: AbortSignal;
    frame(data: Buffer): void; log(text: string): void;
  }, run: () => Promise<void>): Promise<void>;
}
export type WebHost = (input: FlowContext & {
  state: Record<string, unknown>; runDir: string; plan: Plan; source: string; injection: string; signal: AbortSignal;
}) => Awaitable<FlowLifecycle>;
type Host = MaestroOptions & OutcomeOptions & { root?: string; headed?: boolean; withWeb?: WebHost };
export type AgentWatchOptions = Host & { flow?: string; plan?: string; onSave?(input: Save): Awaitable<string | void> };
export type SuiteDriver = "native" | Driver;
export type DriverContract = {
  driver: Driver; label: string; module: string; binding: object; fixtures: string[];
  evidence: string; requires: string; injection: string; lifecycle?: string[];
};
type Target = { driver: Driver; contract: DriverContract };
export type SuiteAuthor = (input: Save & Target) => Awaitable<string>;
export type RunSuiteOptions = Host & { driver: Driver; scope?: string };
export type SuiteWatchOptions = Host & {
  mode?: "heal" | "strict"; driver?: SuiteDriver; author?: string;
  authors?: Record<string, SuiteAuthor & { propose?: (spec: Spec) => Awaitable<CheckProof> }>;
};
type Viewer = { url: string; close(): Promise<void> };
type Suite = Viewer & { createCase(flow: string, content: string): Promise<void>; refresh(): Promise<void> };
type Counts = { coveredLines: number; totalLines: number };
type Build = { build: string; service: string };
export interface SessionForkOptions {
  sessionId: string; traceIds: string[]; operations: Record<string, string>; context: string; change: string;
  flow: string; suite: Pick<Suite, "createCase">;
  client: { callTool(request: { name: string; arguments?: Record<string, unknown> }): Promise<unknown> };
  coverage?: Build & { samples: (Build & Counts & { sessionId: string; traceId: string })[] };
  author(input: { context: string; change: string; traces: {
    actions: string[]; calls: { kind: "CLIENT" | "SERVER"; operation: string; status?: number }[]; coverage: Counts | null;
  }[] }): Promise<{ markdown: string; overrides?: { operation: string; attempt: number; outcome: number | "timeout" }[] }>;
  review(input: { flow: string; parent: string; change: string; markdown: string }): Awaitable<boolean>;
}

export interface TwrightRuntime {
  FlowError: new (code: string, message: string, exitCode?: number, options?: ErrorOptions) => Error & { code: string; exitCode: number };
  loadWorkspace(root?: string): Promise<Workspace>;
  reviewedSpec(workspace: Workspace, file: string): Promise<Spec>;
  reviewOutcomes(workspace: Workspace, flow: string): Promise<Review>;
  proposeChecks(workspace: Workspace, flow: string, proof: CheckProof): Promise<Review>;
  approveOutcomes(workspace: Workspace, flow: string, revision: string): Promise<void>;
  runFlow(input: Flow & { mode: "heal" | "strict"; start?: StartFlow }): Promise<{
    passed: true; compilerCalls: number; navigationModelCalls: number; judgments: number;
    skillCalls: string[]; viewer: string; logFile: string; tracePath: string;
  }>;
  runPlaywrightFlow<P, C>(input: Flow & {
    baseURL: string; page: P & { context(): C }; start?: StartFlow<P, C>;
    steps: Record<string, (step: FlowStep<P>) => Awaitable<void>>;
  }): Promise<void>;
  createAgentPlanner(generate: AgentGenerator): Planner;
  createVerifiedPlanner(options: VerifiedPlannerOptions): Planner;
  createSuiteAuthor(generate: (input: Target & { spec: Spec }) => Awaitable<Draft>): SuiteAuthor;
  createVerifiedSuiteAuthor(options: Omit<VerifiedPlannerOptions, "author"> & { author(turn: Turn & Target): Awaitable<Reply> }): SuiteAuthor;
  watchAgentPlan(options: AgentWatchOptions): Promise<Viewer & { loadPlan(file: string): Promise<void> }>;
  runMaestroPlan(options: MaestroOptions & { root?: string; planFile: string }): Promise<Result & {
    flow: string; driver: Driver; baseURL: string; evidenceFile: string; traceFile?: string; reviewRevision?: string;
  }>;
  driverContract(driver: Driver): DriverContract;
  watchSuite(options?: SuiteWatchOptions): Promise<Suite>;
  runSuite(options: RunSuiteOptions): Promise<{ passed: boolean; results: {
    flow: string; passed: boolean; error?: string; evidenceFile?: string; planHash?: string; inconclusive?: boolean; findings?: string[];
  }[] }>;
  forkSession(options: SessionForkOptions): Promise<{ flow: string; parent: string } | null>;
}
