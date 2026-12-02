// Hover-to-define: park the pointer on any word → it highlights fast
// (GLOSS_HIGHLIGHT_MS) with a left→right fill showing how much dwell is left
// (GLOSS_HOLD_MS total). When the fill completes there is NO tooltip: the
// lookup lands as a card in the session's Terminology pane, which streams
// the definition in. The definition comes from the session's own model (it
// is the only thing that knows both the conversation and the calibration),
// one-shot, cached.

import { useEffect, useRef, useState } from "react";
import { streamChat } from "../core/providers";
import { setTraceCtx } from "../core/trace";
import { loadSettings, modelConfig } from "./settings";
import { loadScale } from "./fontScale";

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
export type GlossDefined = { word: string; def: string; sentence: string; src: GlossSource; sid: string };
/** A lookup that has just armed (fill finished, model thinking). */
export type GlossLookup = { word: string; sentence: string; src: GlossSource; sid: string };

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

// Geometric hover tolerance (viewport px). The caret probe answers EVEN
// FROM BLANK SPACE — it snaps to the nearest caret, so a pointer sitting
// in the margin beside a line happily 'hits' that line's first or last
// word. A hit is only real if the pointer lands inside the word's own
// glyph box; the pads are small enough that margins arm nothing, yet big
// enough for word gaps, glyph ascender/descender slack and line leading.
const HIT_PAD_X = 4;
const HIT_PAD_Y = 5;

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
  // Gate on GEOMETRY, not on the caret's good offices: the pointer must
  // actually land on one of the word's client rects (a wrapped word is
  // checked per line-segment; that segment is then the highlight box).
  // Whitespace hovers — left of a line, past a sentence's end, between
  // paragraphs — find a caret but no word under the pointer, and arm
  // nothing.
  const range = document.createRange();
  try {
    range.setStart(node, a);
    range.setEnd(node, a + word.length);
  } catch {
    return null;
  }
  const rects = range.getClientRects();
  let rect: DOMRect | null = null;
  for (let k = 0; k < rects.length; k++) {
    const rc = rects[k];
    if (rc.width <= 0 || rc.height <= 0) continue;
    if (
      x >= rc.left - HIT_PAD_X &&
      x <= rc.right + HIT_PAD_X &&
      y >= rc.top - HIT_PAD_Y &&
      y <= rc.bottom + HIT_PAD_Y
    ) {
      rect = rc;
      break;
    }
  }
  if (!rect) return null;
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
        // stream partials so the Terminology card is alive during slow models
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

/** The visual box the highlight must sit on, in EYE coordinates (viewport
 *  px). Both sources — chat Range rects and widget-bridge screen maps — are
 *  already in this space; CSS placement is corrected empirically below. */
type VisBox = { x: number; y: number; w: number; h: number };
type HoverState = {
  word: string;
  px: number; // pointer position — wander check ONLY, never the box
  py: number;
  box: VisBox; // the WORD's visual box — what the highlight must cover
  sentence: string;
  src: GlossSource;
  hlTimer: number;
  dwellTimer: number;
};
type HlState = {
  key: number; // restarts the CSS fill per hover
  target: VisBox; // where the box must END UP (visual px)
  x: number; // current CSS placement (converges toward target)
  y: number;
  w: number;
  h: number;
};

export function GlossLayer({
  containerRef,
  getCtx,
  onLookup,
  onProgress,
  onDefined,
  sid,
}: {
  sid: string; // current session id — lookups belong to the session they started in
  containerRef: React.RefObject<HTMLDivElement | null>;
  getCtx: (sentence: string) => GlossCtx;
  /** Fill finished, lookup armed — open the Terminology card in "looking
   *  up" state. Cache hits fire this immediately followed by onDefined. */
  onLookup: (d: GlossLookup) => void;
  /** Streaming partial of the definition. */
  onProgress: (d: GlossLookup & { partial: string }) => void;
  /** Final definition (fresh or cached). */
  onDefined: (d: GlossDefined) => void;
}) {
  const [hl, setHl] = useState<HlState | null>(null);
  const hover = useRef<HoverState | null>(null);
  // Lookups are hover-INDEPENDENT once the dwell completes. Moving the mouse
  // (even onto another word) must never cancel an in-flight definition: the
  // answer belongs to the Terminology pane, not to wherever the pointer is.
  // The old abort-on-next-hover killed most lookups ('Request cancelled' ran
  // through the whole tape) and left the pane looking dead.
  const inflightRef = useRef(new Map<string, AbortController>());
  useEffect(
    () => () => {
      for (const c of inflightRef.current.values()) c.abort("layer-unmount");
      inflightRef.current.clear();
    },
    []
  );
  // Callbacks change every render; route through a ref so listeners mount once.
  const cbs = useRef({ getCtx, onLookup, onProgress, onDefined });
  cbs.current = { getCtx, onLookup, onProgress, onDefined };
  const sidRef = useRef(sid);
  sidRef.current = sid;

  // Shared machine for BOTH paths (chat pointermove and the widget bridge):
  // park on a word -> highlight THE WORD at 200 ms with a fill sweeping
  // left→right over the remaining dwell -> at 3 s the lookup runs and its
  // card lives in the Terminology pane. Any wander, word change, leave,
  // click or scroll disarms both timers.
  const beginHover = (word: string, px: number, py: number, box: VisBox, sentence: string, src: GlossSource) => {
    const cur = hover.current;
    if (cur && cur.word === word && Math.abs(px - cur.px) <= 8 && Math.abs(py - cur.py) <= 8) return; // still parked
    endHover();
    const hlTimer = window.setTimeout(() => {
      if (hover.current?.word === word) {
        // Seed with the app's own zoom (the correction effect re-measures and
        // fixes in one frame if the engine disagrees — but this way even the
        // first painted frame lands on the word).
        const S0 = loadScale();
        setHl({ key: Date.now(), target: box, x: box.x / S0, y: box.y / S0, w: box.w / S0, h: box.h / S0 });
      }
    }, GLOSS_HIGHLIGHT_MS);
    const dwellTimer = window.setTimeout(() => {
      setHl(null); // the fill completed its job; activity continues in the pane
      lookup(word, sentence, src);
    }, GLOSS_HOLD_MS);
    hover.current = { word, px, py, box, sentence, src, hlTimer, dwellTimer };
  };
  const endHover = () => {
    const cur = hover.current;
    if (cur) {
      window.clearTimeout(cur.hlTimer);
      window.clearTimeout(cur.dwellTimer);
      hover.current = null;
    }
    setHl(null);
  };

  const lookup = (word: string, sentence: string, src: GlossSource) => {
    const key = word.toLowerCase() + "|" + sentence.slice(0, 80);
    const sid = sidRef.current;
    const cached = cache.get(key);
    if (cached) {
      cbs.current.onLookup({ word, sentence, src, sid });
      cbs.current.onDefined({ word, def: cached, sentence, src, sid });
      return;
    }
    cbs.current.onLookup({ word, sentence, src, sid });
    if (inflightRef.current.has(key)) return; // its card is already pending in the pane
    const ctrl = new AbortController();
    inflightRef.current.set(key, ctrl);
    const done = () => inflightRef.current.delete(key);
    defineWord(word, cbs.current.getCtx(sentence), ctrl.signal, (partial) => {
      cbs.current.onProgress({ word, sentence, src, sid, partial });
    })
      .then((def) => {
        done();
        if (!def) return;
        cachePut(key, def);
        cbs.current.onDefined({ word, def, sentence, src, sid });
      })
      .catch(() => {
        // aborted (session teardown) or dead model: the card gives up
        // honestly on App's 120 s timer rather than spin forever
        done();
      });
  };

  // Empirical placement correction: `position: fixed` under the app's CSS
  // zoom interprets left/top/width in UNZOOMED px (visual = css × zoom) in
  // some engines and in visual px in others — Chrome measured dx=207px off
  // at 1.25× for a word near mid-screen. Measure the overlay's OWN visual
  // rect against the target, derive the effective scale from its rendered
  // width, and converge. Engine-agnostic; typically done in one frame.
  // Measurement lives INSIDE the effect (which runs after commit) so every
  // measurement sees the last placement — chaining rAF after setState races
  // React's commit and repeatedly re-adds the same delta.
  const hlRef = useRef<HTMLDivElement | null>(null);
  const triesRef = useRef(0);
  const lastKeyRef = useRef(0);
  const waitRef = useRef(0);
  useEffect(() => {
    if (!hl) return;
    if (lastKeyRef.current !== hl.key) {
      lastKeyRef.current = hl.key;
      triesRef.current = 0;
    }
    const el = hlRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    if (r.width <= 0) {
      // rect not laid out yet — retry a few times until the first real
      // measurement; never treat "no rect" as "correct position"
      if (triesRef.current++ < 6) waitRef.current = window.setTimeout(() => setHl((h) => h && { ...h }), 50);
      return;
    }
    const dx = hl.target.x - r.left;
    const dy = hl.target.y - r.top;
    if (Math.abs(dx) <= 1 && Math.abs(dy) <= 1) return;
    const S = r.width / hl.w;
    if (triesRef.current++ >= 8 || S <= 0) return; // give up rather than loop
    setHl((h) =>
      h && { ...h, x: h.x + dx / S, y: h.y + dy / S, w: Math.max(4, h.target.w / S), h: Math.max(4, h.target.h / S) }
    );
    return () => window.clearTimeout(waitRef.current);
  }, [hl]);

  // Widget hover bridge: coordinates are already screen px (WidgetFrame
  // mapped them through the rendered iframe). Dwell rules come from the
  // shared machine above — identical to the chat path.
  useEffect(() => {
    const host: GlossHostApi = {
      hover(hit) {
        if (!isGlossable(hit.word)) { endHover(); return; }
        beginHover(hit.word, hit.x, hit.y, { x: hit.x, y: hit.y, w: hit.w, h: hit.h }, hit.sentence, "widget");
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
        // ignore micro-movement while still parked on the current word
        if (cur && Math.abs(e.clientX - cur.px) <= 8 && Math.abs(e.clientY - cur.py) <= 8) return;
        endHover();
        return;
      }
      beginHover(
        hit.word,
        e.clientX,
        e.clientY,
        { x: hit.rect.left, y: hit.rect.top, w: hit.rect.width, h: hit.rect.height },
        hit.sentence,
        "chat"
      );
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

  if (!hl) return null;
  return (
    <div
      key={hl.key}
      ref={hlRef}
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
  );
}
