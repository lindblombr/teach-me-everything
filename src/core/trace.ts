// JSONL trace tape for model I/O and UI events — the debugging spine.
//
// Two lanes: `model` (every streamChat request/response, keys redacted) and
// `ui` (widget lifecycle: mount/lint/smoke reports/doctor rounds/verdicts,
// renderer errors, boot). Lines share context (session, turn, kind) so a
// widget failure can be lined up against the exact model output that caused
// it. Desktop sink appends JSONL files via Rust with oldest-first pruning to
// a size cap; the web fallback is a bounded localStorage ring.
//
// Rules: logging must NEVER break the app — every sink error is swallowed.
// Batching is mandatory: per-token IPC was the lesson of the freeze.

export type TraceFile = "model" | "ui";

export interface TraceSink {
  append(file: TraceFile, lines: string[]): void;
}

export interface TraceCtx {
  session?: string;
  turn?: string;
  kind?: string;
  [k: string]: unknown;
}

let ctx: TraceCtx = {};
export function setTraceCtx(patch: TraceCtx) {
  ctx = { ...ctx, ...patch };
}

// ── redaction ──────────────────────────────────────────────────────────────

const SECRET_KEY = /api_?key|apikey|token|secret|password|authorization|credential/i;
const SECRET_VAL = [/\bsk-[A-Za-z0-9_\-]{12,}/g, /Bearer\s+[A-Za-z0-9._\-]+/gi];
const MAX_FIELD = 100_000; // chars per string field — lines stay sane, widgets stay whole

function scrubStr(s: string): string {
  let out = s.length > MAX_FIELD ? s.slice(0, MAX_FIELD) + `…[+${s.length - MAX_FIELD} chars]` : s;
  for (const re of SECRET_VAL) out = out.replace(re, "[REDACTED]");
  return out;
}

function redact(v: unknown, keyHint?: string): unknown {
  if (typeof v === "string") return keyHint && SECRET_KEY.test(keyHint) ? "[REDACTED]" : scrubStr(v);
  if (Array.isArray(v)) return v.map((x) => redact(x));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = SECRET_KEY.test(k) ? "[REDACTED]" : redact(val, k);
    }
    return out;
  }
  return v;
}

// ── batching + sinks ───────────────────────────────────────────────────────

type Pending = { file: TraceFile; line: string };
let queue: Pending[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;

export function flushTrace() {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  if (!queue.length) return;
  const batch = queue;
  queue = [];
  const byFile = new Map<TraceFile, string[]>();
  for (const p of batch) {
    const arr = byFile.get(p.file) ?? [];
    arr.push(p.line);
    byFile.set(p.file, arr);
  }
  for (const [file, lines] of byFile) {
    try {
      sink.append(file, lines);
    } catch {
      /* never break the app for logging */
    }
  }
}

function push(file: TraceFile, obj: Record<string, unknown>) {
  try {
    const line = JSON.stringify({ ts: Date.now(), ...ctx, ...(redact(obj) as Record<string, unknown>) });
    queue.push({ file, line });
    if (queue.length >= 12) flushTrace();
    else if (!timer) timer = setTimeout(flushTrace, 700);
  } catch {
    /* e.g. circular structures — drop silently */
  }
}

export const traceModel = (obj: Record<string, unknown>) => push("model", obj);
export const traceUI = (obj: Record<string, unknown>) => push("ui", obj);

// Web fallback: bounded localStorage ring per lane (desktop replaces this).
const RING_CAP = 1_400_000; // chars kept per lane
class LocalRingSink implements TraceSink {
  append(file: TraceFile, lines: string[]) {
    try {
      const key = `tme.trace.${file}`;
      const merged = [localStorage.getItem(key) ?? "", ...lines].filter(Boolean).join("\n");
      localStorage.setItem(key, merged.length > RING_CAP ? merged.slice(-RING_CAP) : merged);
    } catch {
      /* private mode / quota — fine */
    }
  }
}

let sink: TraceSink = new LocalRingSink();
export function setTraceSink(s: TraceSink) {
  sink = s;
  flushTrace();
}

// best-effort flush when the window goes away
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushTrace);
}
