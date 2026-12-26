import { randomUUID } from "node:crypto";
import type { APIResponse, BrowserContext, Route } from "@playwright/test";
import { BrowserAttemptLedger } from "./correlator.js";
import { mergeBaggageHeader } from "./mobile-proxy.js";

export interface RootAdmission {
  readonly traceId: string;
  readonly parentSpanId: string;
  readonly origin: string;
  readonly method: "POST";
  readonly path: string;
}

/** The authenticated relay client checks the envelope, generation, deadline and RPC identity. */
interface Registration {
  readonly sessionId: string;
  readonly origin: string;
  admit(root: RootAdmission): Promise<{ forType: "ADMIT"; sequence: number }>;
  close(): Promise<void>;
}

export interface AttemptOptions {
  readonly baseURL: string;
  readonly paths: readonly string[];
  register(sessionId: string): Promise<Registration>;
}

export interface PlaywrightAttempt {
  readonly sessionId: string;
  post(path: string, data: unknown): Promise<APIResponse>;
  stop(): Promise<void>;
}

type Match = (url: URL) => boolean;
const attempts = new WeakMap<BrowserContext, Match>();
export const traceLedgers = new WeakMap<BrowserContext, BrowserAttemptLedger>();

export function boundPost(context: BrowserContext, method: string, url: string): boolean {
  return method === "POST" && attempts.get(context)?.(new URL(url)) === true;
}

function checkHeaders(headers: Record<string, string>): void {
  if ("traceparent" in headers || "sp-schedule-replay" in headers || "x-sp-replay-sig" in headers ||
      "x-sp-inject-entry" in headers || "x-session-id" in headers || "sp-session-id" in headers ||
      headers.tracestate?.split(",").some(member => /^sp\s*=/i.test(member.trim()))) {
    throw new Error("Conflicting trace context");
  }
  for (const member of headers.baggage?.split(",") ?? []) {
    const key = decodeURIComponent(member.split("=", 1)[0]!.trim()).trim();
    if (key.toLowerCase() === "sp.session.id") throw new Error("Conflicting session baggage");
  }
}

function checkResponse(response: APIResponse): void {
  if (response.status() >= 300 && response.status() < 400) {
    throw new Error("Redirect on a bound request");
  }
}

export async function bindPlaywrightAttempt(
  context: BrowserContext,
  options: AttemptOptions,
): Promise<PlaywrightAttempt> {
  const base = new URL(options.baseURL);
  if (!/^https?:$/.test(base.protocol) || base.username || base.password || base.pathname !== "/" ||
      base.search || base.hash || !options.paths.length) throw new Error("Expected an application origin and entry paths");
  const paths = new Set(options.paths);
  for (const path of paths) {
    if (!path.startsWith("/") || path.startsWith("//") || new URL(path, base).pathname !== path) {
      throw new Error("Invalid entry path");
    }
  }
  if (attempts.has(context)) throw new Error("Browser context already bound");
  const sessionId = randomUUID();
  const match = (url: URL) => url.origin === base.origin && !url.username && !url.password && paths.has(url.pathname);
  const ledger = new BrowserAttemptLedger();
  let owner: Registration | undefined;
  let stopping: Promise<void> | undefined;

  async function authorize(url: URL, headers: Record<string, string>) {
    if (!owner || stopping || !match(url)) throw new Error("Inactive or foreign request");
    checkHeaders(headers);
    const { recorded, mintedTraceparent } = (traceLedgers.get(context) ?? ledger).recordRequest({
      method: "POST", url: url.href, headers,
    });
    if (!recorded?.spanId || !mintedTraceparent) throw new Error("Missing fresh trace");
    const ack = await owner.admit({
      traceId: recorded.traceId, parentSpanId: recorded.spanId,
      origin: url.origin, method: "POST", path: url.pathname,
    });
    if (stopping || ack.forType !== "ADMIT" || !Number.isSafeInteger(ack.sequence) || ack.sequence < 1) {
      throw new Error("Admission rejected");
    }
    return {
      ...headers,
      "x-sp-inject-entry": "1",
      traceparent: mintedTraceparent,
      baggage: mergeBaggageHeader(headers.baggage, sessionId)!,
    };
  }

  // Header overrides on continue/fallback follow redirects. Fetch exactly one
  // real hop and only deliver its response if the entry did not redirect.
  async function routeHandler(route: Route) {
    const request = route.request();
    if (request.method() !== "POST") return route.fallback();
    let response: APIResponse | undefined;
    try {
      const headers = await authorize(new URL(request.url()), await request.allHeaders());
      response = await route.fetch({ headers, maxRedirects: 0 });
      checkResponse(response);
      await route.fulfill({ response });
    } catch {
      await route.abort("blockedbyclient");
    } finally {
      await response?.dispose();
    }
  }

  async function release() {
    try {
      await context.unroute(match, routeHandler);
    } finally {
      try {
        await owner?.close();
      } finally {
        if (attempts.get(context) === match) attempts.delete(context);
      }
    }
  }

  attempts.set(context, match);
  try {
    await context.route(match, routeHandler);
    owner = await options.register(sessionId);
    if (owner.sessionId !== sessionId || owner.origin !== base.origin) throw new Error("Wrong session or origin");
  } catch (error) {
    await release();
    throw error;
  }

  return {
    sessionId,
    async post(path, data) {
      if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\") || path.includes("#")) {
        throw new Error("Expected an application-relative path");
      }
      const url = new URL(path, base);
      if (path.split("?")[0] !== url.pathname) throw new Error("Noncanonical path");
      const headers = await authorize(url, {});
      const response = await context.request.post(url.href, { data, headers, maxRedirects: 0 });
      try {
        checkResponse(response);
        return response;
      } catch (error) {
        await response.dispose();
        throw error;
      }
    },
    stop() { return stopping ??= release(); },
  };
}
