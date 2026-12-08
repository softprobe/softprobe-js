import { diag } from "@opentelemetry/api";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { describe, expect, it, vi } from "vitest";
import { SoftprobeClient } from "../src/client.js";
import { normalizeReadableSpans } from "../src/normalize.js";
import {
  MAX_JSON_STRING_LENGTH,
  createSpanAttributeRedactor,
  defaultRedactKeys,
  redactSpanAttributes,
  redactValue,
  serializeCaptured,
} from "../src/redaction.js";
import type { ScoreRequest, ScoreTransport } from "../src/types.js";

class MemoryScoreTransport implements ScoreTransport {
  async createScore(_request: ScoreRequest): Promise<void> {}
}

describe("JSON string redaction", () => {
  const keys = defaultRedactKeys();

  it("redacts sensitive keys inside JSON-serialized object strings while preserving other fields", () => {
    const raw = '{"password":"vercel-secret-pw","query":"status"}';
    const redacted = redactValue(raw, keys);
    expect(typeof redacted).toBe("string");
    expect(redacted).not.toContain("vercel-secret-pw");
    expect(JSON.parse(redacted as string)).toEqual({
      password: "[REDACTED]",
      query: "status",
    });
  });

  it("redacts sensitive keys inside JSON-serialized array strings", () => {
    const raw =
      '[{"api_key":"sk-1","orderId":"ord-1"},{"token":"tok-2","orderId":"ord-2"}]';
    const redacted = redactValue(raw, keys) as string;
    expect(redacted).not.toContain("sk-1");
    expect(redacted).not.toContain("tok-2");
    expect(JSON.parse(redacted)).toEqual([
      { api_key: "[REDACTED]", orderId: "ord-1" },
      { token: "[REDACTED]", orderId: "ord-2" },
    ]);
  });

  it("strips leaked values hidden behind duplicate JSON keys", () => {
    const dupSameKey = '{"api_key":"LEAK","api_key":"[REDACTED]"}';
    const redactedSame = redactValue(dupSameKey, keys) as string;
    expect(redactedSame).not.toContain("LEAK");
    expect(JSON.parse(redactedSame)).toEqual({ api_key: "[REDACTED]" });

    const dupShadowed = '{"a":{"api_key":"LEAK"},"a":"safe"}';
    const redactedShadowed = redactValue(dupShadowed, keys) as string;
    expect(redactedShadowed).not.toContain("LEAK");
    expect(JSON.parse(redactedShadowed)).toEqual({ a: "safe" });

    const dupDoubleEncoded = JSON.stringify(dupShadowed);
    const redactedDouble = redactValue(dupDoubleEncoded, keys) as string;
    expect(redactedDouble).not.toContain("LEAK");
    expect(JSON.parse(JSON.parse(redactedDouble))).toEqual({ a: "safe" });
  });

  it("redacts case-insensitive and unicode-escaped sensitive keys inside JSON strings", () => {
    const raw =
      '{"PASSWORD":"p1","Api_Key":"k1","\\u0073ecret":"s1","keep":"ok"}';
    const redacted = redactValue(raw, keys) as string;
    expect(redacted).not.toContain("p1");
    expect(redacted).not.toContain("k1");
    expect(redacted).not.toContain("s1");
    expect(JSON.parse(redacted)).toEqual({
      PASSWORD: "[REDACTED]",
      Api_Key: "[REDACTED]",
      secret: "[REDACTED]",
      keep: "ok",
    });
  });

  it("redacts nested JSON strings inside objects, arrays, and double-encoded payloads", () => {
    const nestedInObject = {
      tool: "lookup",
      args: '{"password":"inner-pw","query":"status"}',
    };
    const redactedObj = redactValue(nestedInObject, keys) as Record<
      string,
      unknown
    >;
    expect(JSON.parse(redactedObj.args as string)).toEqual({
      password: "[REDACTED]",
      query: "status",
    });

    const doubleEncoded = JSON.stringify([
      {
        toolCallId: "call_1",
        toolName: "lookup",
        args: JSON.stringify({ password: "double-pw", orderId: "123" }),
      },
    ]);
    const redactedDouble = redactValue(doubleEncoded, keys) as string;
    expect(redactedDouble).not.toContain("double-pw");
    const parsedOuter = JSON.parse(redactedDouble) as Array<{ args: string }>;
    expect(JSON.parse(parsedOuter[0]!.args)).toEqual({
      password: "[REDACTED]",
      orderId: "123",
    });

    const quotedJson = JSON.stringify(
      JSON.stringify({ api_key: "sk-quoted", ok: true }),
    );
    const redactedQuoted = redactValue(quotedJson, keys) as string;
    expect(redactedQuoted).not.toContain("sk-quoted");
    expect(JSON.parse(JSON.parse(redactedQuoted))).toEqual({
      api_key: "[REDACTED]",
      ok: true,
    });
  });

  it("preserves non-sensitive JSON strings, malformed JSON strings, and plain strings unchanged", () => {
    const formattedSafeJson = '{ "orderId": "ord-1", "status": "ok" }';
    expect(redactValue(formattedSafeJson, keys)).toBe(formattedSafeJson);

    const malformed = '{"password":"unterminated';
    expect(() => redactValue(malformed, keys)).not.toThrow();
    expect(redactValue(malformed, keys)).toBe(malformed);

    const malformedArray = '[{"api_key":"broken"';
    expect(redactValue(malformedArray, keys)).toBe(malformedArray);

    expect(redactValue("plain password text", keys)).toBe("plain password text");
    expect(redactValue("2+2", keys)).toBe("2+2");
    expect(redactValue("{}", keys)).toBe("{}");
    expect(redactValue("[]", keys)).toBe("[]");
    expect(redactValue("", keys)).toBe("");
    expect(redactValue('"quoted password prose"', keys)).toBe(
      '"quoted password prose"',
    );
  });

  it("guards against deeply nested stringified JSON and __proto__ keys without throwing", () => {
    let deep = '{"password":"deep-pw"}';
    for (let i = 0; i < 10; i += 1) {
      deep = JSON.stringify({ nested: deep });
    }
    expect(() => redactValue(deep, keys)).not.toThrow();

    const protoPayload =
      '{"__proto__":{"password":"proto-pw"},"password":"top-pw"}';
    const redactedProto = redactValue(protoPayload, keys) as string;
    expect(redactedProto).not.toContain("proto-pw");
    expect(redactedProto).not.toContain("top-pw");
    expect(({} as Record<string, unknown>).password).toBeUndefined();
  });

  it("is idempotent on already-redacted JSON strings", () => {
    const spaced = '{ "password": "[REDACTED]", "query": "status" }';
    const once = redactValue(spaced, keys) as string;
    expect(JSON.parse(once)).toEqual({
      password: "[REDACTED]",
      query: "status",
    });
    expect(redactValue(once, keys)).toBe(once);
  });

  it("redacts JSON string inputs, outputs, content events, and metadata on SoftprobeClient spans", async () => {
    const exporter = new InMemorySpanExporter();
    const client = new SoftprobeClient({
      ingestionKey: "test-key",
      baseUrl: "http://127.0.0.1:8091",
      otlpEndpoint: "http://127.0.0.1:8091/v1/traces",
      spanExporter: exporter,
      scoreTransport: new MemoryScoreTransport(),
      useSimpleProcessor: true,
    });

    const tool = client.startTool({
      name: "lookup",
      input: '{"api_key":"sk-tool-in","orderId":"ord-1"}',
      metadata: {
        secret: "meta-secret",
        config: '{"password":"meta-pw","region":"us"}',
      },
    });
    tool.addContentEvent(
      "gen_ai.tool.message",
      '{"token":"ev-tok","result":"ok"}',
    );
    tool.end({
      output: '{"authorization":"Bearer out-secret","status":"ok"}',
    });

    await client.forceFlush();
    const [span] = normalizeReadableSpans(exporter.getFinishedSpans());
    const serializedSpan = JSON.stringify(span);
    expect(serializedSpan).not.toContain("sk-tool-in");
    expect(serializedSpan).not.toContain("meta-secret");
    expect(serializedSpan).not.toContain("meta-pw");
    expect(serializedSpan).not.toContain("ev-tok");
    expect(serializedSpan).not.toContain("out-secret");

    expect(
      JSON.parse(JSON.parse(span!.attributes["sp.input"] as string)),
    ).toEqual({
      api_key: "[REDACTED]",
      orderId: "ord-1",
    });
    expect(
      JSON.parse(JSON.parse(span!.attributes["sp.output"] as string)),
    ).toEqual({
      authorization: "[REDACTED]",
      status: "ok",
    });
    expect(span!.attributes["sp.metadata.secret"]).toBe("[REDACTED]");
    expect(
      JSON.parse(span!.attributes["sp.metadata.config"] as string),
    ).toEqual({
      password: "[REDACTED]",
      region: "us",
    });
    expect(
      serializeCaptured('{"secret":"cap-secret","ok":true}', keys),
    ).not.toContain("cap-secret");
    await client.shutdown();
  });

  it("redacts JSON string attributes and sensitive keys via redactSpanAttributes without touching structural IDs or token counts", () => {
    const attrs: Record<string, unknown> = {
      "ai.toolCall.args": '{"password":"pw-1","query":"status"}',
      "ai.toolCall.result": '{"api_key":"sk-1","ok":true}',
      "ai.telemetry.metadata.secret": "meta-s",
      "sp.metadata.auth.token": "nested-meta-tok",
      "http.request.header.authorization": ["Bearer hdr-secret"],
      "custom.list": ['{"secret":"list-secret","keep":1}', "plain text"],
      "session.id": "ses_123",
      "gen_ai.conversation.id": "ses_123",
      "ai.toolCall.id": "call_1",
      "gen_ai.usage.input_tokens": 100,
      "ai.usage.promptTokens": 100,
    };

    redactSpanAttributes(attrs, [...defaultRedactKeys(), "id"]);

    expect(JSON.parse(attrs["ai.toolCall.args"] as string)).toEqual({
      password: "[REDACTED]",
      query: "status",
    });
    expect(JSON.parse(attrs["ai.toolCall.result"] as string)).toEqual({
      api_key: "[REDACTED]",
      ok: true,
    });
    expect(attrs["ai.telemetry.metadata.secret"]).toBe("[REDACTED]");
    expect(attrs["sp.metadata.auth.token"]).toBe("[REDACTED]");
    expect(attrs["http.request.header.authorization"]).toEqual(["[REDACTED]"]);
    expect(JSON.parse((attrs["custom.list"] as string[])[0]!)).toEqual({
      secret: "[REDACTED]",
      keep: 1,
    });
    expect((attrs["custom.list"] as string[])[1]).toBe("plain text");
    // Structural IDs and token counts are never mangled.
    expect(attrs["session.id"]).toBe("ses_123");
    expect(attrs["gen_ai.conversation.id"]).toBe("ses_123");
    expect(attrs["ai.toolCall.id"]).toBe("call_1");
    expect(attrs["gen_ai.usage.input_tokens"]).toBe(100);
    expect(attrs["ai.usage.promptTokens"]).toBe(100);
  });

  it("handles JSON-escaped slash keys, circular objects/arrays without leaking references, and shared DAG objects", () => {
    const escapedSlash = '{"foo\\/bar":"secret-slash","ok":true}';
    const redactedSlash = redactValue(escapedSlash, ["foo/bar"]) as string;
    expect(redactedSlash).not.toContain("secret-slash");
    expect(JSON.parse(redactedSlash)).toEqual({
      "foo/bar": "[REDACTED]",
      ok: true,
    });

    const circular: Record<string, unknown> = {
      password: "circ-pw",
      safe: "keep",
    };
    circular.self = circular;
    const redactedCirc = redactValue(
      circular as never,
      defaultRedactKeys(),
    ) as Record<string, unknown>;
    expect(redactedCirc.password).toBe("[REDACTED]");
    expect(redactedCirc.safe).toBe("keep");
    expect(redactedCirc.self).toBe("[Circular]");
    const serializedCirc = serializeCaptured(
      circular as never,
      defaultRedactKeys(),
    );
    expect(serializedCirc).toBeDefined();
    expect(serializedCirc).not.toContain("circ-pw");
    expect(JSON.parse(serializedCirc!)).toEqual({
      password: "[REDACTED]",
      safe: "keep",
      self: "[Circular]",
    });

    const circularArr: unknown[] = [{ secret: "arr-secret" }];
    circularArr.push(circularArr);
    const serializedArr = serializeCaptured(
      circularArr as never,
      defaultRedactKeys(),
    );
    expect(serializedArr).not.toContain("arr-secret");
    expect(JSON.parse(serializedArr!)).toEqual([
      { secret: "[REDACTED]" },
      "[Circular]",
    ]);

    // Non-circular shared references (DAG) must both be redacted cleanly, not marked [Circular].
    const shared = { token: "dag-tok", ok: true };
    const dag = { first: shared, second: shared };
    expect(redactValue(dag, defaultRedactKeys())).toEqual({
      first: { token: "[REDACTED]", ok: true },
      second: { token: "[REDACTED]", ok: true },
    });
  });

  it("safely handles frozen and non-writable span/event attributes without throwing and warns once", () => {
    const warnSpy = vi.spyOn(diag, "warn").mockImplementation(() => {});
    try {
      const redactor = createSpanAttributeRedactor(defaultRedactKeys());
      const frozenSpan = {
        attributes: Object.freeze({
          "ai.toolCall.args": '{"password":"frozen-pw"}',
          "sp.metadata.secret": "frozen-secret",
        }),
        events: [
          {
            attributes: Object.freeze({
              content: '{"token":"frozen-ev-tok"}',
            }),
          },
        ],
      };

      expect(() => redactor.redactSpan(frozenSpan)).not.toThrow();
      // Warns at most once per redactor instance even with multiple frozen attrs/events.
      expect(warnSpy).toHaveBeenCalledTimes(1);

      // Mixed writable + non-writable attributes: writable keys are still redacted.
      const mixedAttrs: Record<string, unknown> = {
        "ai.toolCall.result": '{"api_key":"writable-secret","ok":true}',
      };
      Object.defineProperty(mixedAttrs, "ai.toolCall.args", {
        value: '{"password":"ro-pw"}',
        writable: false,
        enumerable: true,
        configurable: false,
      });
      expect(() => redactor.redactAttributes(mixedAttrs)).not.toThrow();
      expect(JSON.parse(mixedAttrs["ai.toolCall.result"] as string)).toEqual({
        api_key: "[REDACTED]",
        ok: true,
      });

      // Standalone redactSpanAttributes warns once per call (not suppressed process-wide).
      warnSpy.mockClear();
      const frozenAttrs1 = Object.freeze({
        "ai.toolCall.args": '{"password":"p1"}',
        "sp.metadata.secret": "s1",
      });
      const frozenAttrs2 = Object.freeze({
        "ai.toolCall.args": '{"password":"p2"}',
      });
      expect(() => redactSpanAttributes(frozenAttrs1)).not.toThrow();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(() => redactSpanAttributes(frozenAttrs2)).not.toThrow();
      expect(warnSpy).toHaveBeenCalledTimes(2);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("redacts values returned by custom toJSON() methods and skips function properties", () => {
    const withToJson = {
      toJSON() {
        return { password: "tojson-leak", ok: true };
      },
    };
    const redacted = redactValue(withToJson as never, keys);
    expect(redacted).toEqual({ password: "[REDACTED]", ok: true });
    const serialized = serializeCaptured(withToJson as never, keys);
    expect(serialized).not.toContain("tojson-leak");
    expect(JSON.parse(serialized!)).toEqual({
      password: "[REDACTED]",
      ok: true,
    });

    // Throwing toJSON falls back to own enumerable properties without copying functions.
    const throwingToJson = {
      secret: "fallback-secret",
      keep: "yes",
      helper: () => "fn",
      toJSON() {
        throw new Error("boom");
      },
    };
    const redactedThrowing = redactValue(throwingToJson as never, keys);
    expect(redactedThrowing).toEqual({ secret: "[REDACTED]", keep: "yes" });
  });

  it("handles circular references safely in serializeCaptured even when redactKeys is empty", () => {
    const circular: Record<string, unknown> = { safe: "keep" };
    circular.self = circular;
    const serialized = serializeCaptured(circular as never, []);
    expect(serialized).toBeDefined();
    expect(JSON.parse(serialized!)).toEqual({
      safe: "keep",
      self: "[Circular]",
    });
  });

  it("warns via diag.warn when a JSON-like string exceeds MAX_JSON_STRING_LENGTH", () => {
    const warnSpy = vi.spyOn(diag, "warn").mockImplementation(() => {});
    try {
      const oversizedJson = `{"password":"${"x".repeat(MAX_JSON_STRING_LENGTH)}"}`;
      expect(redactValue(oversizedJson, keys)).toBe(oversizedJson);
      expect(warnSpy).toHaveBeenCalledTimes(1);

      warnSpy.mockClear();
      const oversizedPlain = "x".repeat(MAX_JSON_STRING_LENGTH + 10);
      expect(redactValue(oversizedPlain, keys)).toBe(oversizedPlain);
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("skips double-parsing unchanged attributes across redaction passes while catching newly mutated ones", () => {
    const redactor = createSpanAttributeRedactor(defaultRedactKeys());
    const span = {
      attributes: {
        "ai.toolCall.args": '{"password":"pw-once","query":"status"}',
      } as Record<string, unknown>,
      events: [] as Array<{ attributes: Record<string, unknown> }>,
    };

    const parseSpy = vi.spyOn(JSON, "parse");
    try {
      redactor.redactSpan(span);
      expect(parseSpy).toHaveBeenCalledTimes(1);
      expect(span.attributes["ai.toolCall.args"]).toBe(
        '{"password":"[REDACTED]","query":"status"}',
      );

      // Second pass on unchanged span skips JSON.parse completely.
      redactor.redactSpan(span);
      expect(parseSpy).toHaveBeenCalledTimes(1);

      // Mutating or adding an attribute is still caught and redacted.
      span.attributes["ai.toolCall.result"] =
        '{"api_key":"late-secret","ok":true}';
      redactor.redactSpan(span);
      expect(parseSpy).toHaveBeenCalledTimes(2);
      expect(span.attributes["ai.toolCall.result"]).toBe(
        '{"api_key":"[REDACTED]","ok":true}',
      );
    } finally {
      parseSpy.mockRestore();
    }
  });

  it("redacts before user-supplied spanProcessors, catches attributes added in custom onEnd, and copies redactKeys defensively", async () => {
    const mainExporter = new InMemorySpanExporter();
    const customExporter = new InMemorySpanExporter();
    const lateEnrichingProcessor: SpanProcessor = {
      onStart() {},
      onEnd(span) {
        (span.attributes as Record<string, unknown>)["custom.late_payload"] =
          '{"secret":"late-added-secret","ok":true}';
      },
      forceFlush: () => Promise.resolve(),
      shutdown: () => Promise.resolve(),
    };

    const callerKeys = ["password", "api_key", "secret", "token"];
    const client = new SoftprobeClient({
      ingestionKey: "test-key",
      baseUrl: "http://127.0.0.1:8091",
      otlpEndpoint: "http://127.0.0.1:8091/v1/traces",
      spanExporter: mainExporter,
      spanProcessors: [
        new SimpleSpanProcessor(customExporter),
        lateEnrichingProcessor,
      ],
      redactKeys: callerKeys,
      scoreTransport: new MemoryScoreTransport(),
      useSimpleProcessor: true,
    });
    // Mutating caller's array after construction must not disable redaction.
    callerKeys.length = 0;

    client.tracer.startActiveSpan(
      "ai.toolCall",
      {
        attributes: {
          "ai.toolCall.args": '{"password":"raw-tracer-pw","orderId":"9"}',
        },
      },
      (span) => {
        span.setAttribute(
          "ai.toolCall.result",
          '{"token":"raw-tracer-tok","ok":true}',
        );
        span.addEvent("gen_ai.tool.message", {
          content: '{"api_key":"raw-event-key","ok":true}',
        });
        span.end();
      },
    );

    await client.forceFlush();

    // Custom user-supplied processor/exporter received already-redacted span & events.
    const [customSpan] = customExporter.getFinishedSpans();
    expect(
      JSON.parse(customSpan!.attributes["ai.toolCall.args"] as string),
    ).toEqual({
      password: "[REDACTED]",
      orderId: "9",
    });
    expect(
      JSON.parse(customSpan!.attributes["ai.toolCall.result"] as string),
    ).toEqual({
      token: "[REDACTED]",
      ok: true,
    });
    expect(
      JSON.parse(customSpan!.events[0]!.attributes!.content as string),
    ).toEqual({
      api_key: "[REDACTED]",
      ok: true,
    });

    // Main exporter also redacted attributes added during custom processor onEnd.
    const [mainSpan] = mainExporter.getFinishedSpans();
    expect(
      JSON.parse(mainSpan!.attributes["custom.late_payload"] as string),
    ).toEqual({
      secret: "[REDACTED]",
      ok: true,
    });
    await client.shutdown();
  });
});
