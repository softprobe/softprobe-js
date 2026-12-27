import { statSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import type { Context, Decision, Json } from "./contract.ts";
import { callKey, contextFor, Rejection, RequestLedger, select, type Frame } from "./wire.ts";

export interface Handler<Operation extends string> {
  samples?: Record<string, Json>;
  handle(ctx: Context<Operation>): Decision;
}

export type Invocation = Extract<Frame, { type: "DECIDE" }>;
export type Selection = ReturnType<typeof select> & { attempt: number };

let lastCheck: { project: string; files: string[]; stamps: string } | undefined;

function stamps(files: string[]) {
  return files.map(file => {
    const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
    return stat ? stat.ctimeNs + "." + stat.size : "-";
  }).join(",");
}

export function checkSuite(root: string): void {
  const config = join(root, "tsconfig.json");
  const parsed = ts.readConfigFile(config, ts.sys.readFile);
  if (parsed.error) throw new Error("Cannot load " + config);
  const project = ts.parseJsonConfigFileContent(parsed.config, ts.sys, root, { noEmit: true }, config);
  const key = JSON.stringify([root, project.options, project.fileNames]);
  if (!project.errors.length && lastCheck?.project === key && lastCheck.stamps === stamps(lastCheck.files)) return;
  const program = ts.createProgram(project.fileNames, project.options);
  for (const source of program.getSourceFiles()) {
    if (source.isDeclarationFile || program.isSourceFileFromExternalLibrary(source)) continue;
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        throw new Error("Use static imports in " + source.fileName);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  const errors = project.errors.concat(ts.getPreEmitDiagnostics(program));
  if (errors.length) {
    throw new Error(ts.formatDiagnostics(errors, {
      getCanonicalFileName: file => file, getCurrentDirectory: () => root, getNewLine: () => "\n",
    }));
  }
  const files = [config, join(root, "package.json"), join(root, "package-lock.json"),
    ...program.getSourceFiles().map(source => source.fileName)];
  lastCheck = { project: key, files, stamps: stamps(files) };
}

export class CallbackEngine<Operation extends string> {
  readonly ledger: RequestLedger;
  private readonly attempts = new Map<string, number>();
  private readonly decisions = new Map<string, Selection>();
  private samples: Record<string, Json>;
  private handle?: Handler<Operation>["handle"];

  constructor(sessionId: string, generation: number, input: Handler<Operation>) {
    this.ledger = new RequestLedger(sessionId, generation);
    this.handle = input.handle;
    this.samples = structuredClone(input.samples ?? {});
  }

  decide(frame: Invocation, nowMs: number): Selection {
    const { call, operation, replayId } = frame.payload;
    const key = callKey(replayId, call.id);
    if (!this.handle) throw new Rejection("OWNER_UNREACHABLE", "sessionId");
    if (this.ledger.accept(frame, nowMs) === "duplicate") {
      const prior = this.decisions.get(key);
      if (!prior) throw new Rejection("HANDLER_ERROR", "handle");
      return prior;
    }
    const attempt = (this.attempts.get(operation) ?? 0) + 1;
    this.attempts.set(operation, attempt);
    const context = contextFor(frame, attempt, this.samples);
    try {
      const result = this.handle(context as Context<Operation>);
      if (result instanceof Promise) {
        void result.catch(() => {});
        throw new Rejection("HANDLER_ERROR", "handle");
      }
      const selection = { ...select(result), attempt };
      this.decisions.set(key, selection);
      return selection;
    } catch {
      throw new Rejection("HANDLER_ERROR", "handle");
    }
  }

  close(): void {
    this.ledger.close();
    this.decisions.clear();
    this.attempts.clear();
    this.samples = {};
    this.handle = undefined;
  }
}
