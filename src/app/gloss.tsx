// Hover-to-define: park the pointer on any word → it highlights fast
// (GLOSS_HIGHLIGHT_MS) with a left→right fill showing how much dwell is left
// (GLOSS_HOLD_MS total), then the lookup runs and the definition lands in the
// Terminology pane (and a quick tooltip in place). The definition comes from
// the session's own model (it is the only thing that knows both the
// conversation and the calibration), one-shot, cached.

import { useEffect, useRef, useState } from "react";
import { streamChat } from "../core/providers";
import { setTraceCtx } from "../core/trace";
import { loadSettings, modelConfig } from "./settings";

export const GLOSS_HOLD_MS = 3000;
/** How fast the word gets highlighted after the pointer parks on it. */
export const GLOSS_HIGHLIGHT_MS = 200;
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

/** Where a looked-up word came from, so the Terminology pane can say so. */
export type GlossSource = "chat" | "widget";

/** A completed lookup — the Terminology pane's unit of memory. */
export type GlossDefined = { word: string; def: string; sentence: string; src: GlossSource };

/** Widget frames reach the GlossLayer through this window-registered API —
 *  the sandbox's opaque origin makes parent-side caretRangeFromPoint blind
 *  to iframe text, so hover detection runs child-side and the DWELL RULES
 *  (highlight fast, define on dwell, wander reset, one model, one cache)
 *  stay here. */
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

type HoverState = {
  word: string;
  x: number;
  y: number;
  sentence: string;
  src: GlossSource;
  hlTimer: number; // -> highlight appears
  dwellTimer: number; // -> lookup runs
};

export function GlossLayer({
  containerRef,
  getCtx,
  onTeach,
  onDefined,
}: {
  containerRef: React.RefObject<HTMLDivElement | null>;
  getCtx: (sentence: string) => GlossCtx;
  onTeach: (word: string) => void;
  /** Fires for every COMPLETED definition (fresh or cached), so the session
   *  can keep a durable Terminology record; the parent dedupes. */
  onDefined: (d: GlossDefined) => void;
}) {
  const [tip, setTip] = useState<{ word: string; x: number; y: number; def: string; loading: boolean } | null>(null);
  // The highlight overlay: viewport-px box around the word being dwelt on.
  // `key` restarts the CSS fill animation for each fresh hover.
  const [hl, setHl] = useState<{ word: string; x: number; y: number; w: number; h: number; key: number } | null>(null);
  const hover = useRef<HoverState | null>(null);
  const reqRef = useRef<AbortController | null>(null);
  const tipRef = useRef(tip);
  tipRef.current = tip;
  const onDefinedRef = useRef(onDefined);
  onDefinedRef.current = onDefined;

  // Shared machine for BOTH paths (chat pointermove and the widget bridge):
  // park on a word -> highlight at 200 ms with a fill that sweeps left→right
  // over the remaining dwell -> at 3 s the lookup paints. Any wander, word
  // change, leave, click or scroll disarms both timers.
  const beginHover = (word: string, x: number, y: number, w: number, h: number, sentence: string, src: GlossSource) => {
    const cur = hover.current;
    if (cur && cur.word === word && Math.abs(x - cur.x) <= 8 && Math.abs(y - cur.y) <= 8) return; // still parked
    endHover();
    const hlTimer = window.setTimeout(() => {
      if (hover.current?.word === word) setHl({ word, x, y, w, h, key: Date.now() });
    }, GLOSS_HIGHLIGHT_MS);
    const dwellTimer = window.setTimeout(() => {
      setHl(null); // the fill completed its job; the answer arrives next
      paint(word, x, y, w, h, sentence, src);
    }, GLOSS_HOLD_MS);
    hover.current = { word, x, y, sentence, src, hlTimer, dwellTimer };
  };
  const endHover = () => {
    const cur = hover.current;
    if (cur) {
      window.clearTimeout(cur.hlTimer);
      window.clearTimeout(cur.dwellTimer);
      hover.current = null;
    }
    reqRef.current?.abort();
    reqRef.current = null;
    setHl(null);
    setTip(null);
  };

  const paint = (word: string, x0: number, y0: number, _w: number, h: number, sentence: string, src: GlossSource) => {
    const rect = { left: x0, top: y0, bottom: y0 + h, right: x0 + _w, width: _w, height: h } as DOMRect;
    const key = word.toLowerCase() + "|" + sentence.slice(0, 80);
    const cached = cache.get(key);
    const x = Math.max(10, Math.min(window.innerWidth - 290, rect.left));
    const y = rect.top > 120 ? rect.top - 8 : rect.bottom + 44; // above the word (flipped below near top)
    if (cached) {
      setTip({ word, x, y, def: cached, loading: false });
      onDefinedRef.current({ word, def: cached, sentence, src });
      return;
    }
    setTip({ word, x, y, def: "", loading: true });
    const ctrl = new AbortController();
    reqRef.current = ctrl;
    defineWord(
      word,
      getCtxRef.current(sentence),
      ctrl.signal,
      (partial) => {
        if (tipRef.current?.word === word) setTip({ word, x, y, def: partial, loading: true });
      }
    )
      .then((def) => {
        if (ctrl.signal.aborted) return;
        const text = def || "(no definition — check the model in Settings ⚙)";
        if (def) {
          cachePut(key, def);
          onDefinedRef.current({ word, def, sentence, src });
        }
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

  // getCtx/onTeach change on nearly every render; route through refs so the
  // listener wiring below mounts once.
  const getCtxRef = useRef(getCtx);
  getCtxRef.current = getCtx;

  // Widget hover bridge: coordinates are already screen px (WidgetFrame
  // mapped them through the rendered iframe). dwell rules come from the
  // shared machine above — identical to the chat path.
  useEffect(() => {
    const host: GlossHostApi = {
      hover(hit) {
        if (!isGlossable(hit.word)) { endHover(); return; }
        beginHover(hit.word, hit.x, hit.y, hit.w, hit.h, hit.sentence, "widget");
      },
      clear() { endHover(); },
      leave() { endHover(); },
    };
    (window as unknown as { __tmeGlossHost?: GlossHostApi }).__tmeGlossHost = host;
    return () => {
      delete (window as unknown as { __tmeGlossHost?: GlossHostApi }).__tmeGlossHost;
      endHover();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const root = containerRef.current;
    if (!root) return;
    const onMove = (e: PointerEvent) => {
      const hit = wordAtPoint(e.clientX, e.clientY);
      if (!hit) {
        const cur = hover.current;
        // ignore movement inside the currently highlighted word's own box
        if (cur && cur.src === "chat" && Math.abs(e.clientX - cur.x) <= 8 && Math.abs(e.clientY - cur.y) <= 8) return;
        endHover();
        return;
      }
      beginHover(hit.word, e.clientX, e.clientY, hit.rect.width, hit.rect.height, hit.sentence, "chat");
    };
    root.addEventListener("pointermove", onMove);
    root.addEventListener("pointerleave", endHover);
    root.addEventListener("click", endHover);
    root.addEventListener("scroll", endHover, { passive: true });
    return () => {
      root.removeEventListener("pointermove", onMove);
      root.removeEventListener("pointerleave", endHover);
      root.removeEventListener("click", endHover);
      root.removeEventListener("scroll", endHover);
      endHover();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [containerRef]);

  return (
    <>
      {hl && (
        <div
          key={hl.key}
          className="gloss-hl"
          style={{
            left: hl.x,
            top: hl.y,
            width: hl.w,
            height: hl.h,
            ["--gloss-fill" as string]: `${GLOSS_HOLD_MS - GLOSS_HIGHLIGHT_MS}ms`,
          }}
        >
          <span className="gloss-hl-fill" />
        </div>
      )}
      {tip && (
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
      )}
    </>
  );
}
