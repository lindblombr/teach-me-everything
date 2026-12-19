// ─── Curriculum progress derivation ────────────────────────────────────────
// Pure, framework-free helper for the session list's progress display.
// A session can stack curricula (topic switches); the CURRENT one is the
// most recently updated — that's the roadmap the learner is actually on.
// Remediation side-paths (steps with a parent) are excluded from both
// counts so a catch-up detour doesn't move the lesson's completion %.

import type { Curriculum, Session } from "./types";

export type CurriculumProgress = { done: number; total: number; pct: number };

/** The latest curriculum by updatedAt, or null when the session has none. */
export function latestCurriculum(
  s: Pick<Session, "curricula"> | undefined
): Curriculum | null {
  const list = Object.values(s?.curricula ?? {});
  if (!list.length) return null;
  return list.reduce((a, b) => (b.updatedAt >= a.updatedAt ? b : a));
}

/**
 * Completion of the current curriculum. Null when the session has no
 * curriculum yet (nothing to show a bar for). Steps that are pure
 * remediation side-paths don't count toward done or total; a degenerate
 * curriculum with only side-paths falls back to counting all steps.
 */
export function curriculumProgress(
  s: Pick<Session, "curricula"> | undefined
): CurriculumProgress | null {
  const c = latestCurriculum(s);
  if (!c) return null;
  const main = c.steps.filter((st) => !st.parent);
  const steps = main.length ? main : c.steps;
  const done = steps.filter((st) => st.status === "done").length;
  const total = steps.length;
  return { done, total, pct: total ? Math.round((100 * done) / total) : 0 };
}