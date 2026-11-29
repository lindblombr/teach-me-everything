import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./app/App";
import { isTauri, tauriSecretStore } from "./app/tauri";
import { setSecretStore } from "./core/secrets";
import "./app/styles.css";

async function boot() {
  if (isTauri) {
    // WebKit kills plaintext http:// fetches from the tauri:// origin
    // ("Load failed", no diagnostics). Route ALL fetch traffic through the
    // Rust HTTP client instead: no mixed-content block, no CORS, no ATS.
    const http = await import("@tauri-apps/plugin-http");
    globalThis.fetch = http.fetch as typeof fetch;
    setSecretStore(tauriSecretStore());
  }
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>
  );
}

void boot();
