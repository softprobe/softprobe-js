export interface RootAdmission {
  readonly traceId: string;
  readonly parentSpanId: string;
  readonly origin: string;
  readonly method: "POST";
  readonly path: string;
}

/** The authenticated relay client checks the envelope, generation, deadline and RPC identity. */
export interface Registration {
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

export interface WebAttempt {
  readonly sessionId: string;
  post(path: string, data: unknown): Promise<{
    status(): number;
    json(): Promise<unknown>;
    dispose(): Promise<void>;
  }>;
  stop(): Promise<void>;
}
