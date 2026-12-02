// Hover-to-define: hold the pointer on any chat word ≥3 s → tooltip with a
// definition scoped to THIS context and written at THIS learner's level.
// The definition comes from the session's own model (it is the only thing
// that knows both the conversation and the calibration), one-shot, cached.

import { useEffect, useRef, useState } from "react";
import { streamChat } from "../core/providers";
import { setTraceCtx } from "../core/trace";
import { loadSettings, modelConfig } from "./settings";

export const GLOSS_HOLD_MS = 3000;
const WORD_RE = /[\p{L}\p{N}][\p{L}\p{N}'’-]{1,}/gu;
const SKIP_SELECTOR = "code, pre, .katex, .katex-display, button, input, select, textarea, .visual-card, .tool-chip, .widget-frame, .confused-pill";

const PAINT_STOP = new Set([
  "the","and","that","this","with","from","they","them","then","than","have","has","had","are","was","were",
  "would","could","should","will","what","when","where","which","while","about","after","before","because",
  "into","onto","over","under","more","most","some","such","only","just","also","very","much","many","each",
  "your","their","there","here","you","all","any","but","for","not","our","out","get","got","let","say","said",
  "one","two","its","him","her","she","his","who","how","why","does","did","can","may","now","yes","yet",
]);

/** Plain word in the learner's own vocabulary hint, e.g. a curriculum learner line. */
export type GlossCtx = { learnerHint: string; recentContext: string };

/** A word hover reported from INSIDE a sandboxed widget iframe (see the
 *  glossBridge script in WidgetFrame.wrap): the child extracted the word and
 *  its sentence with its own caret API; WidgetFrame maps the rect from child
 *  px to screen px through the iframe's rendered box. */
export type GlossWordHit = { word: string; sentence: string; x: number; y: number; w: number; h: number };

/** Widget frames reach the GlossLayer through this window-registered API —
 *  the sandbox's opaque origin makes parent-side caretRangeFromPoint blind
 *  to iframe text, so hover detection runs child-side and the DWELL RULES
 *  (3s hold, wander reset, same model, same cache, same tooltip) stay here. */
export interface GlossHostApi {
  hover(hit: GlossWordHit): void;
  clear(): void;
  leave(): void;
}

/** Same word rules the parent-side scan uses (length, digits, paint words). */
export function isGlossable(word: string): boolean {
  return word.length >= 3 && !/^\d+$/.test(word) && !PAINT_STOP.has(word.toLowerCase());
}

/** Word under a viewport point, skipping code/widgets/etc. Null when not on a plain word. */
export function wordAtPoint(x: number, y: number): { word: string; sentence: string; rect: DOMRect } | null {
  const doc = document as Document & {
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  };
  let node: Node | null = null;
  let offset = 0;
  if (doc.caretRangeFromPoint) {
    const r = doc.caretRangeFromPoint(x, y);
    if (r) { node = r.startContainer; offset = r.startOffset; }
  }
  if (!node && doc.caretPositionFromPoint) {
    const p = doc.caretPositionFromPoint(x, y);
    if (p) { node = p.offsetNode; offset = p.offset; }
  }
  if (!node || node.nodeType !== 3) return null; // text node only
  const el = node.parentElement;
  if (!el || el.closest(SKIP_SELECTOR)) return null;
  const text = node.textContent ?? "";
  const i = Math.min(offset, text.length);
  // expand from caret to word boundaries
  let a = i, b = i;
  const isW = (ch: string) => /[\p{L}\p{N}'’-]/u.test(ch);
  while (a > 0 && isW(text[a - 1])) a--;
  while (b < text.length && isW(text[b])) b++;
  const word = text.slice(a, b).replace(/^['’-]+|['’-]+$/g, "");
  if (word.length < 3 || /^\d+$/.test(word)) return null;
  if (PAINT_STOP.has(word.toLowerCase())) return null;
  const sentence = (() => {
    const sents = text.split(/(?<=[.!?])\s+/);
    return sents.find((s) => {
      WORD_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = WORD_RE.exec(s))) {
        const w = m[0].toLowerCase();
        if (w === word.toLowerCase()) return true;
      }
      return false;
    }) ?? text.slice(Math.max(0, a - 120), Math.min(text.length, b + 120));
  })();
  // rect of just the word for tooltip anchoring
  const range = document.createRange();
  try {
    range.setStart(node, a);
    range.setEnd(node, a + word.length);
  } catch {
    return null;
  }
  const rect = range.getBoundingClientRect();
  return { word, sentence, rect };
}

const GLOSS_SYSTEM = `You are an instant in-context dictionary inside a learning app.
One line only, no questions, no follow-ups, no preamble, no markdown.
Define the target word EXACTLY as it is used in the given sentence — the sense, not every sense.
Use plain everyday words a motivated 12-year-old would follow; never be condescending to an adult; if the learner context shows an advanced register, keep it crisp and adult.
Format: (part of speech) meaning in ≤25 words — optional tiny synonym or example phrase.
If the word is a proper noun or a technical term, define what it refers to in this context.`;

export async function defineWord(
  word: string,
  ctx: GlossCtx,
  signal: AbortSignal,
  onProgress?: (partial: string) => void
): Promise<string> {
  const s = loadSettings();
  if (!s.model.trim()) return "";
  const cfg = await modelConfig(s);
  setTraceCtx({ kind: "gloss" });
  const user = `Target word: "${word}"\nSentence where it appears (plus nearby conversation for scope):\n${(ctx.recentContext ?? "").slice(-900)}\nLearner note: ${ctx.learnerHint || "(none — read the register from the sentence itself)"}`;
  let text = "";
  // Short output by design; a local model still needs a real slice of time.
  // firstByteMs raised to 90 s: a cold, thinking local model (qwen3:4b) can
  // spend >20 s before the first byte, which is not "down".
  const res = await streamChat(
    cfg,
    GLOSS_SYSTEM,
    [{ role: "user", parts: [{ type: "text", text: user }], meta: { ts: Date.now() } }],
    [],
    {
      onText: (c) => {
        text += c;
        // stream partials so the tooltip is alive during slow local models
        const first = text.split("\n")[0].replace(/^["'`*\s]+/, "");
        if (first) onProgress?.(first.slice(0, 220));
      },
    },
    signal,
    { firstByteMs: 90_000 }
  );
  if (res.stop === "aborted") return "";
  return text.replace(/^["'`*\s]+|["'`*\s]+$/g, "").split("\n")[0].slice(0, 220);
}

// cache: word+sentence → definition (a word's sense only needs re-asking in new context)
const cache = new Map<string, string>();
const CACHE_MAX = 300;
function cachePut(k: string, v: string) {
  cache.set(k, v);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value as string);
}

export function GlossLayer({
  containerRef,
  getCtx,
  onTeach,
}: {
  containerRef: React.RefObject<HTMLDivElement | null>;
  getCtx: (sentence: string) => GlossCtx;
  onTeach: (word: string) => void;
}) {
  const [tip, setTip] = useState<{ word: string; x: number; y: number; def: string; loading: boolean } | null>(null);
  const hover = useRef<{ word: string; x: number; y: number; timer: number } | null>(null);
  const reqRef = useRef<AbortController | null>(null);
  const tipRef = useRef(tip);
  tipRef.current = tip;
  const apiRef = useRef<{ hide: () => void; paint: (w: string, r: DOMRect, s: string) => void } | null>(null);

  // Widget hover bridge: dwell rules identical to the chat path — 3 s hold,
  // >8 px wander resets, word change resets; hide on leave. Coordinates are
  // already screen px (WidgetFrame mapped them through the rendered iframe).
  useEffect(() => {
    const host: GlossHostApi = {
      hover(hit) {
        if (!isGlossable(hit.word)) { host.clear(); return; }
        const cur = hover.current;
        if (cur && cur.word === hit.word && Math.abs(hit.x - cur.x) <= 8 && Math.abs(hit.y - cur.y) <= 8) return; // parked
        if (cur) window.clearTimeout(cur.timer);
        reqRef.current?.abort();
        reqRef.current = null;
        if (tipRef.current) setTip(null);
        const rect = { left: hit.x, top: hit.y, bottom: hit.y + hit.h, right: hit.x + hit.w, width: hit.w, height: hit.h } as DOMRect;
        const timer = window.setTimeout(
          () => apiRef.current?.paint(hit.word, rect, hit.sentence),
          GLOSS_HOLD_MS
        );
        hover.current = { word: hit.word, x: hit.x, y: hit.y, timer };
      },
      clear() {
        const cur = hover.current;
        if (cur) { window.clearTimeout(cur.timer); hover.current = null; }
        reqRef.current?.abort();
        reqRef.current = null;
        if (tipRef.current) setTip(null);
      },
      leave() { apiRef.current?.hide(); },
    };
    (window as unknown as { __tmeGlossHost?: GlossHostApi }).__tmeGlossHost = host;
    return () => {
      delete (window as unknown as { __tmeGlossHost?: GlossHostApi }).__tmeGlossHost;
      host.clear();
    };
  }, []);

  useEffect(() => {
    const root = containerRef.current;
    if (!root) return;
    const hide = () => {
      if (hover.current) {
        window.clearTimeout(hover.current.timer);
        hover.current = null;
      }
      reqRef.current?.abort();
      reqRef.current = null;
      setTip(null);
    };
    const paint = (word: string, rect: DOMRect, sentence: string) => {
      const key = word.toLowerCase() + "|" + sentence.slice(0, 80);
      const cached = cache.get(key);
      const x = Math.max(10, Math.min(window.innerWidth - 290, rect.left));
      const y = rect.top > 120 ? rect.top - 8 : rect.bottom + 44; // above the word (flipped below near top)
      if (cached) {
        setTip({ word, x, y, def: cached, loading: false });
        return;
      }
      setTip({ word, x, y, def: "", loading: true });
      const ctrl = new AbortController();
      reqRef.current = ctrl;
      defineWord(
        word,
        getCtx(sentence),
        ctrl.signal,
        (partial) => {
          if (tipRef.current?.word === word) setTip({ word, x, y, def: partial, loading: true });
        }
      )
        .then((def) => {
          if (ctrl.signal.aborted) return;
          const text = def || "(no definition — check the model in Settings ⚙)";
          if (def) cachePut(key, def);
          if (tipRef.current?.word === word) setTip({ word, x, y, def: text, loading: false });
        })
        .catch((e) => {
          if (ctrl.signal.aborted) return;
          const msg = e instanceof Error && /401|Unauthorized/i.test(e.message)
            ? "(model rejected the request — check the key in Settings ⚙)"
            : "(no definition available right now)";
          if (tipRef.current?.word === word) setTip({ word, x, y, def: msg, loading: false });
        });
    };
    apiRef.current = { hide, paint };
    const onMove = (e: PointerEvent) => {
      const cur = hover.current;
      if (cur && Math.abs(e.clientX - cur.x) <= 8 && Math.abs(e.clientY - cur.y) <= 8) return; // still parked
      if (cur) {
        window.clearTimeout(cur.timer);
        if (tipRef.current) setTip(null);
      }
      reqRef.current?.abort();
      reqRef.current = null;
      const hit = wordAtPoint(e.clientX, e.clientY);
      if (!hit) {
        hover.current = null;
        return;
      }
      const timer = window.setTimeout(() => paint(hit.word, hit.rect, hit.sentence), GLOSS_HOLD_MS);
      hover.current = { word: hit.word, x: e.clientX, y: e.clientY, timer };
    };
    root.addEventListener("pointermove", onMove);
    root.addEventListener("pointerleave", hide);
    root.addEventListener("click", hide);
    root.addEventListener("scroll", hide, { passive: true });
    return () => {
      root.removeEventListener("pointermove", onMove);
      root.removeEventListener("pointerleave", hide);
      root.removeEventListener("click", hide);
      root.removeEventListener("scroll", hide);
      if (hover.current) window.clearTimeout(hover.current.timer);
      reqRef.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [containerRef]);

  if (!tip) return null;
  return (
    <div className="gloss-tip" style={{ left: tip.x, top: tip.y }}>
      <span className="gloss-word">{tip.word}</span>
      {tip.loading ? <span className="gloss-def loading">defining…</span> : <span className="gloss-def">{tip.def}</span>}
      {!tip.loading && (
        <button
          className="gloss-teach"
          onClick={(e) => {
            e.stopPropagation();
            onTeach(tip.word);
          }}
        >
          🎓 teach me this word
        </button>
      )}
    </div>
  );
}
