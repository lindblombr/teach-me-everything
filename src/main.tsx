import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./app/App";
import { isTauri, tauriSecretStore } from "./app/tauri";
import { setSecretStore } from "./core/secrets";
import "./app/styles.css";

/** Wraps the final global fetch. A runaway microtask loop hammering fetch
 *  (the settings-modal freeze signature) gets a loud stack trace into
 *  os_log at 40 calls/3s and is hard-refused past 120/3s so the UI survives. */
function installFetchSpy() {
  const real = globalThis.fetch.bind(globalThis);
  const times: number[] = [];
  let warnedAt = 0;
  const urlOf = (i: RequestInfo | URL) =>
    typeof i === "string" ? i : i instanceof URL ? i.href : (i as Request)?.url ?? String(i);
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const now = Date.now();
    times.push(now);
    while (times.length && now - times[0] > 3000) times.shift();
    if (times.length === 40 && now - warnedAt > 2000) {
      warnedAt = now;
      console.error(
        `[fetch-spy] ${times.length} fetches in 3s; latest ${urlOf(input)}\n${new Error("spy").stack}`,
      );
    }
    if (times.length > 120) {
      return Promise.reject(new Error(`[fetch-spy] fetch storm (120/3s) — refused ${urlOf(input)}`));
    }
    return real(input as RequestInfo, init);
  };
}

/** Dev-only reproduction hook: tauri dev + ?tme-repro=1 fires the settings
 *  probe against the saved endpoint without any GUI clicking. */
function reproHook() {
  if (!isTauri || !location.search.includes("tme-repro")) return;
  setTimeout(async () => {
    try {
      const [{ listModels }, { loadSettings, getApiKey }] = await Promise.all([
        import("./core/models"),
        import("./app/settings"),
      ]);
      const s = loadSettings();
      console.error(`[repro] probing ${s.baseUrl} (kind=${s.kind})`);
      const ids = await listModels({ kind: s.kind, baseUrl: s.baseUrl, apiKey: await getApiKey(s) });
      console.error(`[repro] ok, ${ids.length} models`);
    } catch (e) {
      console.error(`[repro] threw: ${String(e)}`);
    }
  }, 400);
}

async function boot() {
  if (isTauri) {
    // WebKit kills plaintext http:// fetches from the tauri:// origin
    // ("Load failed", no diagnostics). Route ALL fetch traffic through the
    // Rust HTTP client instead: no mixed-content block, no CORS, no ATS.
    const http = await import("@tauri-apps/plugin-http");
    globalThis.fetch = http.fetch as typeof fetch;
    setSecretStore(tauriSecretStore());
  }
  installFetchSpy();
  reproHook();
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>
  );
}

void boot();
