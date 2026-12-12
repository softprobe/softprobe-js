import http from "node:http";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  ROOT_CONTEXT,
  context as otelContext,
  propagation as otelPropagation,
  trace as otelTrace,
  type Context,
  type ContextManager,
} from "@opentelemetry/api";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace-base";
import {
  SoftprobeClient,
  resolveActiveOutboundSpanContext,
  withAttributes,
} from "@softprobe/tracing";
import { describe, expect, it } from "vitest";
import {
  createSoftprobeObservationAttributes,
  initVercelAiTelemetry,
  installIncomingHttpContextPropagation,
  SoftprobeVercelAiSdkIntegration,
  SoftprobeVercelAiSpanProcessor,
} from "../src/integration.js";

describe("createSoftprobeObservationAttributes", () => {
  it("maps language model spans to generation and links prompts", () => {
    const attrs = createSoftprobeObservationAttributes({
      spanType: "languageModel",
      runtimeContext: {
        route: "weather",
        softprobePrompt: { name: "weather-chat", version: 3 },
      },
    });
    expect(attrs["sp.observation.type"]).toBe("generation");
    expect(attrs["sp.prompt.name"]).toBe("weather-chat");
    expect(attrs["sp.prompt.version"]).toBe(3);
    expect(attrs["sp.metadata.route"]).toBe("weather");
  });

  it("maps tool spans and skips fallback prompts", () => {
    const attrs = createSoftprobeObservationAttributes({
      spanType: "tool.call",
      runtimeContext: {
        softprobePrompt: {
          name: "ignored",
          version: 1,
          isFallback: true,
        },
        toolName: "lookup",
        toolCallId: "call_lookup_1",
      },
    });
    expect(attrs["sp.observation.type"]).toBe("tool");
    expect(attrs["sp.prompt.name"]).toBeUndefined();
    expect(attrs["gen_ai.tool.name"]).toBe("lookup");
    expect(attrs["gen_ai.tool.call.id"]).toBe("call_lookup_1");
    expect(attrs["sp.tool.kind"]).toBe("function");
  });

  it("maps operation spans to agent and populates session and user identity attributes", () => {
    const attrs = createSoftprobeObservationAttributes({
      spanType: "operation",
      operationId: "ai.generateText",
      runtimeContext: {
        sessionId: "ses_travel_01",
        userId: "usr_ada",
      },
    });
    expect(attrs["sp.observation.type"]).toBe("agent");
    expect(attrs["session.id"]).toBe("ses_travel_01");
    expect(attrs["sp.session.id"]).toBe("ses_travel_01");
    expect(attrs["gen_ai.conversation.id"]).toBe("ses_travel_01");
    expect(attrs["user.id"]).toBe("usr_ada");
    expect(attrs["sp.user.id"]).toBe("usr_ada");
  });

  it("automatically propagates incoming HTTP traceparent and sessionId without runtimeContext", async () => {
    const client = new SoftprobeClient({ ingestionKey: "spk_test_auto" });
    installIncomingHttpContextPropagation();

    let capturedAttrs: Record<string, unknown> = {};
    let capturedTraceId: string | undefined;
    let capturedSpanId: string | undefined;

    const server = http.createServer(async (_req, res) => {
      await Promise.resolve();
      const spanCtx = resolveActiveOutboundSpanContext();
      capturedTraceId = spanCtx?.traceId;
      capturedSpanId = spanCtx?.spanId;
      capturedAttrs = createSoftprobeObservationAttributes({
        spanType: "operation",
        operationId: "ai.generateText",
      });
      res.writeHead(200);
      res.end("ok");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const res = await fetch(
        `http://127.0.0.1:${port}/agent/api/sessions/ses_auto_99/messages`,
        {
          method: "POST",
          headers: {
            traceparent:
              "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
          },
        },
      );
      expect(res.status).toBe(200);
      expect(capturedTraceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
      expect(capturedSpanId).toBe("00f067aa0ba902b7");
      expect(capturedAttrs["sp.observation.type"]).toBe("agent");
      expect(capturedAttrs["session.id"]).toBe("ses_auto_99");
      expect(capturedAttrs["sp.session.id"]).toBe("ses_auto_99");
      expect(capturedAttrs["gen_ai.conversation.id"]).toBe("ses_auto_99");

      // Also verify inbound HTTP baggage (`session.id`, `user.id`) enriches
      // attributes under default `registerProvider: false` (NO global ContextManager!).
      capturedAttrs = {};
      const baggageRes = await fetch(`http://127.0.0.1:${port}/agent/api/chat`, {
        method: "POST",
        headers: {
          traceparent:
            "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
          baggage: "session.id=ses_http_baggage_07,user.id=usr_http_baggage_07",
        },
      });
      expect(baggageRes.status).toBe(200);
      expect(capturedAttrs["session.id"]).toBe("ses_http_baggage_07");
      expect(capturedAttrs["sp.session.id"]).toBe("ses_http_baggage_07");
      expect(capturedAttrs["gen_ai.conversation.id"]).toBe("ses_http_baggage_07");
      expect(capturedAttrs["user.id"]).toBe("usr_http_baggage_07");
      expect(capturedAttrs["sp.user.id"]).toBe("usr_http_baggage_07");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await client.shutdown();
    }
  });

  it("omits gen_ai.conversation.id and session.id when no session exists and resolves explicit, metadata, and baggage sessions", async () => {
    const standaloneAttrs = createSoftprobeObservationAttributes({
      spanType: "operation",
      operationId: "ai.generateText",
    });
    expect(standaloneAttrs["sp.observation.type"]).toBe("agent");
    expect(standaloneAttrs["session.id"]).toBeUndefined();
    expect(standaloneAttrs["sp.session.id"]).toBeUndefined();
    expect(standaloneAttrs["gen_ai.conversation.id"]).toBeUndefined();

    const metadataAttrs = createSoftprobeObservationAttributes({
      spanType: "operation",
      operationId: "ai.generateText",
      runtimeContext: {
        "ai.telemetry.metadata.conversationId": "conv_meta_42",
      },
    });
    expect(metadataAttrs["session.id"]).toBe("conv_meta_42");
    expect(metadataAttrs["sp.session.id"]).toBe("conv_meta_42");
    expect(metadataAttrs["gen_ai.conversation.id"]).toBe("conv_meta_42");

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
    otelContext.setGlobalContextManager(cm.enable());
    try {
      const baggageCtx = otelPropagation.setBaggage(
        otelContext.active(),
        otelPropagation.createBaggage({
          "session.id": { value: "ses_baggage_07" },
        }),
      );
      otelContext.with(baggageCtx, () => {
        const baggageAttrs = createSoftprobeObservationAttributes({
          spanType: "operation",
          operationId: "ai.generateText",
        });
        expect(baggageAttrs["session.id"]).toBe("ses_baggage_07");
        expect(baggageAttrs["sp.session.id"]).toBe("ses_baggage_07");
        expect(baggageAttrs["gen_ai.conversation.id"]).toBe("ses_baggage_07");
      });
    } finally {
      otelContext.disable();
    }

    const exporter = new InMemorySpanExporter();
    const telemetry = initVercelAiTelemetry({
      ingestionKey: "spk_test_semconv",
      serviceName: "travel-concierge-agent",
      agentName: "concierge-agent",
      otlp: {
        tracesEndpoint: "https://explorer-staging.softprobe.ai/api/thelake/v1/traces",
        protocol: "http/protobuf",
      },
      resourceAttributes: { "deployment.environment.name": "staging" },
      spanExporter: exporter,
      useSimpleProcessor: true,
      registerProvider: true,
    });
    try {
      const aiTracer = otelTrace.getTracer("ai");
      aiTracer.startActiveSpan(
        "ai.generateText",
        { attributes: { "ai.operationId": "ai.generateText" } },
        (span) => {
          span.end();
        },
      );

      withAttributes({ sessionId: "ses_propagated_11" }, () => {
        aiTracer.startActiveSpan(
          "ai.generateText",
          { attributes: { "ai.operationId": "ai.generateText" } },
          (span) => {
            span.end();
          },
        );
      });

      aiTracer.startActiveSpan(
        "ai.generateText",
        {
          attributes: {
            "ai.operationId": "ai.generateText",
            "ai.telemetry.metadata.sessionId": "ses_meta_22",
          },
        },
        (span) => {
          span.end();
        },
      );

      await telemetry.forceFlush();
      const spans = exporter.getFinishedSpans();
      expect(spans).toHaveLength(3);
      for (const span of spans) {
        expect(span.resource.attributes["service.name"]).toBe(
          "travel-concierge-agent",
        );
        expect(span.resource.attributes["agent.name"]).toBe(
          "concierge-agent",
        );
        expect(span.resource.attributes["deployment.environment.name"]).toBe(
          "staging",
        );
        expect(span.attributes["sp.observation.type"]).toBe("agent");
      }

      expect(spans[0]?.attributes["gen_ai.conversation.id"]).toBeUndefined();
      expect(spans[0]?.attributes["session.id"]).toBeUndefined();
      expect(spans[0]?.attributes["sp.session.id"]).toBeUndefined();

      expect(spans[1]?.attributes["gen_ai.conversation.id"]).toBe(
        "ses_propagated_11",
      );
      expect(spans[1]?.attributes["session.id"]).toBe("ses_propagated_11");
      expect(spans[1]?.attributes["sp.session.id"]).toBe("ses_propagated_11");

      expect(spans[2]?.attributes["gen_ai.conversation.id"]).toBe("ses_meta_22");
      expect(spans[2]?.attributes["session.id"]).toBe("ses_meta_22");
      expect(spans[2]?.attributes["sp.session.id"]).toBe("ses_meta_22");

      const integration = new SoftprobeVercelAiSdkIntegration({
        tracer: telemetry.tracer,
      });
      expect(() =>
        integration.onStart({ callId: "call_standalone" }),
      ).not.toThrow();
    } finally {
      await telemetry.shutdown();
      otelContext.disable();
      otelPropagation.disable();
    }
  });

  it("propagates W3C traceparent to outgoing fetch and http.request calls across async 202 background turns and direct routes while excluding OTLP collector uploads", async () => {
    const receivedJavaHeaders: Array<{ path: string; traceparent?: string }> = [];
    const receivedCollectorHeaders: Array<{ path: string; traceparent?: string }> = [];

    const javaServer = http.createServer((req, res) => {
      receivedJavaHeaders.push({
        path: req.url ?? "",
        traceparent:
          typeof req.headers.traceparent === "string"
            ? req.headers.traceparent
            : undefined,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });

    const collectorServer = http.createServer((req, res) => {
      receivedCollectorHeaders.push({
        path: req.url ?? "",
        traceparent:
          typeof req.headers.traceparent === "string"
            ? req.headers.traceparent
            : undefined,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });

    await Promise.all([
      new Promise<void>((resolve) => javaServer.listen(0, "127.0.0.1", resolve)),
      new Promise<void>((resolve) =>
        collectorServer.listen(0, "127.0.0.1", resolve),
      ),
    ]);

    const javaAddr = javaServer.address();
    const javaPort = typeof javaAddr === "object" && javaAddr ? javaAddr.port : 0;
    const collectorAddr = collectorServer.address();
    const collectorPort =
      typeof collectorAddr === "object" && collectorAddr ? collectorAddr.port : 0;

    const client = new SoftprobeClient({
      ingestionKey: "spk_test_e2e",
      baseUrl: `http://127.0.0.1:${collectorPort}/api/thelake`,
      otlp: {
        tracesEndpoint: `http://127.0.0.1:${collectorPort}/api/thelake/v1/traces`,
      },
      useSimpleProcessor: true,
    });
    installIncomingHttpContextPropagation();

    let toolSpanId = "";
    let backgroundDoneResolve!: () => void;
    const backgroundDone = new Promise<void>((resolve) => {
      backgroundDoneResolve = resolve;
    });

    const nodeGateway = http.createServer(async (req, res) => {
      if (req.url?.endsWith("/messages")) {
        // demo-ota server.mjs queues the AI turn on a timer after returning 202 Accepted.
        setTimeout(() => {
          void client.tracer.startActiveSpan(
            "execute_tool travel_search",
            async (toolSpan) => {
              toolSpanId = toolSpan.spanContext().spanId;
              await fetch(`http://127.0.0.1:${javaPort}/api/flights/search`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ fromCity: "LHR", toCity: "CDG" }),
              });
              await new Promise<void>((resolve, reject) => {
                const out = http.request(
                  `http://127.0.0.1:${javaPort}/api/flights/orders/query`,
                  { method: "POST" },
                  (resp) => {
                    resp.resume();
                    resp.on("end", () => resolve());
                  },
                );
                out.on("error", reject);
                out.end("{}");
              });
              await fetch(
                `http://127.0.0.1:${collectorPort}/api/thelake/v1/traces`,
                { method: "POST", body: "{}" },
              );
              toolSpan.end();
              backgroundDoneResolve();
            },
          );
        }, 25);
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ accepted: true }));
        return;
      }

      if (req.url?.endsWith("/pay")) {
        await fetch(`http://127.0.0.1:${javaPort}/api/flights/payandissue`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ bookingId: "BK1" }),
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ paid: true }));
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) =>
      nodeGateway.listen(0, "127.0.0.1", resolve),
    );

    try {
      const gwAddr = nodeGateway.address();
      const gwPort = typeof gwAddr === "object" && gwAddr ? gwAddr.port : 0;

      const msgRes = await fetch(
        `http://127.0.0.1:${gwPort}/agent/api/sessions/ses_live_1/messages`,
        {
          method: "POST",
          headers: {
            traceparent:
              "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
          },
        },
      );
      expect(msgRes.status).toBe(202);
      await backgroundDone;
      await client.forceFlush();

      const payRes = await fetch(
        `http://127.0.0.1:${gwPort}/agent/api/sessions/ses_live_1/pay`,
        {
          method: "POST",
          headers: {
            traceparent:
              "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01",
          },
        },
      );
      expect(payRes.status).toBe(200);

      expect(receivedJavaHeaders).toEqual([
        {
          path: "/api/flights/search",
          traceparent: `00-4bf92f3577b34da6a3ce929d0e0e4736-${toolSpanId}-01`,
        },
        {
          path: "/api/flights/orders/query",
          traceparent: `00-4bf92f3577b34da6a3ce929d0e0e4736-${toolSpanId}-01`,
        },
        {
          path: "/api/flights/payandissue",
          traceparent: "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01",
        },
      ]);

      expect(receivedCollectorHeaders.length).toBeGreaterThanOrEqual(2);
      for (const item of receivedCollectorHeaders) {
        expect(item.traceparent).toBeUndefined();
      }
    } finally {
      await Promise.all([
        new Promise<void>((resolve) => nodeGateway.close(() => resolve())),
        new Promise<void>((resolve) => javaServer.close(() => resolve())),
        new Promise<void>((resolve) => collectorServer.close(() => resolve())),
      ]);
      await client.shutdown();
    }
  });

  it("redacts sensitive keys inside JSON-serialized string attributes and events on Vercel AI SDK spans", async () => {
    const exporter = new InMemorySpanExporter();
    const telemetry = initVercelAiTelemetry({
      ingestionKey: "spk_test_redact",
      serviceName: "vercel-redact-test",
      spanExporter: exporter,
      useSimpleProcessor: true,
      registerProvider: false,
    });

    try {
      const tracer = telemetry.tracer!;
      tracer.startActiveSpan(
        "ai.generateText",
        {
          attributes: {
            "ai.operationId": "ai.generateText",
            "ai.telemetry.metadata.sessionId": "ses_redact_1",
            "ai.telemetry.metadata.secret": "meta-secret-val",
            "ai.telemetry.metadata.payload":
              '{"authorization":"Bearer meta-jwt","env":"staging"}',
            "ai.prompt.messages": JSON.stringify([
              {
                role: "user",
                content: '{"token":"prompt-tok-secret","msg":"check order"}',
              },
            ]),
          },
        },
        (parentSpan) => {
          tracer.startActiveSpan(
            "ai.toolCall",
            {
              attributes: {
                "ai.operationId": "ai.toolCall",
                "ai.toolCall.name": "lookup_order",
                "ai.toolCall.id": "call_v_1",
                "ai.toolCall.args":
                  '{"password":"vercel-secret-pw","query":"status"}',
              },
            },
            (toolSpan) => {
              toolSpan.setAttribute(
                "ai.toolCall.result",
                '{"api_key":"sk-tool-res-secret","orderId":"ord-42"}',
              );
              toolSpan.addEvent("gen_ai.tool.message", {
                content: '{"secret":"event-secret","ok":true}',
              });
              toolSpan.end();
            },
          );

          // Malformed JSON and plain non-JSON tool args must be preserved safely.
          tracer.startActiveSpan(
            "ai.toolCall",
            {
              attributes: {
                "ai.operationId": "ai.toolCall",
                "ai.toolCall.name": "raw_tool",
                "ai.toolCall.args": '{"password":"broken-json',
              },
            },
            (rawToolSpan) => {
              rawToolSpan.setAttribute("ai.toolCall.result", "plain non-json");
              rawToolSpan.end();
            },
          );

          parentSpan.setAttribute(
            "ai.response.toolCalls",
            JSON.stringify([
              {
                toolCallId: "call_v_1",
                toolName: "lookup_order",
                args: JSON.stringify({
                  password: "vercel-nested-pw",
                  orderId: "ord-42",
                }),
              },
            ]),
          );
          parentSpan.setAttribute("ai.usage.promptTokens", 42);
          parentSpan.setAttribute("gen_ai.usage.input_tokens", 42);
          parentSpan.end();
        },
      );

      await telemetry.forceFlush();
      const spans = exporter.getFinishedSpans();
      expect(spans).toHaveLength(3);

      const allJson = JSON.stringify(
        spans.map((s) => ({
          name: s.name,
          attributes: s.attributes,
          events: s.events,
        })),
      );
      expect(allJson).not.toContain("vercel-secret-pw");
      expect(allJson).not.toContain("sk-tool-res-secret");
      expect(allJson).not.toContain("vercel-nested-pw");
      expect(allJson).not.toContain("prompt-tok-secret");
      expect(allJson).not.toContain("meta-secret-val");
      expect(allJson).not.toContain("Bearer meta-jwt");
      expect(allJson).not.toContain("event-secret");

      const lookupSpan = spans.find(
        (s) => s.attributes["ai.toolCall.name"] === "lookup_order",
      )!;
      expect(
        JSON.parse(lookupSpan.attributes["ai.toolCall.args"] as string),
      ).toEqual({
        password: "[REDACTED]",
        query: "status",
      });
      expect(
        JSON.parse(lookupSpan.attributes["ai.toolCall.result"] as string),
      ).toEqual({
        api_key: "[REDACTED]",
        orderId: "ord-42",
      });
      expect(
        JSON.parse(
          lookupSpan.events[0]!.attributes!.content as string,
        ),
      ).toEqual({
        secret: "[REDACTED]",
        ok: true,
      });

      const rawSpan = spans.find(
        (s) => s.attributes["ai.toolCall.name"] === "raw_tool",
      )!;
      expect(rawSpan.attributes["ai.toolCall.args"]).toBe(
        '{"password":"broken-json',
      );
      expect(rawSpan.attributes["ai.toolCall.result"]).toBe("plain non-json");

      const genSpan = spans.find((s) => s.name === "ai.generateText")!;
      expect(genSpan.attributes["ai.telemetry.metadata.secret"]).toBe(
        "[REDACTED]",
      );
      expect(genSpan.attributes["sp.metadata.secret"]).toBe("[REDACTED]");
      expect(
        JSON.parse(genSpan.attributes["sp.metadata.payload"] as string),
      ).toEqual({
        authorization: "[REDACTED]",
        env: "staging",
      });
      const responseToolCalls = JSON.parse(
        genSpan.attributes["ai.response.toolCalls"] as string,
      ) as Array<{ args: string }>;
      expect(JSON.parse(responseToolCalls[0]!.args)).toEqual({
        password: "[REDACTED]",
        orderId: "ord-42",
      });
      const promptMsgs = JSON.parse(
        genSpan.attributes["ai.prompt.messages"] as string,
      ) as Array<{ content: string }>;
      expect(JSON.parse(promptMsgs[0]!.content)).toEqual({
        token: "[REDACTED]",
        msg: "check order",
      });
      // Non-secret usage & identity attributes remain intact.
      expect(genSpan.attributes["ai.usage.promptTokens"]).toBe(42);
      expect(genSpan.attributes["gen_ai.usage.input_tokens"]).toBe(42);
      expect(genSpan.attributes["session.id"]).toBe("ses_redact_1");
    } finally {
      await telemetry.shutdown();
    }
  });

  it("redacts sensitive runtimeContext metadata in createSoftprobeObservationAttributes before serializing objects", () => {
    const circularObj: Record<string, unknown> = {
      secret: "ctx-circular-secret",
      keep: 1,
    };
    circularObj.self = circularObj;

    const circularSecret: Record<string, unknown> = { raw: "never-serialize" };
    circularSecret.self = circularSecret;

    const attrs = createSoftprobeObservationAttributes({
      spanType: "tool.call",
      runtimeContext: {
        toolName: "lookup",
        password: circularSecret,
        payload: '{"api_key":"ctx-api-key","safe":"ok"}',
        nestedObj: { secret: "ctx-nested-secret", keep: 1 },
        circularObj,
        timestamp: new Date("2026-01-01T00:00:00.000Z"),
      },
    });
    expect(attrs["sp.metadata.password"]).toBe("[REDACTED]");
    expect(JSON.parse(attrs["sp.metadata.payload"] as string)).toEqual({
      api_key: "[REDACTED]",
      safe: "ok",
    });
    expect(JSON.parse(attrs["sp.metadata.nestedObj"] as string)).toEqual({
      secret: "[REDACTED]",
      keep: 1,
    });
    expect(attrs["sp.metadata.circularObj"]).not.toContain(
      "ctx-circular-secret",
    );
    expect(JSON.parse(attrs["sp.metadata.circularObj"] as string)).toEqual({
      secret: "[REDACTED]",
      keep: 1,
      self: "[Circular]",
    });
    expect(attrs["sp.metadata.timestamp"]).toBe('"2026-01-01T00:00:00.000Z"');
  });

  it("respects custom redactKeys in initVercelAiTelemetry and copies redactKeys defensively", async () => {
    const exporter = new InMemorySpanExporter();
    const customKeys = ["custom_secret"];
    const telemetry = initVercelAiTelemetry({
      ingestionKey: "spk_test_custom_redact",
      spanExporter: exporter,
      useSimpleProcessor: true,
      registerProvider: false,
      redactKeys: customKeys,
    });
    // Mutating caller's array must not affect redaction.
    customKeys.length = 0;

    try {
      telemetry.tracer!.startActiveSpan(
        "ai.toolCall",
        {
          attributes: {
            "ai.operationId": "ai.toolCall",
            "ai.toolCall.args":
              '{"custom_secret":"shh","password":"kept-when-overridden"}',
          },
        },
        (span) => span.end(),
      );
      await telemetry.forceFlush();
      const [span] = exporter.getFinishedSpans();
      expect(
        JSON.parse(span!.attributes["ai.toolCall.args"] as string),
      ).toEqual({
        custom_secret: "[REDACTED]",
        password: "kept-when-overridden",
      });
    } finally {
      await telemetry.shutdown();
    }
  });

  it("stores only visible reasoning under its own generation in the same session", async () => {
    const exporter = new InMemorySpanExporter();
    const telemetry = initVercelAiTelemetry({
      ingestionKey: "spk_test_reasoning",
      spanExporter: exporter,
      useSimpleProcessor: true,
      registerProvider: false,
    });
    const tracer = telemetry.tracer!;

    try {
      const session = { "session.id": "ses_reasoning" };
      const output = JSON.stringify([{ role: "assistant", parts: [
        { type: "text", content: "Found a flight" },
        { type: "reasoning", content: '{"password":"remove-me","safe":"Compare offers"}' },
        { type: "reasoning", content: "Use the approved route" },
        { type: "reasoning", content: " " },
        { type: "reasoning", encrypted: "opaque" },
      ] }]);
      const attributes = {
        ...session,
        "gen_ai.operation.name": "chat",
        "gen_ai.output.messages": output,
        "ai.response.reasoning": "compatibility output already in messages",
      };
      const model = tracer.startSpan("chat airline", { attributes });
      model.end();
      model.end();

      const legacy = tracer.startSpan("ai.generateText.doGenerate", {
        attributes: { ...session, "ai.response.reasoning": "Legacy reasoning" },
      });
      legacy.end();
      tracer.startSpan("chat absent", { attributes: { ...session, "gen_ai.operation.name": "chat" } }).end();
      tracer.startSpan("ai.generateText", {
        attributes: { ...attributes, "gen_ai.operation.name": "invoke_agent" },
      }).end();

      await telemetry.forceFlush();
      const stored = exporter.getFinishedSpans();
      const reasoning = stored.filter((span) => span.name === "vercel-ai.generation.reasoning");
      expect(reasoning).toHaveLength(3);
      const modern = reasoning.filter((span) => span.parentSpanId === model.spanContext().spanId);
      expect(modern.map((span) => JSON.parse(span.attributes["sp.output"] as string).text)).toEqual([
        '{"password":"[REDACTED]","safe":"Compare offers"}',
        "Use the approved route",
      ]);
      expect(modern.every((span) => span.spanContext().traceId === model.spanContext().traceId)).toBe(true);
      expect(reasoning.every((span) => span.attributes["session.id"] === "ses_reasoning")).toBe(true);
      expect(reasoning.find((span) => span.parentSpanId === legacy.spanContext().spanId)?.attributes["sp.output"])
        .toBe('{"text":"Legacy reasoning"}');
      expect(stored.find((span) => span.name === "chat airline")?.attributes["gen_ai.output.messages"]).toContain("Found a flight");
    } finally {
      await telemetry.shutdown();
    }
  });

  it("redacts Vercel AI span attributes and events when SoftprobeVercelAiSpanProcessor is used standalone and handles frozen attributes safely", () => {
    const processor = new SoftprobeVercelAiSpanProcessor();
    const fakeSpan = {
      name: "ai.toolCall",
      attributes: {
        "ai.operationId": "ai.toolCall",
        "ai.toolCall.args": '{"password":"standalone-pw","query":"status"}',
        "ai.toolCall.result": '{"api_key":"standalone-key","ok":true}',
        "ai.telemetry.metadata.token": "standalone-meta-tok",
      } as Record<string, unknown>,
      events: [
        {
          name: "gen_ai.tool.message",
          attributes: {
            content: '{"secret":"standalone-ev-secret","keep":true}',
          } as Record<string, unknown>,
        },
      ],
    };

    processor.onEnd(fakeSpan);

    expect(JSON.parse(fakeSpan.attributes["ai.toolCall.args"] as string)).toEqual({
      password: "[REDACTED]",
      query: "status",
    });
    expect(
      JSON.parse(fakeSpan.attributes["ai.toolCall.result"] as string),
    ).toEqual({
      api_key: "[REDACTED]",
      ok: true,
    });
    expect(fakeSpan.attributes["ai.telemetry.metadata.token"]).toBe(
      "[REDACTED]",
    );
    expect(
      JSON.parse(fakeSpan.events[0]!.attributes.content as string),
    ).toEqual({
      secret: "[REDACTED]",
      keep: true,
    });

    // Frozen span.attributes & event.attributes must never throw in onEnd.
    const frozenSpan = {
      name: "ai.toolCall",
      attributes: Object.freeze({
        "ai.operationId": "ai.toolCall",
        "ai.telemetry.metadata.sessionId": "ses_frozen",
        "ai.toolCall.args": '{"password":"frozen-pw"}',
      }),
      events: [
        {
          name: "gen_ai.tool.message",
          attributes: Object.freeze({
            content: '{"secret":"frozen-ev"}',
          }),
        },
      ],
    };
    expect(() => processor.onEnd(frozenSpan)).not.toThrow();
  });
});
