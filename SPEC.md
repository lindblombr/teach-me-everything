# Teach Me Everything — Specification

**Version:** 1.1.0
**Date:** 2026-12-14
**Status:** Active. Implementation: Tauri v2 desktop app + browser dev build,
v0.1 harness (bedrock-rule tutor, widgets, curriculum, checks, remediation),
verified e2e on local models and real hardware (Fedora 44). Normative detail
lives in `README.md` (product surface), `docs/ARCHITECTURE.md` (layering,
wire handling, secrets, trace tape), and `docs/GUARDRAILS.md` (enforcement
matrix); this file is the spec-status and requirement-index document required
by the lab4t governance standard (lab4t-web `SPEC.md` §7.2, GOV-1).

**Spec format:** lab4t SPEC standard v1 — RFC 2119/8174 levels, stable
area-prefixed IDs, EARS-style testability.

---

## 1. Vision & scope

An AI learning harness in the spirit of Claude Code / Codex / Hermes — but
laser-focused on one job: teaching anyone anything through guided, multimodal,
progressive lessons. Chat-style, session-enabled, guardrailed and tooled ONLY
for teaching: calibration Q&A → machine-readable curriculum → interactive
HTML/JS widgets → knowledge checks → confusion-triggered side-curricula →
grounded facts via web search.

**Non-goals:** homework completion services, essay generation, any
submission-ready artifact (rule 5), accounts/cloud sync.

## 2. The five bedrock rules (normative; enforced per docs/GUARDRAILS.md)

| ID | Level | Requirement |
|---|---|---|
| BR-1 | MUST | Never hand over the answer. The learner produces it; the tutor runs a hint ladder (L1–L5) and ends turns with a question/instruction, keeping the learner as the actor. |
| BR-2 | MUST | Multi-modal is the order of the day. Every new concept gets an interactive visual — sandboxed HTML/JS the model writes (iframe sandbox allow-scripts, opaque origin, CSP default-src 'none', watermark overlay). |
| BR-3 | MUST | Facts are grounded. web_search + fetch_page cross-check before teaching verifiable claims (≥2 sources where possible; thin evidence admitted); never invent information. Search driver chain works with zero keys (SearXNG → DuckDuckGo Lite → Wikipedia). |
| BR-4 | MUST | A 12-year-old and a PhD get the same story: calibration before teaching, define-terms-at-first-use, register matching, remediation offramps as a first-class state. Voice mirroring: the learner's demonstrated speech sets the vocabulary ceiling. |
| BR-5 | MUST | Never produce usable artifacts: no essays, no re-written text, no solved problems, no submission-ready diagrams. Review mode critiques but never rewrites. Every teaching visual is watermarked "Teach Me Everything · concept illustration · not learner work." |

## 3. Product requirements

| ID | Level | Requirement |
|---|---|---|
| TME-1 | MUST | Model support: Anthropic Messages + OpenAI-compatible Chat Completions (SSE streaming, tool calls); presets for Anthropic/OpenAI/Ollama/custom endpoint; reasoning-channel handling (qwen3 `{"think": false}` extraBody). |
| TME-2 | MUST | Secrets: `SecretStore` driver interface; desktop uses an encrypted vault (XChaCha20-Poly1305, file mode 0600) — deliberately NOT the macOS Keychain, whose ACL checks can prompt or hang (observed frozen settings modal; docs/ARCHITECTURE.md §Secrets). Browser localStorage is dev-only. |
| TME-3 | MUST | Tools: web_search/fetch_page with native Rust commands on desktop (no CORS, no sidecar, no API key) and Vite middleware in browser dev; tool chips in the transcript show what was consulted; results carry through history for replay. |
| TME-4 | MUST | Widgets: generation sizing contract (autofit content height, no false scroll locks), dedicated Interactive Visuals pane with gallery + resizers, acceptance harness (mount, poke every control, measure response, auto-repair), widget:// scheme transport in packaged WKWebView. |
| TME-5 | MUST | Curriculum: machine-readable curriculum blocks; checks; confusion protocol triggering side-curricula; terminology pane with hover-to-define (hold ≥3s, context-scoped, level-matched, session-stamped). |
| TME-6 | MUST | Sessions: session-enabled chat with history compression; JSONL trace tape (model I/O + widget lifecycle, redacted, batched, 100 MiB day rotation). Session list rows carry a description title (latest curriculum title, else filler-cleaned first prompt) and a done/total progress bar + pct for the current curriculum's main-path steps; remediation side-paths excluded from the counts. |
| TME-7 | SHOULD | Platforms: macOS desktop (signed .app/.dmg from source) + browser dev build; Linux install path verified on real hardware (installer script, deb/rpm). |

## 4. Hard constraints (fleet-level)

| ID | Level | Requirement |
|---|---|---|
| TC-1 | MUST | Build from source only; no binaries distributed (GOV-8). Prerequisites: Node.js + npm, Rust toolchain (Tauri v2), `bash scripts/create-dev-identity.sh` once per machine for stable dev codesigning; real commands + expected output on the product page quickstart. |
| TC-2 | MUST | Keys never in committed files; trace tape redacted; secrets selftest (`npm run secrets:selftest`) proves cross-build ACL behavior. |
| TC-3 | MUST | Web tools are injection-hardened (normative spec: `docs/security/web-search-hardening.md`): fetch paths enforce an SSRF guard (scheme/name/IP-range gate, per-redirect-hop revalidation, 2 MiB body cap; native pins validated addresses); every successful web-tool result enters history inside nonce-tagged untrusted blocks that survive wire compression; instruction-like fetched content is audited to the trace tape; post-web widgets with zero lesson-vocabulary overlap are flagged (never blocked). The widget sandbox CSP is never relaxed to make flagged content work. |

## 5. Milestones

| M | Scope | Exit criteria |
|---|---|---|
| T1 | Tutor harness v0.1 (bedrock rules, streaming, widgets, curriculum, web grounding) | Verified e2e on local qwen3 — **DONE 2026-11-29** |
| T2 | Tauri v2 desktop shell (vault secrets, native search, icon, bundles) | Verified .app + .dmg from source — **DONE 2026-11-29** |
| T3 | Widget/layout contract wave (autofit, pane, acceptance harness, trace tape) | Geometry-verified, no false scroll claims — **DONE 2026-11-30..12-01** |
| T4 | Product presence (site page + releases) | lab4t-web integration — **DONE 2026-12-06** |

## 6. Decision log

1. **Encrypted vault over Keychain (2026-11-29):** macOS Keychain ACL checks
   prompt or hang on rebuild-changed identities (frozen settings modal,
   observed); XChaCha20-Poly1305 vault in app data is deterministic and
   portable. The browser build's localStorage is explicitly dev-only.
2. **Model HTTP through Rust on desktop (2026-11-29):** WebKit mixed-content
   rules made direct browser fetches fail ("Load failed"); routing through
   Rust commands fixes it and enables cause-specific diagnostics.
3. **widget:// scheme transport (2026-11-30):** srcdoc and blob both dead
   inside packaged WKWebView (wry cancels URL-less navigations); a registered
   custom scheme is the only transport that survives packaging.
4. **Stable dev codesigning identity (2026-11-29):** ad-hoc rebuilds change
   the identity and break Keychain/permission grants; a dedicated dev identity
   keeps them stable across builds.
5. **Web-tool hardening is deterministic-first (2026-12-14):** prompt guardrails
   alone are model-dependent, so issue #1's gaps closed with code-enforced
   layers — SSRF guard on both fetch paths (per-hop revalidation, address
   pinning natively), nonce-tagged untrusted-content wrappers at the ingestion
   chokepoint, injection auditing to the trace tape, and a flag-only widget
   topic check. Normative spec: `docs/security/web-search-hardening.md` (TC-3).