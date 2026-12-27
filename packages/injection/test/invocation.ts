import type { Frame } from "../src/wire.ts";

export function invocation(id = "search-1"): Extract<Frame, { type: "DECIDE" }> {
  return {
    type: "DECIDE", version: 1, sessionId: "8c21158a-6a6b-4e4a-a000-53af64fffb36",
    generation: 7, requestId: id, deadlineMs: 5000,
    payload: {
      traceId: "1".repeat(32), replayId: "4".repeat(32), operation: "search", budgetMs: 500, requestDigest: "2".repeat(64),
      entry: { service: "ota", method: "POST", path: "/search", headers: {}, query: {} },
      call: {
        id, client: "resttemplate", spanId: "3".repeat(16), method: "POST", url: "https://example.org/offers",
        bodyState: "json", headers: {}, present: ["origin"], json: { origin: "LHR" },
      },
    },
  };
}
