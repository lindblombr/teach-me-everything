// Widget guardrails: static lint + smoke-test evaluation + the "doctor"
// repair path. Framework-free per architecture rules (no React/Tauri here).
//
// Why this exists (user-observed, Nov 29 2026): the agent produced widgets
// that were either confusing (no idea what to do) or inert (input went
// nowhere). A model asserting "it works" is not evidence — so the app now
// MOUNTS EVERY WIDGET, CLICKS EVERY CONTROL, and measures whether anything
// happens, and auto-asks the model to fix it when it doesn't. The harness
// that drives this lives in app/WidgetFrame.tsx; docs/GUARDRAILS.md has the
// enforcement table.

export type SmokeReport = {
  /** JS runtime errors captured during boot + interaction (max 3) */
  errors: string[];
  /** interactive controls found (button/input/select/[role=button]) */
  controls: number;
  /** controls the harness actually exercised */
  checked: number;
  /** non-watermark DOM mutations observed while inputs were exercised */
  mutations: number;
  /** widget uses a canvas */
  canvas: boolean;
  /** canvas pixels changed on their own (animation loop present) */
  animating: boolean;
  /** canvas pixels changed after a synthetic pointer drag */
  canvasResponded: boolean;
  /** content is wider than the frame (horizontal overflow → horizontal scrollbar) */
  wide?: boolean;
  /** a visible imperative instruction is present ("Try…", "Drag…", …) */
  instructions: boolean;
  /** harness reached its own finish line; false = watchdog fired (hang/crash) */
  completed: boolean;
};

/** Static problems worth fixing BEFORE we even mount the widget. */
export function lintWidgetHtml(html: string): string[] {
  const issues: string[] = [];
  const hit = (re: RegExp, msg: string) => {
    if (re.test(html)) issues.push(msg);
  };
  hit(/(?:src|href)\s*=\s*["']https?:/i, "references an external URL — widgets must be fully self-contained");
  hit(/\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource/, "uses network APIs (fetch/XHR/WebSocket) — not allowed in widgets");
  hit(/window\s*\.\s*(?:top|parent)|\bparent\s*\.\s*postMessage|document\.cookie/, "tries to reach the embedding page (window.top/parent) — sandboxed and refused; remove it");
  hit(/localStorage|sessionStorage|indexedDB/, "uses browser storage — not available in the sandbox; keep all state in JS variables");
  hit(/<form|target\s*=\s*["']_top/, "uses a form/top-target navigation — not allowed");
  hit(/\b(?:alert|confirm|prompt)\s*\(/, "uses alert/confirm/prompt — blocked in the sandbox; show feedback inside the widget instead");
  hit(/document\.write/, "uses document.write — breaks the harness; build DOM with createElement instead");
  hit(/100\s*(?:vh|dvh|svh|lvh)/i, "uses viewport-height units (100vh) — the frame auto-sizes to content, and vh units make it chase the viewport in a grow loop; use natural content height");
  hit(/\binnerHeight\b/, "reads window.innerHeight — the frame auto-sizes to content; sizing your own box to the viewport creates a report→grow→report loop; use natural content height");
  hit(/(?:html|body)\s*(?:,[^{]*)?\{[^}]*\bheight\s*:\s*100%/i, "sets html/body height:100% — combined with % children this chains to the frame height and grow-loops; leave body at natural height");
  if (!/<canvas|<button|<input|<select|<textarea|role\s*=\s*["']button["']/i.test(html)) {
    issues.push("no <canvas>/<button>/<input>/<select> anywhere — the smoke test will read it as non-interactive; give the learner something to poke");
  }
  return issues;
}

/** Turn a smoke report into human/model-readable failure reasons. Empty = pass. */
export function evaluateSmoke(r: SmokeReport): string[] {
  const why: string[] = [];
  if (!r.completed) {
    why.push("the widget never finished booting within 8s — possible infinite loop or it never reached load");
  }
  for (const e of r.errors.slice(0, 3)) why.push(`JS error: ${e}`);
  if (r.controls === 0 && !r.canvas) {
    why.push("nothing interactive found — the learner has no controls; add at least one obvious button/slider/toggle (or a draggable canvas)");
  }
  const responsive = r.mutations > 0 || r.animating || r.canvasResponded;
  if (r.checked === 0 && !r.canvas) {
    why.push("the harness could not exercise any control — controls may be invisible or covered");
  } else if (!responsive) {
    why.push("no visible response to input — clicking/dragging every control changed nothing on screen");
  }
  if (!r.instructions) {
    why.push("no visible instruction — the learner can't tell what to do; add a short 'Try: …' line near the controls");
  }
  if (r.wide) {
    why.push("content overflows the frame horizontally (horizontal scrollbar) — layout must be fluid: no fixed widths above ~540px, canvas/svg need style=\"max-width:100%\"");
  }
  return why;
}

/** Short, strict system prompt for the repair call. */
export const DOCTOR_SYSTEM = `You are fixing an interactive HTML learning widget that FAILED its automated acceptance harness in the Teach Me Everything app.

The harness mounts the widget, clicks/dragges every control, and measures what happens. You will get the widget source and the exact failure reasons. Fix ALL of them.

Hard requirements the next version must satisfy:
1. Zero JS errors on load and during interaction (check every identifier exists; no reliance on events that never fire).
2. At least one OBVIOUS interactive control (button, slider, toggle, or a draggable canvas), visible without scrolling.
3. Every control must cause a VISIBLE change on screen (text, position, color, or canvas pixels) within a moment of the input. Wire 'input' (not just 'change') on sliders.
4. One short visible instruction line telling the learner exactly what to do, starting with an imperative verb: "Try:", "Drag:", "Click:" …
5. Self-contained: inline CSS/JS only, no external URLs, no fetch, no storage, no alert(), never touches window.top/parent.
6. Keep it teaching the same concept; do not embed answers to questions the tutor may ask.
7. Your viewport is EXACTLY 460px wide (fixed by the host): fluid layout that fits it with zero horizontal overflow (canvas/svg/img: style="max-width:100%"), no 100vh/height:100% anywhere, natural content height. The host owns html/body (font, color, margins, background) — don't style or reset them.

Reply with the complete fixed document fenced exactly as:
\`\`\`widget
<!doctype html> … full document …
\`\`\`
No other prose.`;

export function doctorUserPrompt(html: string, issues: string[]): string {
  return `Widget source:\n\n\`\`\`widget\n${html}\n\`\`\`\n\nHarness failure reasons:\n${issues.map((i) => `- ${i}`).join("\n")}`;
}

/** Extract the ```widget fence from a doctor reply. Null when absent/incomplete. */
export function extractWidgetFence(text: string): string | null {
  const m = /```widget\s*\n([\s\S]*?)```/.exec(text);
  if (m && m[1].trim().length > 40) return m[1].trim();
  // smaller models sometimes drop the fence and reply with a raw document
  const doc = /<!doctype html[\s\S]*<\/html>/i.exec(text) || /<html[\s\S]*<\/html>/i.exec(text);
  return doc ? doc[0].trim() : null;
}

/**
 * Ask the model for a fixed widget. `callModel` is injected by the app shell
 * (it owns settings/keys), keeping this layer framework- and transport-free.
 */
export async function doctorWidget(
  html: string,
  issues: string[],
  callModel: (system: string, user: string) => Promise<string>
): Promise<string | null> {
  const reply = await callModel(DOCTOR_SYSTEM, doctorUserPrompt(html, issues));
  const fixed = extractWidgetFence(reply);
  return fixed ?? null;
}

// ─── topic consistency (issue #1, gap 3) ───────────────────────────────────
// A poisoned page that convinces the model to emit a widget is still
// sandboxed, but the widget could carry social-engineering content aimed at
// a minor. Cheap heuristic, per the issue: a widget built right after web
// tools should share vocabulary with the lesson (user messages + curriculum).
// Zero shared tokens → FLAG (trace tape + subtle UI marker). Never blocks:
// legitimate lessons drift vocabulary too, and a false block is worse than
// a flagged visual the owner can inspect.

const TOPIC_STOPWORDS = new Set([
  "that", "this", "with", "from", "have", "your", "into", "than", "then",
  "they", "them", "their", "what", "when", "where", "which", "while",
  "will", "would", "about", "after", "again", "because", "been", "being",
  "cannot", "could", "does", "doing", "down", "each", "few", "more",
  "most", "other", "ours", "over", "own", "same", "should", "some", "such",
  "through", "under", "very", "were", "what", "when", "where", "who", "why",
  "how", "all", "any", "each", "out", "you", "your", "are", "was", "were",
  "has", "had", "his", "her", "its", "our", "the", "and", "for", "not",
  "but", "can", "just", "like", "make", "made", "using", "use", "used",
  "him", "she", "one", "two", "now", "new", "way", "see", "well", "also",
  "back", "even", "want", "give", "tell", "said", "says", "next", "last",
  "best", "better", "very", "much", "many", "most", "only", "take", "took",
  "come", "came", "goes", "going", "look", "looks", "help", "needs", "need",
]);

/** Lowercase content words (≥3 chars, minus stopwords) — the token set. */
export function tokenizeTopics(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.toLowerCase().matchAll(/[a-z][a-z0-9'-]{2,}/g)) {
    if (!TOPIC_STOPWORDS.has(m[0])) out.add(m[0]);
  }
  return out;
}

/** Visible text of a widget document: script/style/noscript bodies and tags removed. */
export function widgetVisibleText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ");
}

export type TopicCheck = {
  /** true = keep (shared vocabulary, or nothing to judge against) */
  ok: boolean;
  /** tokens shared between widget text and lesson topic */
  shared: number;
  /** judgeable tokens in the widget's visible text */
  widgetTokens: number;
};

/**
 * Compare a widget's visible text against the lesson's topic tokens.
 * `topicTokens` empty → nothing to judge → ok. Widget with zero judgeable
 * tokens → ok. Otherwise ok iff at least one shared token.
 */
export function widgetTopicCheck(
  widgetHtml: string,
  topicTokens: Set<string>
): TopicCheck {
  const widgetTokens = tokenizeTopics(widgetVisibleText(widgetHtml));
  if (topicTokens.size === 0 || widgetTokens.size === 0)
    return { ok: true, shared: 0, widgetTokens: widgetTokens.size };
  let shared = 0;
  for (const t of widgetTokens) if (topicTokens.has(t)) shared++;
  return { ok: shared > 0, shared, widgetTokens: widgetTokens.size };
}
