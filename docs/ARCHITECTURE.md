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
| Browser dev | `LocalSecretStore` (today) | localStorage ⚠ dev only |
| iOS / macOS (Expo) | `expo-secure-store` | **iOS Keychain / macOS Keychain** |
| Android (Expo) | `expo-secure-store` | Keystore (EncryptedSharedPreferences) |
| Desktop (Tauri) | `tauri-plugin-stronghold` or `keyring` crate | OS keychain |

Same for sessions: `SessionStore` → expo-sqlite / Tauri SQL plugin.

## Sidecar APIs (`/api/search`, `/api/fetch`)

Needed because browsers can't scrape cross-origin. Today: Vite middleware (driver chain
SearXNG → DuckDuckGo Lite → Wikipedia; no key required). Native: the same two shapes are
served by a Rust command (Tauri) or a bundled sidecar (Expo) — `Settings.apiBase` already
points at them; nothing in core changes.

## Cross-platform plan (in order)

1. **Tauri desktop** — wraps `src/app` unchanged; adds keychain driver, sidecar as Rust
   commands, single-instance + file:// widget caching. Small lift; reuses everything.
2. **Expo mobile (iOS first)** — RN shell hosting the same webview UI, or RN-native chat
   with `react-native-webview` for WidgetFrame (sandboxing maps to `setSupportJavaScript`
   + intercepted navigation + injected CSP/watermark). Keychain + push ("daily review")
   via expo.
3. **Accounts/sync later** — sessions are plain JSON; CRDT (Yjs) or append-log sync.

## Guardrails overview

See `docs/GUARDRAILS.md` for the rule-by-rule enforcement matrix and threat model.
Headline: rules 1/2/4 are **prompt-protocol + UX** (confusion button, hint-ladder), rule 3
is **tool + policy** (search before facts), rule 5 is **structural** (watermark + CSP +
review-mode prompt), and prompt injection via fetched pages is handled with an
untrusted-data charter in the system prompt.
