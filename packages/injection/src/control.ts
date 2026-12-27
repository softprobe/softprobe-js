import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { once } from "node:events";
import { z } from "zod";
import { inject, VerificationError, type Context, type Decision } from "./index.ts";
import { checkSuite } from "./callback.ts";
import { Rejection } from "./wire.ts";

const name = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);
const baseURL = z.string().url();
const target = z.strictObject({ entry: z.string(), service: name, path: z.string() });
const sessionId = z.uuid();
const status = z.int().min(100).max(599);
const attempt = z.strictObject({
  operation: name, outcome: z.union([status, z.literal("timeout")]), attempt: z.int().positive().optional(),
});
export const commands = {
  inspect: z.strictObject({ baseURL }),
  start: z.strictObject({ baseURL, targets: z.record(name, target), handler: name.optional(),
    reply: z.strictObject({ status, body: z.json() }).optional() }),
  post: z.strictObject({ sessionId, path: z.string(), json: z.json() }),
  history: z.strictObject({ sessionId }),
  verify: z.strictObject({ sessionId, expected: z.array(attempt) }),
  stop: z.strictObject({ sessionId }),
};
type Session = Awaited<ReturnType<typeof inject.start>>;
type Factory = () => (ctx: Context<string>) => Decision;
type Result = { ok: true; command: string; data: unknown } |
  { ok: false; command: string; error: { code: string; message: string; history?: unknown } };

function failure(command: string, error: unknown, run?: Session): Result {
  const code = error instanceof VerificationError ? error.verdict : error instanceof Rejection ? error.code :
    error instanceof z.ZodError || error instanceof SyntaxError ? "INVALID_ARGUMENT" : "INVALID";
  const message = error instanceof VerificationError || error instanceof Rejection ? error.message :
    code === "INVALID_ARGUMENT" ? "Invalid control request" : "Cannot confirm the driver operation";
  return { ok: false, command, error: { code, message, history: run?.history() } };
}

function controller(factories: Record<string, Factory>) {
  const sessions = new Map<string, Session>();
  return async (action: string, input: unknown): Promise<Result> => {
    const command = "inject " + action;
    const success = (data: unknown): Result => ({ ok: true, command, data });
    let run: Session | undefined;
    try {
      if (action === "inspect") return success(await inject.inspect(commands.inspect.parse(input)));
      if (action === "start") {
        const { baseURL, targets, handler, reply } = commands.start.parse(input);
        if (!!handler === !!reply || (handler && !Object.hasOwn(factories, handler))) throw new SyntaxError();
        const handle = reply ? (ctx: Context<string>) => ctx.reply(reply.status, reply.body) : factories[handler!]!();
        run = await inject.start({ baseURL, targets, handle });
        sessions.set(run.sessionId, run);
        const id = run.sessionId;
        setTimeout(() => sessions.delete(id), 180_000).unref();
        return success({ sessionId: id });
      }
      if (!Object.hasOwn(commands, action)) throw new SyntaxError();
      const id = z.object({ sessionId }).parse(input).sessionId;
      run = sessions.get(id);
      if (!run) throw new VerificationError("INVALID", "Unknown or expired driver session");
      if (action === "post") {
        const request = commands.post.parse(input);
        const url = new URL(request.path, run.origin);
        if (url.origin !== run.origin || request.path !== url.pathname) throw new SyntaxError();
        const traceId = randomBytes(16).toString("hex");
        const parentSpanId = randomBytes(8).toString("hex");
        const replayId = run.dispatch({ traceId, origin: run.origin, method: "POST", path: request.path });
        const response = await fetch(url, {
          method: "POST", body: JSON.stringify(request.json), redirect: "error", signal: AbortSignal.timeout(15_000),
          headers: { traceparent: `00-${traceId}-${parentSpanId}-01`, baggage: "sp.session.id=" + run.sessionId,
            tracestate: `sp=mode:replay;tid:${traceId};rid:${replayId}`, "content-type": "application/json" },
        });
        await response.body?.cancel();
        return success({ status: response.status, traceId });
      }
      if (action === "verify") {
        const history = await run.verify(commands.verify.parse(input).expected);
        return success({ verdict: "COMPLETE", history });
      }
      commands.history.parse(input);
      if (action === "stop") await run.stop();
      return success({ history: run.history() });
    } catch (error) { return failure(command, error, run); }
  };
}

async function read(input: AsyncIterable<Buffer>) {
  const chunks = [];
  let size = 0;
  for await (const chunk of input) {
    size += chunk.length;
    if (size > 1_048_576) throw new SyntaxError();
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function deadline(socket: Socket) {
  socket.setTimeout(25_000, () => socket.destroy());
  socket.on("error", () => socket.destroy());
}

async function serve(path: string, handlers?: string) {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077) throw new SyntaxError();
  if (handlers && /\.[cm]?ts$/.test(handlers)) checkSuite(dirname(resolve(handlers)));
  const factories = handlers ? await import(pathToFileURL(resolve(handlers)).href) : {};
  const execute = controller(factories);
  const server = createServer({ allowHalfOpen: true }, async socket => {
    deadline(socket);
    let result;
    try {
      const { action, input } = await read(socket.iterator({ destroyOnReturn: false }));
      result = await execute(action, input);
    } catch (error) { result = failure("inject", error); }
    socket.end(JSON.stringify(result));
  });
  server.listen(path);
  await once(server, "listening");
  console.log(JSON.stringify({ ok: true, command: "inject serve", data: { socket: path } }));
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => server.close(() => process.exit(0)));
  }
}

async function send(path: string, action: string, input: unknown): Promise<Result> {
  const socket = createConnection(path);
  deadline(socket);
  try {
    await once(socket, "connect");
    socket.end(JSON.stringify({ action, input }));
    return await read(socket);
  } catch {
    return failure("inject " + action, new VerificationError("INVALID", "Driver host unavailable"));
  } finally { socket.destroy(); }
}

export async function main() {
  const [, , action = "", socket, handlers] = process.argv;
  const path = socket ? resolve(socket) : join(homedir(), ".local", "state", "softprobe", "inject", "host.sock");
  try {
    if (action === "serve") return await serve(path, handlers);
    if (action === "mcp") {
      const { mcp } = await import("./mcp.ts");
      return await mcp((action, input) => send(path, action, input));
    }
    const result = await send(path, action, await read(process.stdin));
    if (result.ok) console.log(JSON.stringify(result));
    else { console.error(JSON.stringify(result)); process.exitCode = 1; }
  } catch (error) {
    console.error(JSON.stringify(failure("inject " + action, error)));
    process.exitCode = 1;
  }
}
