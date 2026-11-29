// Split assistant text into chat text vs. structured blocks.
//
//   ```widget      -> self-contained HTML learning visual
//   ```curriculum  -> JSON roadmap block
//
// The splitter is a line state-machine so it is safe to run repeatedly on
// partially-streamed text: an unterminated block is returned with open=true
// and the caller renders a placeholder instead of garbage.

import type { Curriculum, CurriculumStep, CurriculumStepStatus } from "./types";

export type Block =
  | { kind: "text"; content: string }
  | { kind: "widget"; content: string; open: boolean }
  | { kind: "curriculum"; content: string; open: boolean; parsed?: Curriculum; parseError?: string };

export function splitBlocks(text: string): Block[] {
  const out: Block[] = [];
  const lines = text.split("\n");
  let buf: string[] = [];
  let mode: "text" | "widget" | "curriculum" = "text";
  let fence = "";

  const flushText = () => {
    if (buf.length) {
      const content = buf.join("\n");
      if (content.trim()) out.push({ kind: "text", content });
      buf = [];
    }
  };

  for (const line of lines) {
    if (mode === "text") {
      const m = /^ {0,3}(```|~~~)\s*(widget|curriculum)\s*$/.exec(line);
      if (m) {
        flushText();
        mode = m[2] as "widget" | "curriculum";
        fence = m[1];
        buf = [];
      } else {
        buf.push(line);
      }
    } else {
      if (new RegExp(`^ {0,3}${fence}\\s*$`).test(line)) {
        closeBlock(mode, buf.join("\n"), out, false);
        buf = [];
        mode = "text";
        fence = "";
      } else {
        buf.push(line);
      }
    }
  }
  if (mode === "text") flushText();
  else closeBlock(mode, buf.join("\n"), out, true);
  return out;
}

function closeBlock(
  mode: "widget" | "curriculum",
  content: string,
  out: Block[],
  open: boolean
) {
  if (mode === "widget") {
    out.push({ kind: "widget", content, open });
    return;
  }
  const b: Block & { kind: "curriculum" } = { kind: "curriculum", content, open };
  if (!open) {
    try {
      b.parsed = normalizeCurriculum(JSON.parse(content));
    } catch (e) {
      b.parseError = e instanceof Error ? e.message : String(e);
    }
  }
  out.push(b);
}

const STATUSES = new Set(["todo", "active", "done", "remediation"]);
const STATUS_ALIAS: Record<string, CurriculumStepStatus> = {
  in_progress: "active",
  started: "active",
  current: "active",
  completed: "done",
  complete: "done",
  finished: "done",
  remediating: "remediation",
  "side-path": "remediation",
};

export function normalizeCurriculum(raw: unknown): Curriculum {
  const c = raw as Partial<Curriculum> & { learner_summary?: string };
  if (!c || typeof c !== "object" || !Array.isArray(c.steps))
    throw new Error("curriculum block missing steps[]");
  const steps: CurriculumStep[] = c.steps
    .filter((s) => s && typeof s.id === "string" && typeof s.title === "string")
    .map((s) => {
      let st = (s.status ?? "todo") as string;
      if (!STATUSES.has(st)) st = STATUS_ALIAS[st] ?? "todo";
      return {
        id: s.id,
        title: s.title,
        why: typeof s.why === "string" ? s.why : undefined,
        status: st as CurriculumStepStatus,
        parent: typeof s.parent === "string" ? s.parent : undefined,
      };
    });
  if (typeof c.id !== "string" || !c.id) throw new Error("curriculum block missing id");
  const learner =
    typeof c.learner === "string" ? c.learner : typeof c.learner_summary === "string" ? c.learner_summary : undefined;
  return {
    id: c.id,
    title: typeof c.title === "string" ? c.title : c.id,
    learner,
    steps,
    updatedAt: Date.now(),
  };
}

/**
 * Fallback for models that emit the curriculum JSON WITHOUT the ```curriculum
 * fence (common with smaller models). Scans plain text for a balanced JSON
 * object containing "steps" + "id" and tries to parse it. Returns the parsed
 * curriculum and the text with the JSON removed.
 */
export function parseLooseCurriculum(
  text: string
): { curriculum: Curriculum; rest: string } | undefined {
  let from = 0;
  for (;;) {
    const start = text.indexOf("{", from);
    if (start < 0) return undefined;
    let depth = 0;
    let inStr = false;
    let esc = false;
    let end = -1;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end < 0) return undefined;
    const cand = text.slice(start, end + 1);
    if (/"steps"\s*:/.test(cand) && /"id"\s*:/.test(cand)) {
      try {
        const curriculum = normalizeCurriculum(JSON.parse(cand));
        const rest = (text.slice(0, start) + text.slice(end + 1)).trim();
        return { curriculum, rest };
      } catch {
        /* malformed — keep looking */
      }
    }
    from = end + 1;
  }
}

/** splitBlocks + loose-curriculum fallback; use for ALL assistant text parsing. */
export function parseAssistantBlocks(text: string): Block[] {
  const out: Block[] = [];
  for (const b of splitBlocks(text)) {
    if (b.kind !== "text") {
      out.push(b);
      continue;
    }
    const loose = parseLooseCurriculum(b.content);
    if (loose) {
      if (loose.rest.trim()) out.push({ kind: "text", content: loose.rest });
      out.push({ kind: "curriculum", content: "", open: false, parsed: loose.curriculum });
    } else {
      out.push(b);
    }
  }
  return out;
}

/** True if the text contains any complete widget block (used for layout choices). */
export function hasCompleteWidget(text: string): boolean {
  return splitBlocks(text).some((b) => b.kind === "widget" && !b.open);
}
