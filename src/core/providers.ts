// Streaming provider adapters. One internal format (Anthropic-style parts),
// two wire dialects. Both implement tool-calling loops faithfully:
//   Anthropic: /v1/messages SSE  (event:/data:, content_block_*, input_json_delta)
//   OpenAI-compat: /chat/completions SSE (data: {...}, delta.tool_calls[])
// Verified against real endpoints + spec-shaped fixture servers.

import { connectError } from "./models";
import { traceModel } from "./trace";
import type { Msg, ModelConfig, StreamResultLike, ToolCall, ToolDef } from "./types";

export type StreamHandlers = {
  onText?: (chunk: string) => void;
  onReasoning?: (chunk: string) => void;
  onToolStart?: (id: string, name: string) => void;
  onToolArgs?: (id: string, partialJson: string) => void;
};

export type StreamResult = {
  stop: "end" | "tool_calls" | "length" | "aborted" | "error";
  toolCalls: ToolCall[];
  error?: string;
};

// keep type import honest even if unused elsewhere
export type _SL = StreamResultLike;

export async function streamChat(
  cfg: ModelConfig,
  system: string,
  msgs: Msg[],
  tools: ToolDef[],
  handlers: StreamHandlers,
  signal?: AbortSignal,
  opts?: { firstByteMs?: number }
): Promise<StreamResult> {
  // Trace tape: every model call is a request/response pair in model.jsonl.
  // cfg.apiKey never enters the payload; text is accumulated via the wrapped
  // handler so the response line holds the model's FULL output verbatim.
  const t0 = Date.now();
  traceModel({
    ev: "request",
    provider: cfg.kind,
    baseUrl: cfg.baseUrl,
    model: cfg.model,
    system,
    messages: msgs,
    tools: tools.map((t) => t.name),
  });
  let text = "";
  const wrapped: StreamHandlers = {
    ...handlers,
    onText: (c) => {
      text += c;
      handlers.onText?.(c);
    },
  };
  try {
    const res =
      cfg.kind === "anthropic"
        ? await anthropicStream(cfg, system, msgs, tools, wrapped, signal, opts?.firstByteMs)
        : await openaiStream(cfg, system, msgs, tools, wrapped, signal, opts?.firstByteMs);
    traceModel({
      ev: "response",
      ms: Date.now() - t0,
      stop: res.stop,
      error: res.error ?? null,
      text,
      toolCalls: res.toolCalls,
    });
    return res;
  } catch (e) {
    traceModel({ ev: "response", ms: Date.now() - t0, stop: "error", error: String(e), text });
    throw e;
  }
}

// ─── SSE plumbing ──────────────────────────────────────────────────────────

async function* sseLines(res: Response): AsyncGenerator<{ event?: string; data?: string }> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let event: string | undefined;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, "");
        buf = buf.slice(idx + 1);
        if (line === "") {
          event = undefined; // blank line = end of SSE event
          continue;
        }
        if (line.startsWith("event:")) {
          event = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          yield { event, data: line.slice(5).trim() };
        }
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

async function post(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal?: AbortSignal,
  firstByteMs?: number
): Promise<Response> {
  let res: Response;
  const ctrl = new AbortController();
  let byUser = false;
  if (signal) {
    if (signal.aborted) byUser = true;
    else signal.addEventListener("abort", () => { byUser = true; ctrl.abort(); }, { once: true });
  }
  // Headers must arrive promptly; a live stream may run for minutes after
  // that. Default 20 s; hover-gloss raises it because a cold-loading thinking
  // model legitimately spends longer than 20 s before its first byte.
  const firstByte = firstByteMs ?? 20000;
  const timer = setTimeout(() => ctrl.abort(), firstByte);
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch (e) {
    if (byUser) throw e;
    if (e instanceof Error && e.name === "AbortError") {
      throw new Error(`The endpoint did not respond within ${Math.round(firstByte / 1000)}s (${url}). It may be down, overloaded, or unreachable from this machine.`);
    }
    throw connectError(url, e);
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(`${res.status} ${res.statusText}: ${txt.slice(0, 600)}`);
  }
  if (!res.body) throw new Error("no response body (streaming not supported?)");
  return res;
}

function toolId(): string {
  return "tc_" + Math.random().toString(36).slice(2, 10);
}

// ─── Anthropic Messages API ────────────────────────────────────────────────

function anthropicTools(tools: ToolDef[]) {
  return tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
}

function anthropicMsgs(msgs: Msg[]) {
  const out: { role: string; content: unknown[] }[] = [];
  for (const m of msgs) {
    const content = m.parts
      .map((p) => {
        if (p.type === "text") return p.text ? { type: "text", text: p.text } : null;
        if (p.type === "tool_use")
          return { type: "tool_use", id: p.id, name: p.name, input: safeParse(p.argsJson) };
        if (p.type === "tool_result")
          return { type: "tool_result", tool_use_id: p.tool_use_id, content: p.text };
        return null;
      })
      .filter(Boolean);
    if (content.length) out.push({ role: m.role, content });
  }
  return out;
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
}

async function anthropicStream(
  cfg: ModelConfig,
  system: string,
  msgs: Msg[],
  tools: ToolDef[],
  h: StreamHandlers,
  signal?: AbortSignal,
  fb?: number
): Promise<StreamResult> {
  const base = (cfg.baseUrl || "https://api.anthropic.com").replace(/\/$/, "");
  const url = /\/v1$|\/v1\/?$/.test(base) ? `${base}/messages` : `${base}/v1/messages`;
  const body = {
    model: cfg.model,
    max_tokens: cfg.maxTokens ?? 8000,
    temperature: cfg.temperature,
    system,
    messages: anthropicMsgs(msgs),
    tools: tools.length ? anthropicTools(tools) : undefined,
    stream: true,
    ...cfg.extraBody,
  };
  const res = await post(
    url,
    {
      "x-api-key": cfg.apiKey ?? "",
      "anthropic-version": "2023-06-01",
      "anthropic-dangerous-direct-browser-access": "true",
    },
    body,
    signal,
    fb
  );

  const toolCalls: (ToolCall & { blockIndex: number })[] = [];
  let stop: StreamResult["stop"] = "end";
  let sawMessageStop = false;

  try {
    for await (const { data } of sseLines(res)) {
      if (!data || data === "[DONE]") continue;
      const ev = safeParse(data) as Record<string, any>;
      switch (ev.type) {
        case "content_block_start": {
          const cb = ev.content_block;
          if (cb?.type === "tool_use") {
            toolCalls.push({ id: cb.id ?? toolId(), name: cb.name ?? "", argsJson: "", blockIndex: ev.index });
            h.onToolStart?.(cb.id ?? "", cb.name ?? "");
          }
          break;
        }
        case "content_block_delta": {
          const d = ev.delta;
          if (d?.type === "text_delta") h.onText?.(d.text ?? "");
          else if (d?.type === "thinking_delta") h.onReasoning?.(d.thinking ?? "");
          else if (d?.type === "input_json_delta") {
            const tc = toolCalls.find((t) => t.blockIndex === ev.index);
            if (tc) {
              tc.argsJson += d.partial_json ?? "";
              h.onToolArgs?.(tc.id, d.partial_json ?? "");
            }
          }
          break;
        }
        case "message_delta":
          if (ev.delta?.stop_reason === "tool_use") stop = "tool_calls";
          else if (ev.delta?.stop_reason === "max_tokens") stop = "length";
          break;
        case "message_stop":
          sawMessageStop = true;
          break;
        case "error":
          return { stop: "error", toolCalls: [], error: ev.error?.message ?? "anthropic stream error" };
      }
    }
  } catch (e) {
    if (isAbort(e)) return { stop: "aborted", toolCalls };
    throw e;
  }
  if (toolCalls.length && stop === "end" && sawMessageStop) stop = "tool_calls";
  return {
    stop: signal?.aborted ? "aborted" : stop,
    toolCalls: toolCalls.map(({ blockIndex: _b, ...t }) => t),
  };
}

// ─── OpenAI-compatible Chat Completions ────────────────────────────────────

function openaiMsgs(system: string, msgs: Msg[]) {
  const out: Record<string, unknown>[] = [];
  if (system) out.push({ role: "system", content: system });
  for (const m of msgs) {
    if (m.role === "assistant") {
      const text = m.parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("");
      const tcs = m.parts.filter((p) => p.type === "tool_use") as Extract<
        Msg["parts"][number],
        { type: "tool_use" }
      >[];
      out.push({
        role: "assistant",
        content: text || (tcs.length ? null : ""),
        ...(tcs.length
          ? {
              tool_calls: tcs.map((t) => ({
                id: t.id,
                type: "function",
                function: { name: t.name, arguments: t.argsJson || "{}" },
              })),
            }
          : {}),
      });
    } else {
      const results = m.parts.filter((p) => p.type === "tool_result") as Extract<
        Msg["parts"][number],
        { type: "tool_result" }
      >[];
      const texts = m.parts.filter((p) => p.type === "text") as Extract<
        Msg["parts"][number],
        { type: "text" }
      >[];
      if (results.length)
        for (const r of results)
          out.push({ role: "tool", tool_call_id: r.tool_use_id, content: r.text });
      else out.push({ role: "user", content: texts.map((t) => t.text).join("") });
    }
  }
  return out;
}

async function openaiStream(
  cfg: ModelConfig,
  system: string,
  msgs: Msg[],
  tools: ToolDef[],
  h: StreamHandlers,
  signal?: AbortSignal,
  fb?: number
): Promise<StreamResult> {
  const base = (cfg.baseUrl || "https://api.openai.com/v1").replace(/\/$/, "");
  const url = /\/chat\/completions$/.test(base) ? base : `${base}/chat/completions`;
  const body = {
    model: cfg.model,
    stream: true,
    temperature: cfg.temperature,
    max_tokens: cfg.maxTokens,
    messages: openaiMsgs(system, msgs),
    tools: tools.length
      ? tools.map((t) => ({
          type: "function",
          function: { name: t.name, description: t.description, parameters: t.parameters },
        }))
      : undefined,
    ...cfg.extraBody,
  };
  const res = await post(url, { authorization: "Bearer " + (cfg.apiKey ?? "none") }, body, signal, fb);

  // accumulate by tool_call index (ids can be null in some servers' first chunk)
  const acc = new Map<number, ToolCall>();
  const order: number[] = [];
  let stop: StreamResult["stop"] = "end";

  try {
    for await (const { data } of sseLines(res)) {
      if (!data || data === "[DONE]") continue;
      const ev = safeParse(data) as Record<string, any>;
      const choice = ev.choices?.[0];
      if (!choice) continue;
      const delta = choice.delta ?? {};
      if (typeof delta.content === "string" && delta.content) h.onText?.(delta.content);
      if (typeof delta.reasoning_content === "string" && delta.reasoning_content)
        h.onReasoning?.(delta.reasoning_content);
      for (const tc of delta.tool_calls ?? []) {
        const i = tc.index ?? 0;
        if (!acc.has(i)) {
          acc.set(i, { id: tc.id || toolId(), name: tc.function?.name ?? "", argsJson: "" });
          order.push(i);
          h.onToolStart?.(acc.get(i)!.id, acc.get(i)!.name);
        }
        const cur = acc.get(i)!;
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name = tc.function.name;
        if (tc.function?.arguments) {
          cur.argsJson += tc.function.arguments;
          h.onToolArgs?.(cur.id, tc.function.arguments);
        }
      }
      if (choice.finish_reason === "tool_calls") stop = "tool_calls";
      else if (choice.finish_reason === "length") stop = "length";
      else if (choice.finish_reason === "stop") stop = stop === "tool_calls" ? stop : "end";
    }
  } catch (e) {
    if (isAbort(e)) return { stop: "aborted", toolCalls: [...acc.values()] };
    throw e;
  }
  const toolCalls = order.map((i) => acc.get(i)!).filter((t) => t.name);
  if (toolCalls.length && stop === "end") stop = "tool_calls";
  return { stop: signal?.aborted ? "aborted" : stop, toolCalls };
}

function isAbort(e: unknown): boolean {
  return e instanceof DOMException ? e.name === "AbortError" : /abort/i.test(String(e));
}
