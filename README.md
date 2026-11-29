# Teach Me Everything

An AI learning harness in the spirit of Claude Code / Codex / Hermes — but laser-focused on
one job: **teaching anyone anything**, through guided, multimodal, progressive lessons.

It is a chat-style, session-enabled app whose agent is guardrailed and tooled *only* for
teaching: calibration Q&A → machine-readable curriculum → interactive HTML/JS widgets →
knowledge checks → confusion-triggered side-curricula → grounded facts via web search.

## The five bedrock rules (enforced in every interaction)

1. **Never hand over the answer.** The learner produces it; the tutor runs a hint ladder.
2. **Multi-modal is the order of the day.** Every new concept gets an interactive visual
   (sandboxed HTML/JS the model writes) — intuition *and* rote.
3. **Facts are grounded.** web_search + fetch_page cross-check before teaching verifiable
   claims; never invent information.
4. **A 12-year-old and a PhD get the same story.** Calibrate → roadmap → multimodal
   materials → assessment → remediation offramps → a rewarding pace.
5. **Never produce usable artifacts.** No essays, no re-written text, no solved problems,
   no submission-ready diagrams. Review mode critiques but never rewrites. Any teaching
   visual is watermarked: *"Teach Me Everything · concept illustration · not learner work."*

## Quick start

```bash
npm install
npm run dev          # http://localhost:5199   (browser dev)
npm run desktop:dev  # Tauri window against the same dev server
bash scripts/create-dev-identity.sh   # once per machine: stable dev codesign identity
npm run desktop:build  # signed .app + .dmg in src-tauri/target/release/bundle/
npm run secrets:selftest  # keychain ACL sanity check (--secrets-selftest)
```

Open the app, click **⚙ Model settings**, pick a preset (or wire any endpoint):

| Preset     | Wire                  | Base URL                        | Notes |
|------------|-----------------------|---------------------------------|-------|
| Anthropic  | Anthropic Messages    | `https://api.anthropic.com`     | direct calls via `anthropic-dangerous-direct-browser-access` |
| OpenAI     | Chat Completions      | `https://api.openai.com/v1`     | |
| Ollama     | Chat Completions      | `http://localhost:11434/v1`     | local demo; ships `{"think": false}` extraBody for qwen3 |
| Custom     | Chat Completions      | any OpenAI-compatible `/v1`     | vLLM, LiteLLM, llama.cpp server, proxies… |

Keys go through a `SecretStore` driver interface (`src/core/secrets.ts`). The desktop app
stores them in an **encrypted vault** (XChaCha20-Poly1305, file mode 0600, in app data) —
deliberately not the macOS Keychain, whose ACL checks can prompt or hang (observed as a
frozen settings modal; see `docs/ARCHITECTURE.md` §Secrets). The browser build uses
localStorage **for development only**.

The `web_search` / `fetch_page` tools have two backends, selected automatically:
- **Tauri desktop:** native Rust commands (`web_search`, `fetch_page`) — driver chain
  DuckDuckGo Lite → Wikipedia; no CORS, no sidecar, no API key.
- **Browser dev:** `/api/search` + `/api/fetch` middleware in `vite.config.ts`
  (chain: SearXNG via `SEARXNG_BASE` env → DuckDuckGo Lite → Wikipedia; no key required).

## What's in the box

```
src/core/            framework-free agent harness (portable to iOS/Android/desktop)
  providers.ts       Anthropic + OpenAI-compatible streaming adapters (SSE, tool calls)
  tools.ts           web_search/fetch_page, tool loop, wire-history compression
  prompt.ts          THE bedrock-rule system prompt + protocols + block contracts
  blocks.ts          streaming parser: ```widget / ```curriculum (+ loose fallback)
  secrets.ts         SecretStore driver interface (Keychain/Keystore today: driver swap)
  storage.ts         SessionStore driver interface (localStorage → SQLite)
src/app/             React UI: chat, sessions, confusion button, curriculum panel,
                     sandboxed watermarked widget renderer, settings
src/app/tauri.ts     desktop driver swap: encrypted-vault secrets + native tool bridge
src-tauri/           Tauri v2 shell: Rust web_search/fetch_page + XChaCha20-Poly1305 vault
```

## Verified end-to-end (2026-11-29, local qwen3:4b)

- Onboarding calibration before any teaching (≤3 plain-language questions) ✓
- Interactive double-slit widget rendered in CSP-sandboxed, opaque-origin iframe with
  visible watermark + diagonal watermark layer ✓
- Confusion button → `[CONFUSED]` protocol → one diagnostic question → remediation built
  from the learner's own mental model ✓
- Curriculum JSON (fenced **and** un-fenced) absorbed into a live roadmap panel w/ statuses,
  side-paths attached to parents ✓
- Real `web_search` round-trip in-loop → grounded answer naming the theorem, hinting the
  next step, never computing the answer (rule 1 held under "just tell me the number") ✓

## Known limitations (v0.1)

- Watermarking is deterrence, not enforcement (screenshots exist); see docs/GUARDRAILS.md.
- Prompt-level guardrails are model-dependent; small models drift (the loose-curriculum
  parser absorbs *their* mess, but the hint ladder works best on strong models).
- Browser build stores keys in localStorage until native shells land.
- DDG-Lite scraping can be rate-limited; set `SEARXNG_BASE` for reliability.

See `docs/ARCHITECTURE.md` for the cross-platform plan (Expo + Tauri shells around the
same core) and `docs/GUARDRAILS.md` for the enforcement/threat-model table.
