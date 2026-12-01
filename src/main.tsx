import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./app/App";
import { isTauri, tauriSecretStore, tauriTraceSink } from "./app/tauri";
import { setTraceSink, traceUI } from "./core/trace";
import { applyStoredScale, bumpFont, installFontShortcuts } from "./app/fontScale";
import { setSecretStore } from "./core/secrets";
import "katex/dist/katex.min.css";
import "./app/styles.css";

// ── diagnostics (dev-server pipe; silent no-op in release bundles) ─────────
// POSTs to the Vite middleware /__devlog → .devlog.jsonl on disk. In release
// (tauri:// origin) the relative URL resolves nowhere and we swallow it.
function devlog(tag: string, msg: string, stack?: string) {
  const body = JSON.stringify({ t: Date.now(), tag, msg, stack: stack ?? null });
  // XHR, not fetch: bypasses the plugin-http swap entirely (same-origin only,
  // which is exactly the dev-server case). Silent no-op on tauri:// origins.
  try {
    if (location.origin.startsWith("http")) {
      const x = new XMLHttpRequest();
      x.open("POST", location.origin + "/__devlog");
      x.send(body);
    }
  } catch {
    /* ignore */
  }
  console.error(`[${tag}] ${msg}`);
}

/**
 * Wraps the final global fetch. When ?tme-trace=1 every call is logged with
 * its caller stack. A runaway microtask loop hammering fetch (the
 * settings-modal freeze signature) gets a stack at 40 calls/3s and is
 * hard-refused past 120/3s so the UI survives the storm instead of freezing.
 */
function installFetchSpy() {
  const real = globalThis.fetch.bind(globalThis);
  const times: number[] = [];
  const trace = location.search.includes("tme-trace");
  const urlOf = (i: RequestInfo | URL) =>
    typeof i === "string" ? i : i instanceof URL ? i.href : (i as Request)?.url ?? String(i);
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const now = Date.now();
    const url = urlOf(input);
    if (!url.endsWith("/__devlog")) {
      times.push(now);
      while (times.length && now - times[0] > 3000) times.shift();
      if (trace) devlog("fetch", `${times.length}/3s ${url}`, new Error("trace").stack);
      if (times.length === 40)
        devlog("fetch-spy", `${times.length} fetches in 3s; latest ${url}`, new Error("spy").stack);
      if (times.length > 120)
        return Promise.reject(new Error(`[fetch-spy] fetch storm (120/3s) — refused ${url}`));
    }
    return real(input as RequestInfo, init);
  };
}

/**
 * Dev-only reproduction: ?tme-repro=1 probes the saved endpoint,
 * ?tme-repro=<url> probes that URL instead. Fires without any GUI clicking.
 */
function reproHook() {
  if (!isTauri || !location.search.includes("tme-repro")) return;
  setTimeout(async () => {
    try {
      const q = new URLSearchParams(location.search).get("tme-repro") ?? "1";
      const [{ listModels }, { loadSettings, getApiKey }] = await Promise.all([
        import("./core/models"),
        import("./app/settings"),
      ]);
      const s = loadSettings();
      const baseUrl = /^https?:/i.test(q) ? q : s.baseUrl;
      devlog("repro", `probing ${baseUrl} (kind=${s.kind}, saved=${s.baseUrl})`);
      const ids = await listModels({ kind: s.kind, baseUrl, apiKey: await getApiKey(s) });
      devlog("repro", `ok ${ids.length} models: ${ids.slice(0, 3).join(",")}`);
    } catch (e) {
      devlog("repro", `threw: ${String(e)}`);
    }
  }, 400);
}

async function boot() {
  if (isTauri) {
    // WebKit kills plaintext http:// fetches from the tauri:// origin
    // ("Load failed", no diagnostics). Route http(s) fetch traffic through
    // the Rust HTTP client: no mixed-content block, no CORS, no ATS.
    //
    // CRITICAL: Tauri's own IPC transport on WKWebView IS a window.fetch to
    // ipc://… . Handing that to plugin-http recurses (plugin error → IPC →
    // same global fetch → plugin error → …) and pegs a core at 100% — the
    // settings-modal freeze. Native fetch stays in front for everything that
    // isn't an http(s) URL.
    const nativeFetch = globalThis.fetch.bind(globalThis);
    const http = await import("@tauri-apps/plugin-http");
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : (input as Request).url ?? "";
      return /^https?:/i.test(url)
        ? (http.fetch as typeof fetch)(input, init)
        : nativeFetch(input as RequestInfo, init);
    }) as typeof fetch;
    setSecretStore(tauriSecretStore());
  }
  installFetchSpy();
  applyStoredScale();
  installFontShortcuts();
  if (isTauri) {
    setTraceSink(tauriTraceSink());
  }
  traceUI({ ev: "boot", origin: location.origin, isTauri });
  // Renderer crashes are exactly the events you want on the tape.
  window.addEventListener("error", (e) =>
    traceUI({ ev: "renderer_error", msg: e.message, src: e.filename, line: e.lineno })
  );
  window.addEventListener("unhandledrejection", (e) =>
    traceUI({ ev: "renderer_error", msg: String((e as PromiseRejectionEvent).reason)?.slice(0, 500) })
  );
  if (isTauri) {
    // Native View-menu items (and their accelerators) land as events; the JS
    // key handler stays for the plain-browser path.
    import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen<string>("font_cmd", (e) => bumpFont(e.payload as "up" | "down" | "reset"))
      )
      .catch(() => {
        /* menu events are a convenience; shortcuts work regardless */
      });
  }
  devlog("boot", `origin=${location.origin} search=${location.search} isTauri=${isTauri}`);
  reproHook();
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>
  );
}

void boot();
