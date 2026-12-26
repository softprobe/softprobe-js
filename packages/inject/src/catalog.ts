import { capabilities, digest, endpoint, type Endpoint, type Route } from "./channel.ts";
import type { Json, Target } from "./contract.ts";
import { select, Rejection } from "./wire.ts";

export interface Operation extends Route {
  operation: string;
  fields: string[];
  capabilities: string[];
  samples: string[];
}
export interface Catalog {
  app: string;
  build: string;
  origin: string;
  entryService: string;
  operations: Operation[];
}

export interface Deployment {
  baseURL: string;
  endpoint?: Endpoint;
}

const clients = new Set(["resttemplate", "apache4", "okhttp", "feign", "webclient", "ning", "jdk", "apache3", "apache4async"]);
const name = /^[a-zA-Z0-9_.:-]{1,128}$/;
const path = /^(?:\/[a-zA-Z0-9._~-]+)+$/;

function invalid(field: string): never {
  throw new Rejection("INVALID_FRAME", field);
}

export function credentials(input: Deployment): Endpoint {
  return input.endpoint ?? { url: process.env.SP_API_URL ?? "", token: process.env.SP_TOKEN ?? "" };
}

async function get(auth: Endpoint, path: string) {
  const { url, headers } = endpoint(auth, path);
  const result = await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(10_000) });
  if (!result.ok) throw new Rejection("OWNER_UNREACHABLE", "catalog");
  return result.json();
}

function labels(items: string[]) {
  return Array.isArray(items) && items.every(item => typeof item === "string" && name.test(item)) &&
    new Set(items).size === items.length;
}

function address(input: string) {
  const url = new URL(input);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
      (url.pathname !== "/" && !path.test(url.pathname))) invalid("baseURL");
  return url;
}

export async function inspect(input: Deployment): Promise<Catalog> {
  const app = address(input.baseURL);
  if (app.pathname !== "/") invalid("baseURL");
  const catalog = await get(credentials(input), "/api/inject/v1/inspect") as Catalog;
  if (catalog.origin !== app.origin || !Array.isArray(catalog.operations) ||
      ![catalog.app, catalog.build, catalog.entryService].every(id => typeof id === "string" && name.test(id))) {
    invalid("deployment");
  }
  const names = new Set<string>();
  for (const row of catalog.operations) {
    if (!name.test(row.operation) || names.has(row.operation) || !name.test(row.service) ||
        !path.test(row.entry) || !path.test(row.path) || !labels(row.fields) || !labels(row.capabilities) ||
        !labels(row.samples) || !name.test(row.client) || row.baseURL.endsWith("/")) invalid("operations");
    address(row.baseURL);
    names.add(row.operation);
  }
  return catalog;
}

export function resolveTargets<Op extends string>(catalog: Catalog, targets: Partial<Record<Op, Target>>) {
  const seen = new Set<Operation>();
  const rows = Object.entries<Target | undefined>(targets).map(([key, target]) => {
    if (!target || !name.test(key)) invalid("targets");
    const matches = catalog.operations.filter(row => row.entry === target.entry &&
      row.service === target.service && row.path === target.path);
    const op = matches[0];
    if (matches.length !== 1 || !op || seen.has(op) || !clients.has(op.client) ||
        !op.fields.length || !capabilities.every(c => op.capabilities.includes(c))) invalid("targets." + key);
    seen.add(op);
    return [key, op] as const;
  });
  if (!rows.length) invalid("targets");
  return Object.fromEntries(rows);
}

export async function pin(auth: Endpoint, operations: Record<string, Operation>,
    local: Record<string, Json> = {}, recordings: Record<string, string> = {}) {
  const samples = structuredClone(local);
  for (const [key, value] of Object.entries(samples)) {
    if (!name.test(key)) invalid("samples");
    select({ kind: "json", status: 200, body: value });
  }
  const handles = new Set(Object.values(operations).flatMap(op => op.samples));
  for (const [key, handle] of Object.entries(recordings)) {
    if (!name.test(key) || Object.hasOwn(samples, key) || !handles.has(handle) || [".", ".."].includes(handle)) {
      invalid("recordings");
    }
    const item = await get(auth, "/api/inject/v1/samples/" + encodeURIComponent(handle)) as { body: Json; digest: string };
    if (digest(item.body) !== item.digest) throw new Rejection("DIGEST_MISMATCH", "recordings");
    Object.defineProperty(samples, key, { value: item.body, enumerable: true });
  }
  return samples;
}
