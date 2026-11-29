import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./app/App";
import { isTauri, tauriSecretStore } from "./app/tauri";
import { setSecretStore } from "./core/secrets";
import "./app/styles.css";

if (isTauri) setSecretStore(tauriSecretStore());

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
