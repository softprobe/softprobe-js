import assert from "node:assert/strict";
import test from "node:test";
import { decode, encode, RequestLedger, select } from "../src/wire.ts";

const request = {
  version: 1, type: "ENTRY_END", sessionId: "8c21158a-6a6b-4e4a-a000-53af64fffb36",
  generation: 2, deadlineMs: 2000, requestId: "req-1",
  payload: {
    traceId: "11111111111111111111111111111111", replayId: "4".repeat(32),
    service: "ota", spanId: "2222222222222222", pending: 0, gap: false,
  },
} as const;

test("rejects wrong protocol versions, invalid span IDs and unknown fields with paths", () => {
  assert.deepEqual(decode(encode(request)), request);
  for (const [change, code, path] of [
    [{ version: 2 }, "UNSUPPORTED_VERSION", "version"],
    [{ payload: { ...request.payload, spanId: "0".repeat(16) } }, "INVALID_FRAME", "payload.spanId"],
    [{ bearer: "must not be logged" }, "INVALID_FRAME", "bearer"],
  ] as const) {
    assert.throws(() => decode(JSON.stringify({ ...request, ...change })), { code, path });
  }
});

test("a duplicate needs a live owner, an open deadline and identical content", () => {
  const ledger = new RequestLedger(request.sessionId, 2);
  assert.equal(ledger.accept(request, 1000), "new");
  assert.equal(ledger.accept(request, 1100), "duplicate");
  assert.throws(() => ledger.accept({ ...request, generation: 3 }, 1200), { code: "STALE_OWNER" });
  assert.throws(() => ledger.accept({ ...request, payload: { ...request.payload, service: "other" } }, 1200),
    { code: "ID_CONFLICT", path: "requestId" });
  assert.throws(() => ledger.accept(request, 2000), { code: "DEADLINE_EXCEEDED" });
  ledger.close();
  assert.throws(() => ledger.accept(request, 1500), { code: "OWNER_UNREACHABLE" });
});

test("P09, P10 and B03 remain distinct from each other and a missing driver", () => {
  const http = select({ kind: "json", status: 504, body: { error: "upstream" } });
  const fault = select({ kind: "timeout", phase: "read" });
  const raw = select({ kind: "raw", status: 200, body: "{", mediaType: "application/json" });
  assert.equal(new Set([http.selectedDigest, fault.selectedDigest, raw.selectedDigest]).size, 3);
  assert.deepEqual(raw.decision, { kind: "raw", status: 200, body: "{", mediaType: "application/json" });
  assert.deepEqual(select({ kind: "json", status: 200, body: null }).decision,
    { kind: "json", status: 200, body: "null" });
  assert.throws(() => select({ kind: "raw", status: 200, body: "", mediaType: "application/json\r\nBad: 1" }),
    { code: "INVALID_FRAME", path: "payload.decision.mediaType" });
});

test("independent owners may reuse request IDs without sharing receipt state", () => {
  const other = { ...request, sessionId: "eb69f907-1280-4e05-a20b-9b74aaeb942c" };
  const a = new RequestLedger(request.sessionId, request.generation);
  const b = new RequestLedger(other.sessionId, other.generation);
  assert.equal(a.accept(request, 1000), "new");
  assert.throws(() => b.accept(request, 1000), { code: "STALE_OWNER", path: "sessionId" });
  assert.equal(b.accept(other, 1000), "new");
  a.close();
  assert.equal(b.accept(other, 1100), "duplicate");
});

test("rejects non-JSON decisions before the relay can change the response bytes", () => {
  for (const body of [{ price: NaN }, [Infinity], -Infinity]) {
    assert.throws(() => select({ kind: "json", status: 200, body }),
      { code: "INVALID_FRAME", path: "payload.decision.body" });
  }
});

test("only delivery and entry acknowledgments are supported", () => {
  for (const forType of ["RECEIPT", "ENTRY_END"] as const) {
    const ack = { ...request, type: "ACK", payload: { forType } } as const;
    assert.deepEqual(decode(encode(ack)), ack);
    assert.throws(() => decode(JSON.stringify({ ...ack, payload: { forType, sequence: 1 } })),
      { code: "INVALID_FRAME", path: "payload.sequence" });
  }
});

test("a seal carries exactly the unique replay IDs dispatched by this owner", () => {
  const id = request.payload.replayId;
  for (const replayIds of [[], [id], [id, "5".repeat(32)]]) {
    const seal = { ...request, type: "SEAL", payload: { replayIds } } as const;
    assert.deepEqual(decode(encode(seal)), seal);
  }
  for (const replayIds of [[id, id], ["0".repeat(32)], ["a".repeat(16)]]) {
    assert.throws(() => decode(JSON.stringify({ ...request, type: "SEAL", payload: { replayIds } })),
      { code: "INVALID_FRAME" });
  }
});
