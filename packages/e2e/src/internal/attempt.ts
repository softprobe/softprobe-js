export interface RootRequest {
  readonly traceId: string;
  readonly origin: string;
  readonly method: "POST";
  readonly path: string;
}

/** The authenticated relay client checks the envelope, generation, deadline and RPC identity. */
export interface Registration {
  readonly sessionId: string;
  readonly origin: string;
  dispatch(root: RootRequest): string;
  close(): Promise<void>;
}

export interface AttemptOptions {
  readonly baseURL: string;
  readonly paths: readonly string[];
  register(sessionId: string): Promise<Registration>;
}

export interface WebAttempt {
  readonly sessionId: string;
  post(path: string, data: unknown): Promise<{
    status(): number;
    json(): Promise<unknown>;
    dispose(): Promise<void>;
  }>;
  stop(): Promise<void>;
}

export function checkHeaders(headers: Record<string, string>): void {
  if ("traceparent" in headers || "sp-schedule-replay" in headers || "x-sp-replay-sig" in headers ||
      headers.tracestate?.split(",").some(member => /^sp\s*=/i.test(member.trim()))) {
    throw new Error("Conflicting trace context");
  }
  for (const member of headers.baggage?.split(",") ?? []) {
    const key = decodeURIComponent(member.split("=", 1)[0]!.trim()).trim();
    if (key.toLowerCase() === "sp.session.id") throw new Error("Conflicting session baggage");
  }
}

export function checkEntryPaths(options: Pick<AttemptOptions, "baseURL" | "paths">) {
  const base = new URL(options.baseURL);
  if (!/^https?:$/.test(base.protocol) || base.username || base.password || base.pathname !== "/" ||
      base.search || base.hash || !options.paths.length) throw new Error("Expected an application origin and entry paths");
  const paths = new Set(options.paths);
  for (const path of paths) {
    if (!path.startsWith("/") || path.startsWith("//") || new URL(path, base).pathname !== path) {
      throw new Error("Invalid entry path");
    }
  }
  return { base, paths };
}

export function replayTracestate(owner: Registration, url: URL, traceId: string, previous?: string): string {
  const replayId = owner.dispatch({ traceId, origin: url.origin, method: "POST", path: url.pathname });
  if (!/^(?!0{32}$)[0-9a-f]{32}$/.test(replayId)) throw new Error("Invalid replay ID");
  const state = `sp=mode:replay;tid:${traceId};rid:${replayId}`;
  return previous ? state + "," + previous : state;
}
