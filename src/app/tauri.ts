// Tauri desktop drivers. Everything here no-ops in a plain browser.
//
// Platform capabilities reach core through the SAME interfaces the web app
// uses (SecretStore, tool-endpoint invoke) — core never imports Tauri.

import type { SecretStore } from "../core/secrets";

export const isTauri =
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in (window as object);

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  const t0 = performance.now();
  try {
    return await invoke<T>(cmd, args);
  } finally {
    const ms = performance.now() - t0;
    if (ms > 2000) console.warn(`[ipc] ${cmd} took ${Math.round(ms)}ms — unexpectedly slow`);
  }
}

/** Encrypted file vault (XChaCha20-Poly1305) — no OS keychain, no prompts. */
export function tauriSecretStore(): SecretStore {
  return {
    async get(k) {
      const v = await invoke<string | null>("secret_get", { key: k });
      return v ?? null;
    },
    async set(k, v) {
      await invoke("secret_set", { key: k, value: v });
    },
    async del(k) {
      await invoke("secret_del", { key: k });
    },
  };
}

export type ToolInvoke = (name: string, args: Record<string, unknown>) => Promise<string>;

// ── trace tape sink ─────────────────────────────────────────────────────────
// Batches are flushed by core/trace; the Rust side appends JSONL and prunes
// to the size cap. Errors are swallowed: logging must never break the app.
export const tauriTraceSink = () => ({
  append: (file: "model" | "ui", lines: string[]) => {
    invoke("trace_append", { file, lines: lines.join("\n") }).catch(() => {});
  },
});

export async function tauriTraceDir(): Promise<string> {
  return invoke<string>("trace_dir");
}

export function tauriTraceReveal(): Promise<void> {
  return invoke<void>("trace_reveal");
}

/** Native search/fetch — replaces the /api HTTP sidecar; returns the same
 *  tool-result text shapes the prompt/model have learned to expect. */
export const tauriToolInvoke: ToolInvoke = async (name, args) => {
  try {
    if (name === "web_search") {
      const q = String(args.query ?? "").trim();
      if (!q) return "ERROR: web_search needs a query string";
      const rs = await invoke<{ title: string; url: string; snippet: string }[]>("web_search", {
        query: q,
      });
      if (!rs.length) return "No results found.";
      return rs.map((x, i) => `${i + 1}. ${x.title}\n   ${x.url}\n   ${x.snippet}`).join("\n\n");
    }
    if (name === "fetch_page") {
      const u = String(args.url ?? "");
      if (!/^https?:\/\//i.test(u)) return "ERROR: fetch_page needs an absolute http(s) url";
      const p = await invoke<{ title?: string; text?: string }>("fetch_page", { url: u });
      return `${p.title ?? ""}\n\n${p.text ?? ""}`.trim();
    }
    return `ERROR: unknown tool ${name}`;
  } catch (e) {
    return `ERROR: ${name} failed: ${e instanceof Error ? e.message : String(e)}`;
  }
};

/** Stash a widget document in the Rust process for the `widget:` scheme. */
export function tauriWidgetPut(id: string, html: string): Promise<number> {
  return invoke<number>("widget_put", { id, html });
}
