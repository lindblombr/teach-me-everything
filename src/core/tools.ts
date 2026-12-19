// Agent harness: tool definitions + the streaming turn loop.
// The loop appends assistant/tool messages into the session history in place
// and streams UI callbacks; it is framework-agnostic (no React imports).

import { streamChat, type StreamHandlers } from "./providers";
import type { Msg, ModelConfig, ToolCall, ToolDef } from "./types";
import { traceUI } from "./trace";
import {
  auditInjection,
  isAppMessage,
  truncatePreservingWrapper,
  wrapWebContent,
} from "./untrusted";

export const TOOL_DEFS: ToolDef[] = [
  {
    name: "web_search",
    description:
      "Search the web. Returns ranked results with title, url, snippet. Use BEFORE teaching verifiable facts (rule 3) and when researching proven teaching approaches.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query" },
      },
      required: ["query"],
    },
  },
  {
    name: "fetch_page",
    description:
      "Fetch one URL and return its readable text (title + body, truncated). Use for the 1–2 most promising sources from web_search.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Absolute http(s) URL" },
      },
      required: ["url"],
    },
  },
];

export type ToolEndpoints = {
  /** base URL serving /api/search and /api/fetch (dev middleware or native sidecar) */
  apiBase: string;
  /**
   * Native tool bridge (Tauri/Expo). When present it REPLACES the HTTP
   * sidecar: core stays framework-free, the shell injects the implementation.
   */
  invoke?: (name: string, args: Record<string, unknown>) => Promise<string>;
};

export type ToolStatus = { phase: "searching" | "fetching" | "idle"; label: string };

export type TurnOptions = {
  cfg: ModelConfig;
  system: string;
  history: Msg[]; // mutated: new assistant/tool messages are appended
  endpoints: ToolEndpoints;
  handlers: StreamHandlers;
  signal?: AbortSignal;
  maxIterations?: number;
  onToolStatus?: (s: ToolStatus) => void;
};

export type TurnOutcome = {
  stop: "end" | "tool_calls" | "length" | "aborted" | "error";
  error?: string;
};

// ─── wire history management ───────────────────────────────────────────────
// Stored history keeps full text for the UI; the WIRE copy is compressed so
// long sessions with big widgets fit small-context models:
//   - widget/curriculum block bodies collapse to a stub line
//   - older tool_results truncate
//   - oldest turns drop until under a rough char budget (system prompt is
//     never dropped; tool_use/tool_result pairs stay aligned via dropping
//     whole turns from the head)

const WIRE_CHAR_BUDGET = 26000;
const TOOL_RESULT_KEEP = 1400;

export function compressForWire(history: Msg[]): Msg[] {
  // Tape-proven failure of the previous policy (stub-everything INSIDE the
  // fence): the model pattern-matched the stub and re-emitted
  //   ```widget\n<!-- earlier widget source dropped… -->\n```
  // verbatim into live turns twice, producing empty "Visual 4" ghost widgets.
  // A fenced region in history must contain a COMPLETE document or not exist:
  // the most recent widget and curriculum blocks stay intact (a live example
  // teaches the format better than any comment), everything older loses the
  // fence entirely and becomes an outside-fence plain-text note that carries
  // nothing copyable as a widget body.
  let lastWidgetPart = -1, lastCurrPart = -1, partIdx = -1;
  for (const m of history)
    for (const p of m.parts) {
      partIdx++;
      if (p.type === "text") {
        if (p.text.includes("```widget")) lastWidgetPart = partIdx;
        if (p.text.includes("```curriculum")) lastCurrPart = partIdx;
      }
    }
  const WIDGET_NOTE =
    "[An interactive visual was shown here earlier. Its code was dropped from this history to save space — there is nothing here to copy. When a visual helps now, write a brand-new complete HTML document inside a widget fence (three backticks + widget).]";
  const CURR_NOTE =
    "[A curriculum roadmap block was emitted here earlier; its data was dropped to save space. When you update the roadmap, emit a fresh complete curriculum block (three backticks + curriculum) with the full current state.]";
  const lastToolResultIdx = history.reduce(
    (acc, m, i) => (m.parts.some((p) => p.type === "tool_result") ? i : acc),
    -1
  );
  let myPart = -1;
  const out = history.map((m, mi) => ({
    ...m,
    parts: m.parts.map((p) => {
      if (p.type === "text") {
        myPart++;
        let text = p.text;
        if (myPart !== lastWidgetPart)
          text = text.replace(/\n?```widget\n[\s\S]*?(?:```\n?|$)/g, "\n" + WIDGET_NOTE + "\n");
        if (myPart !== lastCurrPart)
          text = text.replace(/\n?```curriculum\n[\s\S]*?(?:```\n?|$)/g, "\n" + CURR_NOTE + "\n");
        return { type: "text" as const, text };
      }
      if (p.type === "tool_result" && mi !== lastToolResultIdx && p.text.length > TOOL_RESULT_KEEP)
        // Wrapper-aware truncation: the BEGIN/END untrusted markers (with
        // their nonce) survive compression, so the boundary the model is
        // told to respect never gets cut in half by the wire budget.
        return { ...p, text: truncatePreservingWrapper(p.text, TOOL_RESULT_KEEP) };
      return p;
    }),
  }));
  // drop oldest turns under budget (always keep the most recent turn)
  let total = out.reduce((n, m) => n + JSON.stringify(m.parts).length, 0);
  let startIdx = 0;
  while (total > WIRE_CHAR_BUDGET && startIdx < out.length - 3) {
    // don't start on an orphan tool_result turn
    let dropTo = startIdx + 1;
    if (dropTo < out.length && out[dropTo].parts.some((p) => p.type === "tool_result")) dropTo++;
    total -= out.slice(startIdx, dropTo).reduce((n, m) => n + JSON.stringify(m.parts).length, 0);
    startIdx = dropTo;
  }
  return out.slice(startIdx);
}

export async function runTurn(opts: TurnOptions): Promise<TurnOutcome> {
  const maxIters = opts.maxIterations ?? 6;
  const { history, cfg, handlers, signal } = opts;
  // Text already shown this turn. Tool-call models (observed on Qwen) often
  // REPEAT their pre-tool preamble verbatim as the first paragraph of the
  // post-tool continuation — "Let me quickly check X…" appears before the
  // search AND again after it, which reads as a doubled reply in chat.
  // Strip any leading paragraph already shown earlier in this same turn.
  const shownTexts: string[] = [];

  for (let iter = 0; iter < maxIters; iter++) {
    if (signal?.aborted) return { stop: "aborted" };

    let streamedText = "";
    const wrapped: StreamHandlers = {
      onText: (c) => {
        streamedText += c;
        handlers.onText?.(c);
      },
      onReasoning: (c) => handlers.onReasoning?.(c),
      onToolStart: (id, name) => handlers.onToolStart?.(id, name),
      onToolArgs: (id, p) => handlers.onToolArgs?.(id, p),
    };

    // sequential by design: each iteration feeds on the previous result
    const res = await streamChat(cfg, opts.system, compressForWire(history), TOOL_DEFS, wrapped, signal);

    let msgText = streamedText;
    if (msgText.trim()) {
      const t = msgText.trimStart();
      for (const prev of shownTexts) {
        if (t.startsWith(prev)) {
          msgText = t.slice(prev.length).replace(/^[ \t]*\n+/, "");
          break;
        }
      }
      shownTexts.push(streamedText.trim());
    }

    const parts: Msg["parts"] = [];
    if (msgText.trim() || res.toolCalls.length > 0) parts.push({ type: "text", text: msgText });
    for (const tc of res.toolCalls)
      parts.push({ type: "tool_use", id: tc.id, name: tc.name, argsJson: tc.argsJson });
    history.push({ role: "assistant", parts, meta: { ts: Date.now(), model: cfg.model } });

    if (res.stop === "error") return { stop: "error", error: res.error };
    if (res.stop === "aborted") return { stop: "aborted" };
    if (res.stop !== "tool_calls" || res.toolCalls.length === 0) return { stop: res.stop };

    const toolMsg: Msg = { role: "user", parts: [], meta: { ts: Date.now() } };
    for (const tc of res.toolCalls) {
      const text = await executeTool(tc, opts.endpoints, opts.onToolStatus);
      toolMsg.parts.push({ type: "tool_result", tool_use_id: tc.id, text });
    }
    history.push(toolMsg);
    opts.onToolStatus?.({ phase: "idle", label: "" });
  }
  return { stop: "error", error: "tool iteration limit reached without final answer" };
}

export async function executeTool(
  tc: ToolCall,
  ep: ToolEndpoints,
  onStatus?: (s: ToolStatus) => void
): Promise<string> {
  const raw = await runToolRaw(tc, ep, onStatus);
  return finalizeWebResult(tc, raw);
}

/**
 * Single ingestion chokepoint for web-tool output (issue #1): every
 * successful web_search/fetch_page result is wrapped in nonce-tagged
 * untrusted blocks with a provenance line, and instruction-like content is
 * audited to the trace tape. App-generated strings (ERROR: …, "No results
 * found.") pass through untouched — they are not web content.
 */
function finalizeWebResult(tc: ToolCall, raw: string): string {
  if (tc.name !== "web_search" && tc.name !== "fetch_page") return raw;
  if (isAppMessage(raw)) return raw;
  let args: Record<string, unknown> = {};
  try {
    args = JSON.parse(tc.argsJson || "{}");
  } catch {
    /* provenance falls back to the tool name */
  }
  const provenance =
    tc.name === "fetch_page"
      ? typeof args.url === "string"
        ? args.url
        : "(unknown url)"
      : typeof args.query === "string"
        ? `query=${args.query}`
        : "(unknown query)";
  // Audit BEFORE wrapping: the scan looks at the raw web text. Hits go to
  // the tape only — the wrapper + prompt guardrail are the enforcement.
  const hits = auditInjection(raw);
  if (hits.length) {
    traceUI({
      kind: "injection-audit",
      tool: tc.name,
      source: provenance,
      hits,
    });
  }
  return wrapWebContent(tc.name, provenance, raw);
}

async function runToolRaw(
  tc: ToolCall,
  ep: ToolEndpoints,
  onStatus?: (s: ToolStatus) => void
): Promise<string> {
  const base = ep.apiBase.replace(/\/$/, "");
  let args: Record<string, unknown> = {};
  try {
    args = JSON.parse(tc.argsJson || "{}");
  } catch {
    /* malformed args → let the tool report missing params */
  }

  if (ep.invoke) {
    try {
      return await ep.invoke(tc.name, args);
    } catch (e) {
      return `ERROR: ${tc.name} failed: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  if (tc.name === "web_search") {
    const q = typeof args.query === "string" ? args.query : "";
    if (!q) return "ERROR: web_search needs a query string";
    onStatus?.({ phase: "searching", label: `Searching: ${q}` });
    try {
      const r = await fetch(`${base}/api/search?q=${encodeURIComponent(q)}`);
      const d = (await r.json()) as {
        results?: { title: string; url: string; snippet: string }[];
        error?: string;
      };
      if (!r.ok || d.error) return `ERROR: search failed: ${d.error ?? r.status}`;
      if (!d.results?.length) return "No results found.";
      return d.results.map((x, i) => `${i + 1}. ${x.title}\n   ${x.url}\n   ${x.snippet}`).join("\n\n");
    } catch (e) {
      return `ERROR: search request failed: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  if (tc.name === "fetch_page") {
    const u = typeof args.url === "string" ? args.url : "";
    if (!/^https?:\/\//i.test(u)) return "ERROR: fetch_page needs an absolute http(s) url";
    onStatus?.({ phase: "fetching", label: `Reading: ${u}` });
    try {
      const r = await fetch(`${base}/api/fetch?url=${encodeURIComponent(u)}`);
      const d = (await r.json()) as { title?: string; text?: string; error?: string };
      if (!r.ok || d.error) return `ERROR: fetch failed: ${d.error ?? r.status}`;
      return `${d.title ?? ""}\n\n${d.text ?? ""}`.trim();
    } catch (e) {
      return `ERROR: fetch request failed: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  return `ERROR: unknown tool ${tc.name}`;
}
