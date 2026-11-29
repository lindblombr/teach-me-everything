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
    return read()[id] ?? null;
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

export function mergeCurricula(
  curricula: Record<string, Curriculum>,
  incoming: Curriculum[]
): Record<string, Curriculum> {
  const out = { ...curricula };
  for (const c of incoming) out[c.id] = c;
  return out;
}
