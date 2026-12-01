// Session persistence abstraction. Same driver-swap strategy as secrets.ts:
// localStorage now; SQLite (expo-sqlite / Tauri sql plugin) in native builds.

import type { Curriculum, Session } from "./types";

export interface SessionStore {
  list(): Promise<Session[]>; // sorted updatedAt desc, msgs stripped for speed
  load(id: string): Promise<Session | null>;
  save(s: Session): Promise<void>;
  remove(id: string): Promise<void>;
}

const KEY = "tme.sessions.v1";

type Blob = Record<string, Session>;

function read(): Blob {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "{}") as Blob;
  } catch {
    return {};
  }
}
function write(b: Blob) {
  localStorage.setItem(KEY, JSON.stringify(b));
}

export const sessions: SessionStore = {
  async list() {
    return Object.values(read())
      .map((s) => ({ ...s, msgs: [] }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  },
  async load(id) {
    const s = read()[id] ?? null;
    // Self-heal sessions saved before stacked-duplicate collapsing existed:
    // replay the stored roadmaps through the merge (oldest→newest).
    if (s && s.curricula && Object.keys(s.curricula).length > 1) {
      const arr = Object.values(s.curricula).sort((a, b) => a.updatedAt - b.updatedAt);
      s.curricula = mergeCurricula({}, arr);
    }
    return s;
  },
  async save(s) {
    const b = read();
    b[s.id] = s;
    write(b);
  },
  async remove(id) {
    const b = read();
    delete b[id];
    write(b);
  },
};

export function newSession(title: string): Session {
  const now = Date.now();
  return { id: "s_" + now.toString(36), title, createdAt: now, updatedAt: now, msgs: [], curricula: {} };
}

const normTitle = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

function stepOverlap(a: Curriculum, b: Curriculum): number {
  const A = new Set(a.steps.map((s) => normTitle(s.title)).filter(Boolean));
  const B = b.steps.map((s) => normTitle(s.title)).filter(Boolean);
  if (!A.size || !B.length) return 0;
  const hit = B.filter((t) => A.has(t)).length;
  return hit / Math.min(A.size, B.length);
}

export function mergeCurricula(
  curricula: Record<string, Curriculum>,
  incoming: Curriculum[]
): Record<string, Curriculum> {
  const out = { ...curricula };
  for (const c of incoming) {
    // One evolving roadmap per topic: models keep re-emitting the same
    // roadmap under fresh ids (the prompt asks them not to; they do it
    // anyway), which stacked near-identical cards in the panel. Absorb any
    // existing curriculum with the same normalized title or ≥50% step
    // overlap — the newcomer is the fresher full snapshot.
    const nt = normTitle(c.title);
    for (const [id, old] of Object.entries(out)) {
      if (id === c.id) continue;
      if (normTitle(old.title) === nt || stepOverlap(old, c) >= 0.5) delete out[id];
    }
    out[c.id] = c;
  }
  return out;
}
