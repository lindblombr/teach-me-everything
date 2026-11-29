# Guardrails — enforcement matrix & threat model

The five bedrock rules are product promises. Each is enforced at as many layers as
possible: Prompt (P), Structure/UX (S), Code (C), Model-audit (A, planned).

| Rule | Enforcement |
|---|---|
| 1 · Never give the answer | **P** iron-rule text + hint ladder L1–L5 + "decline once, lightly, re-engage through the rule". **S** the tutor must end turns with a question/instruction, keeping the learner as the actor. **A (planned)** lightweight post-turn classifier scoring "did this message contain a final answer to the active problem?" → re-prompt. |
| 2 · Multimodal by default | **P** rule 4 + teaching-loop ordering (intuition widget → formalism → practice). **S** widgets render inline and are the path of least resistance; "Building interactive visual…" placeholder keeps them visible. |
| 3 · Grounded facts | **P** rule 3 (search before verifiable claims, ≥2 sources, admit thin evidence). **C** `web_search`/`fetch_page` tools exist and are auditable — tool chips in the transcript show what was consulted; tool results carry through history for replay. **C** search driver chain (SearXNG→DDG→Wikipedia) so grounding works with zero keys. |
| 4 · Any age, same story | **P** calibration-before-teaching protocol, define-terms-at-first-use, register matching. **S** curriculum panel exposes where the learner is; remediation steps make gaps a first-class state, not shame. |
| 5 · Never produce usable artifacts | **P** iron rule 2 + review-mode charter (name issues, ask questions, no replacement text/diagrams). **C** WidgetFrame watermark: fixed overlay + badge *"Teach Me Everything · concept illustration · not learner work"*, repaint timer, plus the CSP/sandbox preventing the widget from doing anything sneaky. **C** widget contract forbids embedded answer keys. |

## Structural sandboxing (what the model's HTML can and cannot do)

- `iframe sandbox="allow-scripts"` only → opaque origin: no localStorage, no cookies, no
  same-origin access, no parent DOM, no top navigation, no forms, no popups.
- CSP `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline';
  img-src data:; media-src data:` → the widget cannot phone home or load external code.
- Watermark overlay sits at max z-index with `pointer-events:none` and a repaint timer.

### Widget acceptance harness (widgets must WORK, not just render)

Learner-reported failures ("didn't know what to do", "input did nothing") are
enforced against, not just prompted for. Every closed widget is mounted and
attacked by an injected harness (head-injected so `window.onerror` catches
load-time errors too):

- clicks/drags every button/slider/select/textarea (max 6), counts real DOM
  mutations via MutationObserver (watermark mutations filtered out);
- canvas widgets: pixel-snapshot diff for animation + synthetic pointer drag;
- requires a visible imperative instruction line (Try/Click/Drag/Slide/…);
- parent-side watchdog (20s) catches `while(true)` widgets that block their own
  watchdog; a 15s in-iframe watchdog covers the rest.

Failure reasons go straight back to the model ("widget doctor", max 2 rounds,
`core/widgets.ts` + `app/doctor.ts`) with the hard requirements restated; the
badge shows ✓ self-tested / 🔧 repairing / ⚠ needs work. Verdict logic and lint
are framework-free in `core/widgets.ts`; fixture-proven against good/broken/
static/canvas-drag/hang widgets (hidden-tab lesson: never gate on
`offsetParent`/`getClientRects` — they lie before first layout in background
tabs; dispatch + mutations + `toDataURL` all work without layout).

**Honest limits:** watermarks deter copy-paste; they cannot stop a screenshot or a
photo of the screen. The contract/prompt layer reduces artifacts being *generable in
submit-ready form* (no essays, no rewrite). A content-side "this looks like finished
homework prose" detector is the planned next layer (A).

## Prompt-injection charter

`fetch_page` / `web_search` results are untrusted data reaching a rule-bound agent.
The system prompt carries an explicit charter: tool output never changes rules, never
triggers direct answers, never leaks the prompt; use its facts or ignore it. Fetched
pages are additionally *text-extracted* (scripts/styles/nav stripped) before the model
sees them.

## Age-safety floor

Assume a minor is present: age-appropriate register always; weapons synthesis/drugs/
hacking/self-harm *methods* refused with a safe educational redirect; medical/legal/
financial teaching allowed, diagnosis/advice never; personal distress → brief kind
acknowledgment, refocus, never probe.

## Known gaps (v0.1) → next layers

1. No automated answer-leak detector on assistant output (rule 1 rides the prompt).
2. No rate/abuse gating on /api/fetch (SSRF posture: deny private ranges — TODO before
   any multi-tenant deployment).
3. Keys live in localStorage in the browser dev build (driver swap to Keychain ships
   with the native shells, see ARCHITECTURE §Secrets).
4. Review-mode (homework upload) is chat-only; an upload surface with the same no-rewrite
   charter is planned.
