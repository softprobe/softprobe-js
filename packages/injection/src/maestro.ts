import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { inject, type Delivery, type ExpectedAttempt } from "./mobile.ts";

type MaestroOptions<Op extends string> = Parameters<typeof inject.start<Op>>[0] & {
  name: string;
  flow: string;
  serial: string;
  expected: ExpectedAttempt<Op>[];
  signal?: AbortSignal;
};

export async function runMaestro<Op extends string>(input: MaestroOptions<Op>): Promise<Delivery<Op>[]> {
  if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(input.name)) throw new TypeError("Invalid handler name");
  input.signal?.throwIfAborted();
  const run = await inject.start(input);
  const prefix = "/" + randomUUID();
  let ready = false;
  const bridge = createServer(async (req, res) => {
    if (req.method !== "GET" || req.url !== prefix + "/ready/" + input.name) {
      res.writeHead(404).end();
      return;
    }
    try {
      await run.ready();
      ready = true;
      res.writeHead(200).end("ready");
    } catch {
      res.writeHead(409).end("startup missing");
    }
  });

  const abort = new AbortController();
  const interrupt = () => abort.abort();
  const errors: unknown[] = [];
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    bridge.listen(0, "127.0.0.1");
    await once(bridge, "listening");
    const address = bridge.address();
    if (!address || typeof address === "string") throw new Error("No local companion address");
    const args = ["--device", input.serial, "test",
      "-e", "AREX_DRIVER=http://127.0.0.1:" + address.port + prefix,
      "-e", "AREX_BASE_URL=" + run.proxyOrigin, input.flow];
    const { SP_API_URL, SP_TOKEN, SP_INGESTION_KEY, ...env } = process.env;
    const signal = input.signal ? AbortSignal.any([input.signal, abort.signal]) : abort.signal;
    await new Promise<void>(resolve => {
      execFile("maestro", args, { env, timeout: 105_000, signal }, error => {
        if (error) errors.push(new Error("Maestro exited " + (error.signal ?? error.code ?? "without status")));
        resolve();
      });
    });
    if (!ready) errors.push(new Error("Maestro omitted the named readiness step"));
    try { await run.verify(input.expected); } catch (error) { errors.push(error); }
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    bridge.close();
    bridge.closeAllConnections();
    try { await run.stop(); } catch (error) { errors.push(error); }
  }
  if (errors.length) {
    const message = errors.map(error => error instanceof Error ? error.message : "Companion failed").join(", ");
    throw new AggregateError(errors, message);
  }
  return run.history();
}
