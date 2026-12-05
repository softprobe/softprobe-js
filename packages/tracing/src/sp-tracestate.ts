/**
 * Codec for the SoftProbe vendor entry (`sp=...`) within a W3C `tracestate` header.
 *
 * Wire format aligned with `sp-agent-java` (`SpTraceStateCodec.java`, including `feat/fulllink`):
 *   sp=mode:full-replay;tid:<32hex>;rid:<id>;cs:1;sid:<16hex>;sg:<segId>;fl:1;dp:2
 *
 * Rules (contracts/fixtures/propagation-v1.json):
 * - Preserve ALL unknown sub-keys inside `sp=` in original order on round-trip/merge,
 *   including valueless/flag entries (e.g. `xflag`) or entries with empty values.
 * - Absent `mode` strictly means record mode (never infer replay from `sid` or other keys).
 * - Place `sp=...` FIRST per W3C Trace Context §3.5.
 * - Trimming per W3C §3.3.1.2 (max 32 entries) and §3.3.1.5 (512 char target, drop >128 char
 *   foreign entries first, then tail foreign entries). NEVER drop `sp=`.
 */

export const SP_VENDOR_KEY = "sp";
export const SP_REPLAY_SIG_HEADER = "X-SP-Replay-Sig";

export const MAX_TRACESTATE_ENTRIES = 32;
export const TRACESTATE_SIZE_TARGET = 512;
export const LARGE_ENTRY_THRESHOLD = 128;

const W3C_TRACE_ID_RE = /^[0-9a-f]{32}$/;
const W3C_SPAN_ID_RE = /^[0-9a-f]{16}$/;
const ALL_ZEROS_RE = /^0+$/;

export function isValidW3cTraceId(value: string | undefined): value is string {
  return (
    typeof value === "string" &&
    W3C_TRACE_ID_RE.test(value) &&
    !ALL_ZEROS_RE.test(value)
  );
}

export function isValidW3cSpanId(value: string | undefined): value is string {
  return (
    typeof value === "string" &&
    W3C_SPAN_ID_RE.test(value) &&
    !ALL_ZEROS_RE.test(value)
  );
}

export interface SpTraceState {
  mode?: string;
  tid?: string;
  rid?: string;
  cs?: string;
  sid?: string;
  sg?: string;
  fl?: string;
  dp?: string;
  /**
   * Unknown sub-keys preserved in arrival order for forward compatibility.
   * For `k:v` entries, tuple is `[k, v]`; for raw flag/valueless entries without `:`,
   * tuple is `[rawEntry, undefined]` and re-emitted verbatim.
   */
  unknownEntries: Array<[string, string | undefined]>;
}

export function createEmptySpTraceState(): SpTraceState {
  return { unknownEntries: [] };
}

export function isSpTraceStateEmpty(state: SpTraceState | undefined): boolean {
  if (!state) return true;
  return (
    !state.mode &&
    !state.tid &&
    !state.rid &&
    !state.cs &&
    !state.sid &&
    !state.sg &&
    !state.fl &&
    !state.dp &&
    state.unknownEntries.length === 0
  );
}

export function isSpReplayMode(state: SpTraceState | undefined): boolean {
  return state?.mode === "replay" || state?.mode === "full-replay";
}

function normalizeTracestateHeader(
  raw: string | readonly string[] | undefined,
): string | undefined {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (Array.isArray(raw)) {
    const parts = raw
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    return parts.length > 0 ? parts.join(",") : undefined;
  }
  return undefined;
}

/** Extract the value portion after `sp=` from a W3C tracestate header (string or repeated headers). */
export function extractSpVendorEntry(
  tracestate: string | readonly string[] | undefined,
): string | undefined {
  const joined = normalizeTracestateHeader(tracestate);
  if (!joined) return undefined;

  const prefix = `${SP_VENDOR_KEY}=`;
  for (const rawPart of joined.split(",")) {
    const entry = rawPart.trim();
    if (entry.startsWith(prefix)) {
      const value = entry.slice(prefix.length).trim();
      return value.length > 0 ? value : undefined;
    }
  }
  return undefined;
}

const KNOWN_SP_KEYS = new Set([
  "mode",
  "tid",
  "rid",
  "cs",
  "sid",
  "sg",
  "fl",
  "dp",
]);

/**
 * Decode the vendor value after `sp=` into an {@link SpTraceState}.
 * Unknown sub-keys are preserved in first-seen order (duplicate unknown keys keep
 * their last value); valueless flag entries and unknown empty-value entries are
 * preserved verbatim.
 */
export function decodeSpTraceState(
  vendorValue: string | undefined,
): SpTraceState {
  const state = createEmptySpTraceState();
  if (!vendorValue) return state;

  const unknownIndex = new Map<string, number>();
  const recordUnknown = (key: string, val: string | undefined): void => {
    const mapKey = val === undefined ? `__raw__:${key}` : key;
    const existingIdx = unknownIndex.get(mapKey);
    if (existingIdx !== undefined) {
      state.unknownEntries[existingIdx] = [key, val];
    } else {
      unknownIndex.set(mapKey, state.unknownEntries.length);
      state.unknownEntries.push([key, val]);
    }
  };

  for (const rawEntry of vendorValue.split(";")) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    const colonIdx = entry.indexOf(":");
    if (colonIdx <= 0) {
      // Treat valueless flags (e.g. `xflag`) and leading-colon segments verbatim for lossless round-trip.
      recordUnknown(entry, undefined);
      continue;
    }
    const key = entry.slice(0, colonIdx).trim();
    const value = entry.slice(colonIdx + 1).trim();
    if (!key) {
      recordUnknown(entry, undefined);
      continue;
    }
    if (!value) {
      // Preserve unknown empty-value sub-keys verbatim (e.g. `xempty:`),
      // while ignoring empty values on known keys so `mode:;mode:replay`
      // never re-emits duplicate known keys.
      if (!KNOWN_SP_KEYS.has(key)) {
        recordUnknown(key, "");
      }
      continue;
    }

    switch (key) {
      case "mode":
        state.mode = value;
        break;
      case "tid":
        state.tid = value;
        break;
      case "rid":
        state.rid = value;
        break;
      case "cs":
        state.cs = value;
        break;
      case "sid":
        state.sid = value;
        break;
      case "sg":
        state.sg = value;
        break;
      case "fl":
        state.fl = value;
        break;
      case "dp":
        state.dp = value;
        break;
      default:
        recordUnknown(key, value);
        break;
    }
  }

  return state;
}

/** Encode an {@link SpTraceState} into the vendor value (without `sp=`). */
export function encodeSpTraceState(state: SpTraceState | undefined): string {
  if (!state || isSpTraceStateEmpty(state)) return "";

  const parts: string[] = [];
  const push = (k: string, v: string | undefined): void => {
    if (v !== undefined && v.length > 0) {
      parts.push(`${k}:${v}`);
    }
  };

  push("mode", state.mode);
  push("tid", state.tid);
  push("rid", state.rid);
  push("cs", state.cs);
  push("sid", state.sid);
  push("sg", state.sg);
  push("fl", state.fl);
  push("dp", state.dp);
  for (const [k, v] of state.unknownEntries) {
    if (!k) continue;
    if (v === undefined) {
      parts.push(k);
    } else {
      parts.push(`${k}:${v}`);
    }
  }
  return parts.join(";");
}

/**
 * Merge `tid` and/or `sid` updates onto an existing {@link SpTraceState}.
 *
 * Strictly preserves `mode`, `rid`, `cs`, `sg`, `fl`, `dp`, and all unknown sub-keys.
 * When an existing `tid` is already present (e.g., replay mode carrying the recorded traceId),
 * it is preserved unless `overwriteTid` is true.
 */
export function mergeSpTraceState(
  existing: SpTraceState | undefined,
  patch: { tid?: string; sid?: string; overwriteTid?: boolean },
): SpTraceState {
  const next: SpTraceState = {
    ...(existing ?? {}),
    unknownEntries: existing
      ? existing.unknownEntries.map(
          ([k, v]) => [k, v] as [string, string | undefined],
        )
      : [],
  };

  if (patch.tid && (patch.overwriteTid || !next.tid)) {
    next.tid = patch.tid;
  }
  if (patch.sid) {
    next.sid = patch.sid;
  }
  return next;
}

function splitForeignEntries(
  existingTracestate: string | readonly string[] | undefined,
): string[] {
  const joined = normalizeTracestateHeader(existingTracestate);
  if (!joined) return [];

  const prefix = `${SP_VENDOR_KEY}=`;
  const foreign: string[] = [];
  for (const rawPart of joined.split(",")) {
    const entry = rawPart.trim();
    if (!entry) continue;
    if (entry.startsWith(prefix)) continue;
    foreign.push(entry);
  }
  return foreign;
}

function joinedLength(spEntry: string, foreign: readonly string[]): number {
  let len = spEntry.length;
  for (const entry of foreign) {
    // +1 for the comma separator
    len += 1 + entry.length;
  }
  return len;
}

function removeLastLongerThan(entries: string[], threshold: number): boolean {
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]!.length > threshold) {
      entries.splice(i, 1);
      return true;
    }
  }
  return false;
}

/**
 * Insert or replace the `sp=...` vendor entry in a W3C `tracestate` header.
 *
 * Places `sp=...` FIRST and preserves relative order of foreign vendor entries.
 * Enforces W3C §3.3.1.2 (max 32 entries) and §3.3.1.5 (512 char target, dropping
 * foreign entries > 128 chars first, then from the end). NEVER drops `sp=`.
 */
export function upsertSpTraceStateHeader(
  existingTracestate: string | readonly string[] | undefined,
  spValue: string,
): string {
  const trimmedValue = spValue.trim();
  const foreign = splitForeignEntries(existingTracestate);
  if (!trimmedValue) {
    return foreign.join(",");
  }

  const spEntry = `${SP_VENDOR_KEY}=${trimmedValue}`;

  while (foreign.length + 1 > MAX_TRACESTATE_ENTRIES) {
    foreign.pop();
  }
  while (
    joinedLength(spEntry, foreign) > TRACESTATE_SIZE_TARGET &&
    removeLastLongerThan(foreign, LARGE_ENTRY_THRESHOLD)
  ) {
    // Dropped one oversized foreign entry; re-measure.
  }
  while (
    joinedLength(spEntry, foreign) > TRACESTATE_SIZE_TARGET &&
    foreign.length > 0
  ) {
    foreign.pop();
  }

  return foreign.length > 0 ? `${spEntry},${foreign.join(",")}` : spEntry;
}
