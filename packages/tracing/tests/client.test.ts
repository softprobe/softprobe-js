import {
  InMemorySpanExporter,
  type ReadableSpan,
} from "@opentelemetry/sdk-trace-base";
import { context, ROOT_CONTEXT, trace, type Context, type ContextManager } from "@opentelemetry/api";
import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, describe, expect, it } from "vitest";
import { SoftprobeClient } from "../src/client.js";
import { normalizeReadableSpans } from "../src/normalize.js";
import { redactValue } from "../src/redaction.js";
import { buildScoreRequest } from "../src/scores.js";
import type { ScoreRequest, ScoreTransport } from "../src/types.js";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
/** Prefer authoritative fixtures from sp-llm when SOFTPROBE_CONTRACTS_ROOT is set. */
const contractsRoot = process.env.SOFTPROBE_CONTRACTS_ROOT
  ? process.env.SOFTPROBE_CONTRACTS_ROOT
  : join(root, "contracts");
const fixtures = join(contractsRoot, "fixtures");

class MemoryScoreTransport implements ScoreTransport {
  requests: ScoreRequest[] = [];
  async createScore(request: ScoreRequest): Promise<void> {
    this.requests.push(request);
  }
}

async function createClient(overrides: {
  redactKeys?: string[];
  sessionId?: string;
  userId?: string;
  tags?: string[];
} = {}) {
  const exporter = new InMemorySpanExporter();
  const scores = new MemoryScoreTransport();
  const client = new SoftprobeClient({
    ingestionKey: "test-key",
    baseUrl: "http://127.0.0.1:8091",
    otlpEndpoint: "http://127.0.0.1:8091/v1/traces",
    serviceName: "softprobe-sdk-contract",
    serviceVersion: "0.1.0",
    environment: "test",
    sessionId: overrides.sessionId,
    userId: overrides.userId,
    tags: overrides.tags,
    redactKeys: overrides.redactKeys,
    spanExporter: exporter,
    scoreTransport: scores,
    useSimpleProcessor: true,
  });
  return { client, exporter, scores };
}

afterEach(async () => {
  // ensure no leftover global provider between tests handled in shutdown
});

describe("SoftprobeClient configuration", () => {
  it("rejects missing Ingestion Key", () => {
    expect(
      () =>
        new SoftprobeClient({
          ingestionKey: "",
          baseUrl: "http://localhost",
        }),
    ).toThrow(/ingestionKey/);
  });

  it("exports without authorization only at an explicit endpoint when enabled", async () => {
    expect(() => new SoftprobeClient({ allowUnauthenticatedIngest: true })).toThrow(/explicit HTTP/);
    expect(() => new SoftprobeClient({
      allowUnauthenticatedIngest: true,
      otlp: { tracesEndpoint: "http://user:password@127.0.0.1/v1/traces" },
    })).toThrow(/explicit HTTP/);
    const requests: Array<{ path?: string; authorization?: string; bytes: number }> = [];
    const server = createServer((request, response) => {
      let bytes = 0;
      request.on("data", (chunk) => { bytes += chunk.length; });
      request.on("end", () => {
        requests.push({ path: request.url, authorization: request.headers.authorization, bytes });
        response.writeHead(200).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no test server port");
    const client = new SoftprobeClient({
      allowUnauthenticatedIngest: true,
      otlp: { tracesEndpoint: `http://127.0.0.1:${address.port}/v1/traces` },
    });
    try {
      client.startAgent({ name: "agent", root: true, sessionId: "synthetic-local" }).end();
      await client.forceFlush();
      expect(requests).toEqual([{ path: "/v1/traces", authorization: undefined, bytes: expect.any(Number) }]);
      expect(requests[0]?.bytes).toBeGreaterThan(0);
    } finally {
      await client.shutdown();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("accepts a score API base without requiring an OTLP endpoint", async () => {
    const exporter = new InMemorySpanExporter();
    const client = new SoftprobeClient({
      ingestionKey: "test-key",
      baseUrl: "http://127.0.0.1:8091",
      spanExporter: exporter,
      useSimpleProcessor: true,
    });
    client.startObservation({ name: "ping", asType: "span" }).end();
    await client.forceFlush();
    expect(exporter.getFinishedSpans()).toHaveLength(1);
    await client.shutdown();
  });

  it("defaults baseUrl to production TheLake when given an Ingestion Key", async () => {
    const exporter = new InMemorySpanExporter();
    const client = new SoftprobeClient({
      ingestionKey: "spk_test_alias",
      spanExporter: exporter,
      useSimpleProcessor: true,
    });
    client.startObservation({ name: "default-base-url", asType: "span" }).end();
    await client.forceFlush();
    expect(exporter.getFinishedSpans()).toHaveLength(1);
    await client.shutdown();
  });

  it("accepts Ingestion Key and direct resource attributes", async () => {
    const exporter = new InMemorySpanExporter();
    const client = new SoftprobeClient({
      ingestionKey: "staging-key",
      otlp: {
        tracesEndpoint:
          "https://explorer-staging.softprobe.ai/api/thelake/v1/traces",
        protocol: "http/protobuf",
        headers: { "x-direct": "yes" },
      },
      resourceAttributes: {
        "deployment.environment.name": "staging",
        "custom.region": "us-west",
      },
      spanExporter: exporter,
      useSimpleProcessor: true,
    });

    client.startObservation({ name: "direct-config", asType: "span" }).end();
    await client.forceFlush();
    expect(exporter.getFinishedSpans()[0]?.resource.attributes).toMatchObject({
      "deployment.environment.name": "staging",
      "custom.region": "us-west",
    });
    await client.shutdown();
  });

  it("exports to the exact direct traces endpoint with OTLP-only headers", async () => {
    const requests: Array<{
      path: string | undefined;
      authorization: string | undefined;
      customHeader: string | undefined;
    }> = [];
    const server = createServer((request, response) => {
      requests.push({
        path: request.url,
        authorization: request.headers.authorization,
        customHeader: request.headers["x-otlp-only"] as string | undefined,
      });
      request.resume();
      response.writeHead(200).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no test server port");
    const client = new SoftprobeClient({
      ingestionKey: "staging-key",
      otlp: {
        tracesEndpoint: `http://127.0.0.1:${address.port}/custom/v1/traces`,
        protocol: "http/protobuf",
        headers: { "x-otlp-only": "trace-export" },
      },
      useSimpleProcessor: true,
    });

    try {
      client.startObservation({ name: "endpoint-config", asType: "span" }).end();
      await client.forceFlush();
      expect(requests).toEqual([
        {
          path: "/custom/v1/traces",
          authorization: "Bearer staging-key",
          customHeader: "trace-export",
        },
      ]);
    } finally {
      await client.shutdown();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it("reads standard OTLP environment settings and sends them on export", async () => {
    const requests: Array<{
      path: string | undefined;
      authorization: string | undefined;
      customHeader: string | undefined;
    }> = [];
    const server = createServer((request, response) => {
      requests.push({
        path: request.url,
        authorization: request.headers.authorization,
        customHeader: request.headers["x-otel-common"] as string | undefined,
      });
      request.resume();
      response.writeHead(200).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no test server port");
    const variables = [
      "INGESTION_KEY",
      "INGESTION_KEY",
      "SOFTPROBE_BASE_URL",
      "OTEL_EXPORTER_OTLP_ENDPOINT",
      "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
      "OTEL_EXPORTER_OTLP_HEADERS",
      "OTEL_EXPORTER_OTLP_TRACES_HEADERS",
      "OTEL_EXPORTER_OTLP_PROTOCOL",
      "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL",
      "OTEL_RESOURCE_ATTRIBUTES",
      "OTEL_SERVICE_NAME",
    ];
    const previous = Object.fromEntries(
      variables.map((name) => [name, process.env[name]]),
    );
    for (const name of variables) delete process.env[name];
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT =
      `http://127.0.0.1:${address.port}/otel/v1/traces`;
    process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS =
      "Authorization=Bearer env-ingestion-key,x-otel-common=trace-export";
    process.env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL = "http/protobuf";
    process.env.OTEL_RESOURCE_ATTRIBUTES = "deployment.environment.name=staging";
    let client: SoftprobeClient | undefined;

    try {
      client = SoftprobeClient.fromEnv({
        scoreTransport: new MemoryScoreTransport(),
        useSimpleProcessor: true,
        retryExport: false,
      });
      client.startObservation({ name: "otel-env-config", asType: "span" }).end();
      await client.forceFlush();
      expect(requests).toEqual([{
        path: "/otel/v1/traces",
        authorization: "Bearer env-ingestion-key",
        customHeader: "trace-export",
      }]);
    } finally {
      await client?.shutdown();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      for (const name of variables) {
        const value = previous[name];
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("emits agent.name resource attribute from options, SOFTPROBE_AGENT_NAME, and OTEL_RESOURCE_ATTRIBUTES", async () => {
    const exporter = new InMemorySpanExporter();
    const directClient = new SoftprobeClient({
      ingestionKey: "spk_direct",
      serviceName: "travel-api",
      agentName: "concierge-agent",
      spanExporter: exporter,
      useSimpleProcessor: true,
      registerProvider: false,
    });
    directClient.startObservation({ name: "direct-agent", asType: "span" }).end();
    await directClient.forceFlush();
    expect(exporter.getFinishedSpans()[0]?.resource.attributes).toMatchObject({
      "service.name": "travel-api",
      "agent.name": "concierge-agent",
    });
    await directClient.shutdown();

    const prevAgentName = process.env.SOFTPROBE_AGENT_NAME;
    const prevKey = process.env.INGESTION_KEY;
    const prevService = process.env.OTEL_SERVICE_NAME;
    process.env.INGESTION_KEY = "spk_env";
    process.env.OTEL_SERVICE_NAME = "billing-api";
    process.env.SOFTPROBE_AGENT_NAME = "refund-agent";
    const envExporter = new InMemorySpanExporter();
    let envClient: SoftprobeClient | undefined;
    try {
      envClient = SoftprobeClient.fromEnv({
        spanExporter: envExporter,
        useSimpleProcessor: true,
        registerProvider: false,
      });
      envClient.startObservation({ name: "env-agent", asType: "span" }).end();
      await envClient.forceFlush();
      expect(envExporter.getFinishedSpans()[0]?.resource.attributes).toMatchObject({
        "service.name": "billing-api",
        "agent.name": "refund-agent",
      });
    } finally {
      await envClient?.shutdown();
      if (prevAgentName === undefined) delete process.env.SOFTPROBE_AGENT_NAME;
      else process.env.SOFTPROBE_AGENT_NAME = prevAgentName;
      if (prevKey === undefined) delete process.env.INGESTION_KEY;
      else process.env.INGESTION_KEY = prevKey;
      if (prevService === undefined) delete process.env.OTEL_SERVICE_NAME;
      else process.env.OTEL_SERVICE_NAME = prevService;
    }
  });
});

describe("historical timestamps", () => {
  it("honors startTime on start and endTime on end", async () => {
    const { client, exporter } = await createClient();
    const startMs = Date.parse("2024-07-19T12:00:00.000Z");
    const endMs = Date.parse("2024-07-19T12:00:05.000Z");
    const agent = client.startAgent({
      name: "opencode.turn",
      startTime: startMs,
    });
    const generation = client.startGeneration({
      name: "opencode.generation",
      parent: agent,
      startTime: new Date(startMs + 100),
    });
    generation.end({ endTime: endMs });
    agent.end({ endTime: endMs + 50 });
    await client.forceFlush();
    const spans = exporter.getFinishedSpans();
    const byName = Object.fromEntries(spans.map((s) => [s.name, s]));
    expect(byName["opencode.turn"].startTime[0]).toBe(
      Math.floor(startMs / 1000),
    );
    expect(byName["opencode.generation"].startTime[0]).toBe(
      Math.floor((startMs + 100) / 1000),
    );
    expect(byName["opencode.generation"].endTime[0]).toBe(
      Math.floor(endMs / 1000),
    );
    expect(byName["opencode.turn"].endTime[0]).toBe(
      Math.floor((endMs + 50) / 1000),
    );
    await client.shutdown();
  });
});

describe("nesting and context", () => {
  it("propagates parent/child relationships", async () => {
    const { client, exporter } = await createClient();
    await client.withObservation({ name: "parent", asType: "agent" }, async () => {
      await client.withObservation({ name: "child", asType: "tool" }, async () => {
        return "ok";
      });
    });
    await client.forceFlush();
    const spans = normalizeReadableSpans(exporter.getFinishedSpans());
    const child = spans.find((s) => s.name === "child");
    expect(child?.parent_name).toBe("parent");
    await client.shutdown();
  });

  it("root: true detaches from the ambient span and starts a new trace", async () => {
    // Simulate a host application with its own global OTel ContextManager.
    const als = new AsyncLocalStorage<Context>();
    const cm: ContextManager = {
      active: () => als.getStore() ?? ROOT_CONTEXT,
      with: (c, fn, thisArg, ...args) =>
        als.run(c, () => Reflect.apply(fn, thisArg, args)),
      bind: <T>(c: Context, target: T): T =>
        typeof target === "function"
          ? (((...args: unknown[]) =>
              als.run(c, () =>
                Reflect.apply(target as (...a: unknown[]) => unknown, undefined, args),
              )) as unknown as T)
          : target,
      enable() {
        return this;
      },
      disable() {
        als.disable();
        return this;
      },
    };
    context.setGlobalContextManager(cm.enable());
    const { client, exporter } = await createClient();
    try {
      const ambient = client.startAgent({ name: "ambient" });
      const ctx = trace.setSpan(context.active(), ambient.otelSpan);
      let adoptedTraceId: string | undefined;
      let detached: ReturnType<typeof client.startAgent> | undefined;
      context.with(ctx, () => {
        adoptedTraceId = client.startAgent({ name: "adopted" }).traceId;
        detached = client.startAgent({ name: "detached", root: true });
      });
      expect(adoptedTraceId).toBe(ambient.traceId);
      expect(detached!.traceId).not.toBe(ambient.traceId);
      detached!.end();
      ambient.end();
      await client.forceFlush();
      const raw = exporter.getFinishedSpans();
      const detachedSpan = raw.find((s) => s.name === "detached")!;
      expect(detachedSpan.parentSpanId).toBeUndefined();
    } finally {
      await client.shutdown();
      context.disable();
    }
  });

  it("startTool applies defaults and normalizes unknown kinds", async () => {
    const { client, exporter } = await createClient();
    const tool = client.startTool({ name: "lookup" });
    tool.end();
    const custom = client.startTool({
      name: "custom.run",
      toolName: "custom",
      toolCallId: "call_custom_1",
      kind: "not-a-kind",
      index: 2,
      mcpServer: "srv",
      mcpTool: "srv.tool",
    });
    custom.end();
    await client.forceFlush();
    const spans = normalizeReadableSpans(exporter.getFinishedSpans());
    const byName = Object.fromEntries(spans.map((s) => [s.name, s]));
    expect(byName.lookup.observation_type).toBe("tool");
    expect(byName.lookup.attributes["gen_ai.tool.name"]).toBe("lookup");
    expect(byName.lookup.attributes["sp.tool.kind"]).toBe("function");
    expect(byName.lookup.attributes["sp.tool.status"]).toBe("ok");
    expect(byName.lookup.attributes["gen_ai.tool.call.id"]).toBeUndefined();
    expect(byName["custom.run"].attributes["gen_ai.tool.name"]).toBe("custom");
    expect(byName["custom.run"].attributes["gen_ai.tool.call.id"]).toBe(
      "call_custom_1",
    );
    expect(byName["custom.run"].attributes["sp.tool.kind"]).toBe("other");
    expect(byName["custom.run"].attributes["sp.tool.index"]).toBe(2);
    expect(byName["custom.run"].attributes["sp.mcp.server"]).toBe("srv");
    expect(byName["custom.run"].attributes["sp.mcp.tool"]).toBe("srv.tool");
    await client.shutdown();
  });

  it("marks ERROR status on scoped helper exceptions", async () => {
    const { client, exporter } = await createClient();
    await expect(
      client.withObservation({ name: "boom", asType: "span" }, async () => {
        throw new Error("fail");
      }),
    ).rejects.toThrow("fail");
    await client.forceFlush();
    const spans = normalizeReadableSpans(exporter.getFinishedSpans());
    expect(spans[0]?.status_code).toBe("ERROR");
    expect(spans[0]?.status_message).toBe("fail");
    await client.shutdown();
  });
});

describe("observation types and generation mapping", () => {
  it("emits all canonical observation types matching contract fixture", async () => {
    const expected = JSON.parse(
      readFileSync(join(fixtures, "expected-nested-spans.json"), "utf8"),
    );
    const { client, exporter } = await createClient();

    await client.withObservation(
      {
        name: "agent.run",
        asType: "agent",
        sessionId: "sess-contract-1",
        userId: "user-contract-1",
        tags: ["contract", "nested"],
        input: { goal: "answer question" },
      },
      async () => {
        await client.withObservation(
          {
            name: "chain.plan",
            asType: "chain",
            sessionId: "sess-contract-1",
          },
          async () => {
          await client.withObservation(
            {
              name: "retriever.search",
              asType: "retriever",
              input: { query: "docs" },
              output: { docs: ["a", "b"] },
            },
            async () => {
              const emb = client.startEmbedding({
                name: "embedding.encode",
                attributes: {
                  "gen_ai.request.model": "text-embedding-3-small",
                  "gen_ai.usage.input_tokens": 12,
                  "gen_ai.usage.total_tokens": 12,
                },
              });
              emb.end();
            },
          );
        });

        await client.withGeneration(
          {
            name: "generation.answer",
            sessionId: "sess-contract-1",
            model: "gpt-4o-mini",
            provider: "openai",
            operationName: "chat",
            modelParameters: { temperature: 0.2, maxTokens: 128 },
            usage: { inputTokens: 100, outputTokens: 25, totalTokens: 125 },
            cost: { input: 0.0001, output: 0.0002, total: 0.0003 },
            prompt: { name: "answer", version: 1 },
            input: { messages: [{ role: "user", content: "hi" }] },
            output: {
              content: null,
              tool_calls: [
                {
                  id: "call_lookup_1",
                  name: "lookup",
                  arguments: '{"name":"lookup"}',
                },
              ],
            },
            promptEvent: [{ role: "user", content: "hi" }],
            completionEvent: [
              {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_lookup_1",
                    name: "lookup",
                    arguments: '{"name":"lookup"}',
                  },
                ],
              },
            ],
            inferenceDetails: { provider: "openai", model: "gpt-4o-mini" },
            attributes: {
              "sp.tool.available_names": ["lookup"],
              "sp.tool.available_count": 1,
              "sp.tool.call_names": ["lookup"],
              "sp.tool.call_count": 1,
              "sp.tool.call_ids": ["call_lookup_1"],
            },
          },
          async (generation) => {
            generation.update({
              responseModel: "gpt-4o-mini-2024-07-18",
              responseId: "chatcmpl-contract-1",
              finishReasons: ["tool_calls"],
            });
            const tool = client.startTool({
              name: "tool.lookup",
              toolName: "lookup",
              toolCallId: "call_lookup_1",
              kind: "function",
              status: "ok",
              index: 0,
              parent: generation,
              input: { name: "lookup" },
              output: { ok: true },
            });
            tool.addContentEvent("gen_ai.tool.message", {
              role: "tool",
              name: "lookup",
              tool_call_id: "call_lookup_1",
              content: "ok",
            });
            tool.end();
          },
        );

        client.startEvaluator({
          name: "evaluator.quality",
          output: { score: 0.9 },
        }).end();
        client.startGuardrail({
          name: "guardrail.check",
          output: { passed: true },
        }).end();
        client.startObservation({ name: "span.helper", asType: "span" }).end();
      },
    );

    await client.forceFlush();
    const actual = normalizeReadableSpans(exporter.getFinishedSpans());
    const expectedSorted = [...expected].sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    expect(actual).toEqual(expectedSorted);
    await client.shutdown();
  });
});

describe("privacy", () => {
  it("redacts sensitive keys", () => {
    const privacy = JSON.parse(
      readFileSync(join(fixtures, "privacy-redaction.json"), "utf8"),
    );
    expect(redactValue(privacy.exampleInput, privacy.redactKeys)).toEqual(
      privacy.exampleOutputCaptured,
    );
  });
});

describe("scores", () => {
  it("validates and sends score payloads matching fixtures", async () => {
    const expected = JSON.parse(
      readFileSync(join(fixtures, "expected-scores.json"), "utf8"),
    );
    const { client, scores } = await createClient();
    for (const score of expected) {
      await client.createScore({
        scoreId: score.score_id,
        timestamp: score.timestamp,
        traceId: score.trace_id ?? undefined,
        spanId: score.span_id ?? undefined,
        sessionId: score.session_id ?? undefined,
        name: score.name,
        dataType: score.data_type,
        numericValue: score.numeric_value ?? undefined,
        stringValue: score.string_value ?? undefined,
        booleanValue: score.boolean_value ?? undefined,
        source: score.source,
        comment: score.comment ?? undefined,
        configId: score.config_id ?? undefined,
        authorId: score.author_id ?? undefined,
        metadata: score.metadata,
      });
    }
    expect(scores.requests).toEqual(expected);
    await client.shutdown();
  });

  it("rejects invalid scores before transport", () => {
    expect(() =>
      buildScoreRequest({
        scoreId: "x",
        name: "n",
        dataType: "numeric",
        source: "api",
      }),
    ).toThrow(/target/);
  });
});

describe("lifecycle", () => {
  it("supports forceFlush, double-end, and shutdown no-op", async () => {
    const { client, exporter } = await createClient();
    const obs = client.startObservation({ name: "life", asType: "span" });
    obs.end();
    obs.end();
    await client.forceFlush();
    expect(exporter.getFinishedSpans()).toHaveLength(1);
    await client.shutdown();
    await client.shutdown();
  });
});

describe("status helpers", () => {
  it("exposes finished spans for exporters", async () => {
    const { client, exporter } = await createClient();
    client.startObservation({ name: "a", asType: "event" }).end();
    await client.forceFlush();
    const spans: ReadableSpan[] = exporter.getFinishedSpans();
    expect(spans[0]?.name).toBe("a");
    await client.shutdown();
  });
});

describe("integer OTLP timestamps", () => {
  it("never ends spans with float/NaN hrTime components", async () => {
    const exporter = new InMemorySpanExporter();
    const client = new SoftprobeClient({
      ingestionKey: "pk",
      baseUrl: "http://127.0.0.1:8091",
      otlpEndpoint: "http://127.0.0.1:8091/v1/traces",
      spanExporter: exporter,
      useSimpleProcessor: true,
      registerProvider: false,
    });
    const agent = client.startAgent({ name: "turn", startTime: Number.NaN });
    agent.end({ endTime: Number.NaN }); // non-finite end must not bare-end
    const tool = client.startTool({
      name: "read",
      toolName: "read",
      startTime: Date.now() + 0.9,
    });
    tool.end({ endTime: Date.now() + 1.1 });
    await client.forceFlush();
    for (const span of exporter.getFinishedSpans()) {
      expect(Number.isInteger(span.startTime[0])).toBe(true);
      expect(Number.isInteger(span.startTime[1])).toBe(true);
      expect(Number.isInteger(span.endTime[0])).toBe(true);
      expect(Number.isInteger(span.endTime[1])).toBe(true);
      expect(Number.isFinite(span.startTime[0])).toBe(true);
      expect(Number.isFinite(span.startTime[1])).toBe(true);
      // Proto path: BigInt must accept both components
      expect(() => BigInt(span.startTime[0])).not.toThrow();
      expect(() => BigInt(span.startTime[1])).not.toThrow();
      expect(() => BigInt(span.endTime[0])).not.toThrow();
      expect(() => BigInt(span.endTime[1])).not.toThrow();
    }
    await client.shutdown();
  });
});
