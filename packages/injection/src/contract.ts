export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export type Target = {
  entry: string;
  service: string;
  path: string;
};

export type Decision =
  | { kind: "json"; status: number; body: Json }
  | { kind: "raw"; status: number; body: string; mediaType: string }
  | { kind: "timeout"; phase: "read" }
  | { kind: "fail"; reason: string };

export type Call = {
  id: string;
  spanId: string;
  client: string;
  method: string;
  url: string;
  headers: Record<string, string>;
  bodyState: "json" | "absent" | "unsupported" | "truncated" | "redacted";
  present: readonly string[];
  json: unknown;
};

export type Context<Operation extends string> = {
  sessionId: string;
  traceId: string;
  replayId: string;
  entry: { service: string; method: string; path: string; query: Record<string, string>; headers: Record<string, string> };
  operation: Operation;
  call: Call;
  attempt: number;
  sample(name: string): Json;
  reply(status: number, json: Json): Decision;
  raw(status: number, text: string, mediaType: string): Decision;
  timeout(phase: "read"): Decision;
  fail(reason: string): Decision;
};

export type ExpectedAttempt<Operation extends string> = {
  operation: Operation;
  outcome: number | "timeout";
  attempt?: number;
};

export type Delivery<Operation extends string> = {
  sessionId: string;
  traceId: string;
  replayId: string;
  callId: string;
  operation: Operation;
  attempt: number;
  outcome: number | "timeout" | "blocked";
  selectedDigest: string;
  deliveredDigest: string;
};

export type Run<Operation extends string> = {
  sessionId: string;
  post(path: string, json: Json): Promise<{ status: number; json: unknown }>;
  verify(expected: ExpectedAttempt<Operation>[]): Promise<Delivery<Operation>[]>;
  history(): Delivery<Operation>[];
  stop(): Promise<void>;
};
