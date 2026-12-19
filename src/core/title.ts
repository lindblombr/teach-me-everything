// ─── Session title + curriculum progress derivation ────────────────────────
// Pure, framework-free helpers shared by the app shell. Two jobs:
//   1. Titles: the session list is a navigation surface, so titles must read
//      as descriptions of the LESSON, not fragments of the originating prompt
//      ("I want to learn…" prefixes were the complaint). Two deterministic
//      sources, no extra model calls:
//        - titleFromPrompt(): first-prompt cleanup (filler stripping) for
//          brand-new sessions, before any curriculum exists.
//        - bestSessionTitle(): the curriculum's human-readable title (the
//          model's own roadmap summary, emitted right after calibration)
//          once one exists. Applied at render time so pre-existing sessions
//          upgrade without being reopened.
//   2. Progress: done/total steps of the CURRENT curriculum for the session
//      list's progress bars.

import type { Session } from "./types";
// Explicit .ts extension: this module is loaded directly by `node --test`
// (type stripping requires real specifiers). Vite/esbuild resolve it too.
import { latestCurriculum } from "./progress.ts";

// Filler prefixes, applied repeatedly until stable. Ordered most-specific
// first; each is anchored at the start and case-insensitive. Deliberately
// conservative: question openers ("how do…", "what is…") make decent titles
// and are NOT stripped.
const FILLER_PREFIXES: RegExp[] = [
  // greetings / discourse openers
  /^(?:hi|hey|hello|ok|okay|alright|so|um|well|yeah|now)[,!\s]+/i,
  // "I want to learn about X" · "I'd like to understand X" · "we need to master X"
  // (\s* between subject and auxiliary so contractions match: "I'd like" = i +
  //  'd like with no space; \b before \s* so a bare "I want to learn" strips
  //  to nothing → "New lesson", while "learning" can't half-match.)
  /^(?:i|i'm|i am|we|we're|let's|lets)\s*(?:want|'d like|would like|'d love|would love|need|love|enjoy|am trying|'m trying|am learning)\s+to\s+(?:learn|understand|know|master|grasp|study|explore)\b\s*(?:about\s+|the\s+)?/i,
  // "teach me X" · "explain me X" (non-standard but seen) · "help me with X"
  /^(?:please\s+)?(?:teach|explain|help|show)\s+(?:me|us)\s+(?:to\s+)?(?:learn|understand|know|about|with|how)?\s*/i,
  // "can you explain X" · "could you teach me X"
  /^(?:can|could|would)\s+(?:you|we)\s+(?:please\s+)?(?:teach|explain|help|show)\s+(?:me|us)?\s*(?:to\s+)?(?:learn|understand|about)?\s*/i,
  // "I'm trying to learn X"
  /^(?:i(?:'m| am)?|we(?:'re| are)?)\s+(?:trying|wanting)\s+to\s+(?:learn|understand|know|master)\b\s*(?:about\s+|the\s+)?/i,
  // bare imperatives: "learn X" · "explain X" · "describe X"
  /^(?:please\s+)?(?:learn|understand|study|explore|explain|describe)\s+(?:me\s+)?(?:to\s+)?(?:about\s+)?/i,
];

/**
 * Clean a raw first prompt into a title: strip filler openers, collapse
 * whitespace, capitalize, truncate at a word boundary. Falls back to
 * "New lesson" when the message was pure filler (nothing descriptive left).
 */
export function titleFromPrompt(raw: string): string {
  let t = (raw || "").replace(/\s+/g, " ").trim();
  t = t.replace(/^\[CONFUSED\]\s*/i, "");
  let changed = true;
  while (changed) {
    changed = false;
    for (const re of FILLER_PREFIXES) {
      const m = re.exec(t);
      if (m && m[0].length > 0) {
        t = t.slice(m[0].length).trim();
        changed = true;
      }
    }
  }
  if (!t) return "New lesson";
  t = t.charAt(0).toUpperCase() + t.slice(1);
  return t.length > 48 ? `${t.slice(0, 48).replace(/\s+\S*$/, "")}…` : t;
}

const truncate = (s: string, max: number): string =>
  s.length > max ? `${s.slice(0, max).replace(/\s+\S*$/, "")}…` : s;

/**
 * The best available title for a session: the latest curriculum's
 * human-readable title when one exists (model-generated lesson description),
 * otherwise the session's stored title cleaned of filler openers. The
 * cleanup runs at render time so sessions created before titleFromPrompt
 * existed ("I want to learn…") improve without a storage migration.
 * titleFromPrompt is deterministic and idempotent, so repeated renders are
 * stable.
 */
export function bestSessionTitle(s: Session): string {
  const c = latestCurriculum(s);
  const ct = (c?.title || "").replace(/\s+/g, " ").trim();
  if (ct) return truncate(ct, 64);
  return titleFromPrompt(s.title);
}