import type {
  OtlpExportOptions,
  ResourceAttributes,
} from "./types.js";

export const DEFAULT_THELAKE_BASE_URL = "https://blackbox-ingest.softprobe.ai";

const STAGING_INGEST_BASE_URL = "https://blackbox-ingest-staging.softprobe.ai";

export function defaultScoreBaseUrl(tracesEndpoint: string): string {
  return tracesEndpoint.startsWith(`${STAGING_INGEST_BASE_URL}/`)
    ? STAGING_INGEST_BASE_URL
    : DEFAULT_THELAKE_BASE_URL;
}

/** Resolved Softprobe client credentials and OTLP transport settings. */
export type ResolvedSoftprobeConfig = {
  ingestionKey: string;
  baseUrl: string;
  /** @deprecated Use `otlp.tracesEndpoint`. */
  otlpEndpoint: string;
  otlp: OtlpExportOptions;
  resourceAttributes?: ResourceAttributes;
  environment?: string;
  /** Optional default; prefer the app's thread/chat id at emit time. */
  sessionId?: string;
  userId?: string;
  serviceName?: string;
  agentName?: string;
};

export class MissingSoftprobeCredentialsError extends Error {
  constructor(message = "Missing Softprobe credentials") {
    super(message);
    this.name = "MissingSoftprobeCredentialsError";
  }
}

export function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Default OTLP traces path when an exact `tracesEndpoint` is omitted. */
export function deriveOtlpEndpoint(
  endpoint: string,
  explicit?: string,
): string {
  if (explicit?.trim()) return explicit.trim();
  return `${endpoint.replace(/\/$/, "")}/v1/traces`;
}

export type SoftprobeEnvSource = Record<string, string | undefined>;

function parseKeyValueList(value: string | undefined): Record<string, string> {
  if (!value?.trim()) return {};
  const result: Record<string, string> = {};
  for (const pair of value.split(",")) {
    const separator = pair.indexOf("=");
    if (separator <= 0) continue;
    const name = pair.slice(0, separator).trim();
    if (!name) continue;
    result[name] = pair.slice(separator + 1).trim();
  }
  return result;
}

export function mergeOtlpHeaders(
  ...sources: Array<Record<string, string> | undefined>
): Record<string, string> {
  const byLowerName = new Map<string, { name: string; value: string }>();
  for (const source of sources) {
    for (const [name, value] of Object.entries(source ?? {})) {
      byLowerName.set(name.toLowerCase(), { name, value });
    }
  }
  return Object.fromEntries(
    [...byLowerName.values()].map(({ name, value }) => [name, value]),
  );
}

function getHeader(
  headers: Record<string, string>,
  name: string,
): string | undefined {
  const lowerName = name.toLowerCase();
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === lowerName);
  return entry?.[1];
}

function bearerToken(value: string | undefined): string | undefined {
  const match = value?.trim().match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || undefined;
}

function parseResourceAttributes(value: string | undefined): ResourceAttributes {
  const parsed = parseKeyValueList(value);
  return parsed;
}

function resourceAttributesFromObject(value: unknown): ResourceAttributes | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const result: ResourceAttributes = {};
  for (const [key, attribute] of Object.entries(value)) {
    if (
      typeof attribute === "string" ||
      typeof attribute === "number" ||
      typeof attribute === "boolean" ||
      (Array.isArray(attribute) && attribute.every((item) =>
        typeof item === "string" || typeof item === "number" || typeof item === "boolean",
      ))
    ) {
      result[key] = attribute as ResourceAttributes[string];
    }
  }
  return result;
}

function headersFromObject(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const result: Record<string, string> = {};
  for (const [name, headerValue] of Object.entries(value)) {
    if (typeof headerValue === "string") result[name] = headerValue;
  }
  return result;
}

export function validateOtlpProtocol(value: unknown): "http/json" {
  const protocol = asNonEmptyString(value)?.toLowerCase();
  // TheLake's ingest accepts both protobuf and JSON requests but always responds
  // with JSON. We export over JSON (http/json) so the response can be parsed; the
  // historical "http/protobuf" value is accepted as a no-op alias.
  if (!protocol || protocol === "http/json" || protocol === "http/protobuf") {
    return "http/json";
  }
  throw new Error(
    `Unsupported OTLP protocol "${protocol}". The Softprobe exporter supports http/json.`,
  );
}

function resolveEnvOtlp(env: SoftprobeEnvSource, defaultBaseUrl: string): OtlpExportOptions & {
  tracesEndpoint: string;
} {
  const tracesEndpoint = asNonEmptyString(
    env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
  );
  const endpoint = asNonEmptyString(env.OTEL_EXPORTER_OTLP_ENDPOINT);
  const protocol = validateOtlpProtocol(
    asNonEmptyString(env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL) ??
      asNonEmptyString(env.OTEL_EXPORTER_OTLP_PROTOCOL),
  );
  const headers = mergeOtlpHeaders(
    parseKeyValueList(env.OTEL_EXPORTER_OTLP_HEADERS),
    parseKeyValueList(env.OTEL_EXPORTER_OTLP_TRACES_HEADERS),
  );
  return {
    ...(endpoint ? { endpoint } : {}),
    tracesEndpoint: tracesEndpoint ??
      (endpoint ? deriveOtlpEndpoint(endpoint) : undefined) ??
      deriveOtlpEndpoint(defaultBaseUrl),
    protocol,
    ...(Object.keys(headers).length ? { headers } : {}),
  };
}

/**
 * Read Softprobe config from environment variables.
 * Returns null when the Ingestion Key is missing.
 */
export function resolveSoftprobeConfigFromEnv(
  env: SoftprobeEnvSource = process.env,
): ResolvedSoftprobeConfig | null {
  const headers = mergeOtlpHeaders(
    parseKeyValueList(env.OTEL_EXPORTER_OTLP_HEADERS),
    parseKeyValueList(env.OTEL_EXPORTER_OTLP_TRACES_HEADERS),
  );
  const ingestionKey =
    bearerToken(getHeader(headers, "authorization")) ??
    asNonEmptyString(env.INGESTION_KEY);
  if (!ingestionKey) return null;

  const resourceAttributes = parseResourceAttributes(env.OTEL_RESOURCE_ATTRIBUTES);
  const serviceName =
    asNonEmptyString(env.OTEL_SERVICE_NAME) ??
    asNonEmptyString(resourceAttributes["service.name"]) ??
    asNonEmptyString(env.SOFTPROBE_SERVICE_NAME) ??
    asNonEmptyString(env.SOFTPROBE_AGENT_NAME);
  if (serviceName) resourceAttributes["service.name"] = serviceName;
  const agentName =
    asNonEmptyString(env.SOFTPROBE_AGENT_NAME) ??
    asNonEmptyString(resourceAttributes["agent.name"]);
  if (agentName) resourceAttributes["agent.name"] = agentName;
  const environment =
    asNonEmptyString(resourceAttributes["deployment.environment.name"]) ??
    asNonEmptyString(env.SOFTPROBE_ENVIRONMENT);
  const otlp = resolveEnvOtlp(env, DEFAULT_THELAKE_BASE_URL);
  const baseUrl = asNonEmptyString(env.SOFTPROBE_BASE_URL) ?? defaultScoreBaseUrl(otlp.tracesEndpoint);

  return {
    ingestionKey,
    baseUrl,
    otlpEndpoint: otlp.tracesEndpoint,
    otlp,
    ...(Object.keys(resourceAttributes).length ? { resourceAttributes } : {}),
    environment,
    sessionId: asNonEmptyString(env.SOFTPROBE_SESSION_ID),
    userId: asNonEmptyString(env.SOFTPROBE_USER_ID),
    serviceName,
    ...(agentName ? { agentName } : {}),
  };
}

/** Parse and validate a direct Softprobe config object (JSON, host plugin config, etc.). */
export function resolveSoftprobeConfigFromObject(
  raw: unknown,
  { allowMissingIngestionKey = false }: { allowMissingIngestionKey?: boolean } = {},
): ResolvedSoftprobeConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new MissingSoftprobeCredentialsError("Invalid Softprobe config object");
  }
  const obj = raw as Record<string, unknown>;
  const ingestionKey = asNonEmptyString(obj.ingestionKey);
  const rawResourceAttributes = resourceAttributesFromObject(
    obj.resourceAttributes ?? obj.resource_attributes,
  );
  const environment =
    asNonEmptyString(rawResourceAttributes?.["deployment.environment.name"]) ??
    asNonEmptyString(obj.environment);
  const rawBaseUrl = obj.baseUrl ?? obj.base_url;
  if (!ingestionKey && !allowMissingIngestionKey) {
    throw new MissingSoftprobeCredentialsError(
      "ingestionKey is required",
    );
  }
  const rawOtlp = obj.otlp && typeof obj.otlp === "object" && !Array.isArray(obj.otlp)
    ? obj.otlp as Record<string, unknown>
    : {};
  const endpoint = asNonEmptyString(rawOtlp.endpoint);
  const tracesEndpoint = asNonEmptyString(
    rawOtlp.tracesEndpoint ?? rawOtlp.traces_endpoint,
  );
  const legacyEndpoint = asNonEmptyString(obj.otlpEndpoint ?? obj.otlp_endpoint);
  const otlpEndpoint = tracesEndpoint ?? legacyEndpoint ??
    deriveOtlpEndpoint(endpoint ?? DEFAULT_THELAKE_BASE_URL);
  const baseUrl = rawBaseUrl === undefined
    ? defaultScoreBaseUrl(otlpEndpoint)
    : asNonEmptyString(rawBaseUrl);
  if (!baseUrl) {
    throw new MissingSoftprobeCredentialsError("baseUrl must be non-empty when provided");
  }
  const protocol = validateOtlpProtocol(rawOtlp.protocol);
  const otlpHeaders = headersFromObject(rawOtlp.headers);
  const serviceName =
    asNonEmptyString(obj.serviceName ?? obj.service_name) ??
    asNonEmptyString(rawResourceAttributes?.["service.name"]);
  const agentName =
    asNonEmptyString(obj.agentName ?? obj.agent_name) ??
    asNonEmptyString(rawResourceAttributes?.["agent.name"]);
  const resourceAttributes: ResourceAttributes | undefined =
    rawResourceAttributes || agentName
      ? {
          ...(rawResourceAttributes ?? {}),
          ...(agentName && rawResourceAttributes?.["agent.name"] === undefined
            ? { "agent.name": agentName }
            : {}),
        }
      : undefined;

  return {
    ingestionKey: ingestionKey ?? "",
    baseUrl,
    otlpEndpoint,
    otlp: {
      ...(endpoint ? { endpoint } : {}),
      tracesEndpoint: otlpEndpoint,
      protocol,
      ...(otlpHeaders ? { headers: otlpHeaders } : {}),
    },
    ...(resourceAttributes ? { resourceAttributes } : {}),
    environment,
    sessionId: asNonEmptyString(obj.sessionId ?? obj.session_id),
    userId: asNonEmptyString(obj.userId ?? obj.user_id),
    serviceName,
    ...(agentName ? { agentName } : {}),
  };
}
