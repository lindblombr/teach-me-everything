# Architecture

## Design thesis

A tutor agent + a blank HTML/JS canvas + web search + a handful of tools + hard guardrails
≈ a near-universal learning environment. Everything below serves that thesis: the model
does the teaching; the harness makes teaching *safe, observable, and portable*.

## Layering

```
┌──────────────────────────────────────────────────────────────┐
│ Shells (thin, platform-native)                               │
│  web/PWA     Expo iOS/Android        Tauri desktop           │
│  ─ settings UI, Keychain driver, push, deep links            │
├──────────────────────────────────────────────────────────────┤
│ UI kit (React, shared)                                       │
│  chat · sessions · confusion button · curriculum panel       │
│  WidgetFrame (sandbox + CSP + watermark)                     │
├──────────────────────────────────────────────────────────────┤
│ core/  (framework-free TypeScript — the harness)             │
│  providers.ts  streamChat(): Anthropic SSE · OpenAI-compat   │
│  tools.ts      runTurn() loop · web_search · fetch_page      │
│                compressForWire() context-window budgeting    │
│  prompt.ts     bedrock rules + protocols + block contracts   │
│  blocks.ts     widget/curriculum stream parser (+loose)      │
│  secrets.ts    SecretStore driver        storage.ts Session- │
│                Store driver                                  │
├──────────────────────────────────────────────────────────────┤
│ Sidecar APIs:  GET /api/search?q=   GET /api/fetch?url=      │
└──────────────────────────────────────────────────────────────┘
```

Only `src/core/*` and the UI kit understand the product. Shells are ~a few hundred lines
each. `core/` imports no DOM except `fetch`/`localStorage`-flavored interfaces (both are
already behind driver types), so it runs unchanged in Hermes/RN/Tauri webviews.

## Model support

- **Anthropic Messages API** (`kind: "anthropic"`): SSE `event:/data:` parsing,
  `content_block_start` → tool_use ids, `input_json_delta` arg accumulation,
  `stop_reason: tool_use` drives the loop.
- **OpenAI-compatible Chat Completions** (`kind: "openai"`): `delta.tool_calls[]`
  accumulation indexed per part (ids can arrive late/null), `finish_reason: tool_calls`.
  Works against OpenAI, Ollama, vLLM, llama.cpp server, LiteLLM, custom `/v1` gateways.
- `extraBody` passes arbitrary request fields (e.g. Ollama `{"think": false}` for qwen3).
- API keys are per-endpoint (`tme.secret.key.<baseUrl>`), never per-provider — one custom
  gateway can front many vendors.

**First-class targets:** Anthropic, OpenAI (ChatGPT), custom endpoint URLs — per product
requirement. Default demo: Ollama qwen3:4b (no secrets, works offline).

## Tool loop (`runTurn`)

user msg → system prompt built from **current curriculum state** (statuses are
authoritative) → `streamChat` → text streams to UI; tool_use parts execute (web_search,
fetch_page) → tool_result turn → repeat ≤6 iterations → absorb curriculum blocks → save.

`compressForWire()` rewrites the *wire copy* each call: widget/curriculum bodies collapse
to stubs, stale tool results truncate, oldest turns drop under a char budget. Stored
history keeps everything; small-context backends survive long sessions. (Tested: this is
what makes a 4k–32k-context local model usable through a whole unit.)

## Structured blocks inside chat

The model is a storyteller first; structure rides **inside** its prose:

- ```` ```widget ```` — self-contained HTML document → `WidgetFrame`:
  `sandbox="allow-scripts"` (opaque origin: no storage, no top access, no forms/popups),
  CSP meta (`default-src 'none'` + inline only), injected watermark overlay that repaints
  every 800ms.
- ```` ```curriculum ```` — JSON roadmap: `{id,title,learner,steps:[{id,title,why,status,
  parent?}]}`. `parseLooseCurriculum()` also accepts *un-fenced* JSON (small models wrap
  it in prose or `tool_response`), plus status aliases (`in_progress→active`…). Latest
  block per id wins; `parent` renders side-curricula under the stuck step.

Why blocks in-band instead of a tool call: teaching state must survive streaming, replay,
and models that forget tool-calling; in-band blocks are losslessly reconstructible from
the transcript alone.

## Secrets strategy

`SecretStore` is three async methods. Drivers:

| Platform | Driver | Backing store |
|---|---|---|
| Browser dev | `LocalSecretStore` | localStorage ⚠ dev only |
| **Desktop (Tauri) — shipped** | `tauriSecretStore` → `secret_get/set/del` commands | **Encrypted vault file**: JSON map sealed with XChaCha20-Poly1305 + separate random key file, both mode `0600`, under app data (`…/com.teachmeeverything.desktop/secrets/`) |
| iOS / macOS (Expo) | `expo-secure-store` | **iOS Keychain / macOS Keychain** |
| Android (Expo) | `expo-secure-store` | Keystore (EncryptedSharedPreferences) |

macOS signing note: dev builds still codesign with a stable self-signed identity
(`scripts/create-dev-identity.sh`, run once per machine; `npm run desktop:build` uses it via
`APPLE_SIGNING_IDENTITY`) — kept for Gatekeeper familiarity and future Data-Protection
Keychain adoption. **Secrets no longer depend on signing at all.** The classic Keychain
route was abandoned because its ACL checks dispatch through `securityagent` and can
prompt or hang — observed as a frozen settings modal that no amount of thread-pooling
or identity stability fully cured. A plain encrypted file read cannot hang: no daemon,
no ACL, nothing to approve. Regression probe: `npm run secrets:selftest`
(`tme-desktop --secrets-selftest`, stages via `TME_SELFTEST=create|verify`).
Threat model, stated honestly: prevents plaintext secrets on disk and world-readable
files; an attacker with your user-level file access is out of scope. At 1.0, re-offer
Data-Protection Keychain (`kSecUseDataProtectionKeychain`, no agent round-trip) behind
a Developer ID identity.

Same for sessions: `SessionStore` → expo-sqlite / Tauri SQL plugin.

## Desktop HTTP pipeline traps (learned the hard way, 2026-11-29)

The settings-modal freeze was **not** the Keychain (the vault build hung identically).
Three compounding bugs, each independently instructive:

1. **Tauri's WKWebView IPC transport *is* `window.fetch('ipc://…')`.** Swapping
   `globalThis.fetch` to `@tauri-apps/plugin-http` unconditionally turns any plugin
   error into infinite recursion (plugin error → IPC call → same global fetch →
   plugin → …): one core pinned at 100%, window frozen, nothing in the console.
   The fetch swap routes **only** `http(s):` URLs to the plugin; native fetch keeps
   `ipc://`, `asset:`, `blob:`, `data:`.
2. **Scope patterns are WHATWG URLPattern, and an omitted port means DEFAULT port.**
   `"http://**"` silently refuses every explicit-port URL (`localhost:11434`,
   `bigmac.local:8001`). Working set: `http(s)://**:**/**` plus `http(s)://**`.
   Validate patterns empirically: `node -e "new URLPattern(p).test(url)"`.
3. **No blast-radius guard.** `main.tsx installFetchSpy()` logs the caller stack at
   40 fetches/3s and hard-refuses past 120/3s, so a future storm surfaces as an
   error message instead of a hung window.

Diagnosis pipeline (pixel-free, TCC-proof — WKWebView console never reaches
os_log and the web area exposes no AX elements): Vite middleware `POST /__devlog`
→ `.devlog.jsonl`; webview posts via **XHR** (bypasses the fetch swap); debug-only
Rust `eval` self-reports the loaded URL; `npm run desktop:dev` boots the real
desktop runtime against the dev server with `?tme-repro=<url>&tme-trace=1` to
auto-fire the endpoint probe. Rust edits rebuild in seconds, JS hot-reloads.
For system-side evidence, macOS writes `/Library/Logs/DiagnosticReports/
com.apple.WebKit.WebContent*.cpu_resource.diag` when the web content process
pins a CPU — the heaviest stack there named the recursion outright.

## Sidecar APIs (`/api/search`, `/api/fetch`)

Browser dev: Vite middleware (driver chain SearXNG → DuckDuckGo Lite → Wikipedia; no key
required). **Tauri desktop: replaced by native Rust commands** (`web_search`, `fetch_page`)
behind the `ToolEndpoints.invoke` bridge — core never imports Tauri; the shell injects the
implementation (`src/app/tauri.ts`). Expo: same bridge shape with a JS-side implementation.

Both fetch paths are SSRF-guarded (scheme/name/IP-range gate, per-redirect-hop revalidation,
2 MiB body cap; native pins validated addresses) and all successful web-tool results enter
history inside nonce-tagged untrusted blocks — see `docs/security/web-search-hardening.md`.

## Cross-platform plan

1. **Tauri desktop — DONE.** Wraps `src/app` unchanged; Keychain via keyring crate,
   search/fetch as Rust commands behind the `ToolEndpoints.invoke` bridge.
   `npm run desktop:dev` / `npm run desktop:build`.
2. **Expo mobile (iOS first)** — RN shell hosting the same webview UI, or RN-native chat
   with `react-native-webview` for WidgetFrame (sandboxing maps to `setSupportJavaScript`
   + intercepted navigation + injected CSP/watermark). Keychain + push ("daily review")
   via expo. (`src-tauri/icons/ios/` already carries the generated app icon set.)
3. **Accounts/sync later** — sessions are plain JSON; CRDT (Yjs) or append-log sync.

## Guardrails overview

See `docs/GUARDRAILS.md` for the rule-by-rule enforcement matrix and threat model.
Headline: rules 1/2/4 are **prompt-protocol + UX** (confusion button, hint-ladder), rule 3
is **tool + policy** (search before facts), rule 5 is **structural** (watermark + CSP +
review-mode prompt), and prompt injection via fetched pages is handled with an
untrusted-data charter in the system prompt.

## Trace tape (JSONL forensics)

Every model call and every widget-harness/UI event is written as one JSON line
to `{lane}-{YYYY-MM-DD}.jsonl` (UTC) under app data `traces/`:

- `model-*.jsonl` — request (full system+messages, tool names) and response
  (full streamed text, tool calls, ms, stop reason) per `streamChat` call,
  tagged with `session` / `turn` / `kind` (lesson | confusion | doctor).
- `ui-*.jsonl` — boot, renderer errors, and the widget harness lifecycle:
  `mount → smoke → issues → fix_result → pass|fail` incl. lint findings,
  smoke reports, watchdogs, and the failing `traceId`
  (`<message ts>#<block #>`).

Keys never enter the payload: `cfg.apiKey` is not serialized, and the
recursive redactor replaces key-like fields, `Bearer …`/`sk-…` values.
Writes are batched (12 lines / 700 ms) through `trace_append` — per-token IPC
is the freeze pattern — and pruning deletes whole day files, oldest first,
past 100 MiB (`$TME_TRACE_CAP_MB`), never the file being appended to.
The folder path + a reveal button are in Settings. The web build keeps a
smaller in-localStorage ring so dev works without Tauri.
