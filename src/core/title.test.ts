// Session title + curriculum progress unit tests (npm test / node --test).

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { bestSessionTitle, titleFromPrompt } from "./title.ts";
import { curriculumProgress, latestCurriculum } from "./progress.ts";
import type { Curriculum, Session } from "./types.ts";

const mkSession = (over: Partial<Session> = {}): Session => ({
  id: "s_test",
  title: "",
  createdAt: 0,
  updatedAt: 0,
  msgs: [],
  curricula: {},
  ...over,
});

const mkCurriculum = (over: Partial<Curriculum> = {}): Curriculum => ({
  id: "c1",
  title: "Roadmap",
  steps: [],
  updatedAt: 0,
  ...over,
});

// ─── titleFromPrompt ───────────────────────────────────────────────────────

test("titleFromPrompt strips the complained-about openers", () => {
  assert.equal(titleFromPrompt("I want to learn how photosynthesis works"), "How photosynthesis works");
  assert.equal(titleFromPrompt("I'd like to understand linear algebra"), "Linear algebra");
  assert.equal(titleFromPrompt("I want to learn about the water cycle"), "The water cycle");
  assert.equal(titleFromPrompt("teach me about boat engines"), "Boat engines");
  assert.equal(titleFromPrompt("Can you explain why the sky is blue?"), "Why the sky is blue?");
  assert.equal(titleFromPrompt("help me understand fractions"), "Fractions");
});

test("titleFromPrompt: stacked fillers strip repeatedly", () => {
  assert.equal(titleFromPrompt("OK so I want to learn about fractions"), "Fractions");
  assert.equal(titleFromPrompt("Hi! I'd like to understand how engines work"), "How engines work");
});

test("titleFromPrompt keeps question openers (they make good titles)", () => {
  assert.equal(titleFromPrompt("How do carburetors work?"), "How do carburetors work?");
  assert.equal(titleFromPrompt("What is a slope field?"), "What is a slope field?");
  assert.equal(titleFromPrompt("why is the sky blue"), "Why is the sky blue");
});

test("titleFromPrompt: pure filler falls back, whitespace collapses, CONFUSED stripped", () => {
  assert.equal(titleFromPrompt("I want to learn"), "New lesson");
  assert.equal(titleFromPrompt(""), "New lesson");
  assert.equal(titleFromPrompt("  lots   of\tspace  "), "Lots of space");
  assert.equal(titleFromPrompt("[CONFUSED] I'm stuck on step 3"), "I'm stuck on step 3");
});

test("titleFromPrompt truncates at a word boundary with ellipsis", () => {
  const long = titleFromPrompt("the complete history of marine steam engine governance and regulations");
  assert.ok(long.length <= 49, `too long: ${long.length}`);
  assert.ok(long.endsWith("…"));
  assert.ok(!long.slice(0, -1).endsWith(" "));
});

test("titleFromPrompt is idempotent (render-time reuse is stable)", () => {
  const once = titleFromPrompt("I want to learn about marine engines");
  assert.equal(titleFromPrompt(once), once);
});

// ─── bestSessionTitle ──────────────────────────────────────────────────────

test("bestSessionTitle prefers the curriculum title (model-generated description)", () => {
  const s = mkSession({
    title: "I want to learn about fractions",
    curricula: { c1: mkCurriculum({ title: "Fractions & Rational Numbers", updatedAt: 5 }) },
  });
  assert.equal(bestSessionTitle(s), "Fractions & Rational Numbers");
});

test("bestSessionTitle uses the LATEST curriculum when several are stacked", () => {
  const s = mkSession({
    title: "old prompt",
    curricula: {
      old: mkCurriculum({ id: "old", title: "Boat Engines", updatedAt: 1 }),
      new: mkCurriculum({ id: "new", title: "Marine Electronics", updatedAt: 9 }),
    },
  });
  assert.equal(bestSessionTitle(s), "Marine Electronics");
});

test("bestSessionTitle cleans legacy prompt-snippet titles when no curriculum", () => {
  const s = mkSession({ title: "I want to learn how sailboat rigging works" });
  assert.equal(bestSessionTitle(s), "How sailboat rigging works");
});

// ─── curriculumProgress ────────────────────────────────────────────────────

const step = (id: string, status: Curriculum["steps"][number]["status"], parent?: string) =>
  parent ? { id, title: id, status, parent } : { id, title: id, status };

test("curriculumProgress: null without a curriculum", () => {
  assert.equal(curriculumProgress(mkSession()), null);
  assert.equal(latestCurriculum(mkSession()), null);
});

test("curriculumProgress: done/total over main-path steps", () => {
  const s = mkSession({
    curricula: {
      c1: mkCurriculum({
        steps: [step("s1", "done"), step("s2", "done"), step("s3", "active"), step("s4", "todo")],
      }),
    },
  });
  assert.deepEqual(curriculumProgress(s), { done: 2, total: 4, pct: 50 });
});

test("curriculumProgress: remediation side-paths excluded from counts", () => {
  const s = mkSession({
    curricula: {
      c1: mkCurriculum({
        steps: [
          step("s1", "done"),
          step("s2", "active"),
          step("s2a", "remediation", "s2"), // side-path: not counted
          step("s2b", "done", "s2"), // side-path: not counted
        ],
      }),
    },
  });
  assert.deepEqual(curriculumProgress(s), { done: 1, total: 2, pct: 50 });
});

test("curriculumProgress: side-path-only curriculum falls back to all steps", () => {
  const s = mkSession({
    curricula: {
      c1: mkCurriculum({ steps: [step("s1", "done", "x"), step("s2", "todo", "x")] }),
    },
  });
  assert.deepEqual(curriculumProgress(s), { done: 1, total: 2, pct: 50 });
});

test("curriculumProgress: picks the latest curriculum; 0% and 100% edges", () => {
  const s = mkSession({
    curricula: {
      old: mkCurriculum({ id: "old", title: "Old", updatedAt: 1, steps: [step("a", "done")] }),
      cur: mkCurriculum({ id: "cur", title: "Cur", updatedAt: 2, steps: [step("b", "todo")] }),
    },
  });
  assert.deepEqual(curriculumProgress(s), { done: 0, total: 1, pct: 0 });
  s.curricula.cur.steps = [step("b", "done")];
  assert.deepEqual(curriculumProgress(s), { done: 1, total: 1, pct: 100 });
});

test("curriculumProgress: empty steps → 0%", () => {
  const s = mkSession({ curricula: { c1: mkCurriculum({ steps: [] }) } });
  assert.deepEqual(curriculumProgress(s), { done: 0, total: 0, pct: 0 });
});