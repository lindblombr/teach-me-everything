// Headless simulation of WidgetFrame's height-autofit decision loop.
// Mirrors the handler in src/app/WidgetFrame.tsx (keep in sync — the handler
// is the source of truth; this exists to prove the math on real tape).
//
// Run: node scripts/sizing-sim.mjs   (exits non-zero when any scenario fails)

function makeLoop(fit, paneVisible = 838) {
  let F = 440, hApplied = 0, hFirst = -1, lastRep = 0, lastFrameAtRep = 0, slopeRun = 0, hClimb = 0, locked = false;
  const log = [];
  function receive(hRaw) {
    const h = hRaw;
    if (h < 80 || h > 4000 || locked) return;
    const dF = F - lastFrameAtRep;
    const dR = h - lastRep;
    const slopeLikely = lastRep > 0 && dF >= 8 && dR >= 8 && dR >= dF * 0.75;
    slopeRun = slopeLikely ? slopeRun + 1 : 0;
    if (slopeRun >= 2) {
      locked = true;
      // settle at FIRST COMPACT report (pane-visible-height settling
      // over-sized vh-tail widgets to 890+px — user: "height too large")
      F = Math.max(80, hFirst > 0 ? hFirst : h) + 2;
      log.push({ ev: "lock", why: "slope1", F });
      return;
    }
    const refit = h <= F + 4;
    hClimb = refit ? hClimb + 1 : 0;
    if (hClimb >= 6) {
      locked = true;
      F = Math.max(80, hFirst > 0 ? hFirst : h) + 2;
      log.push({ ev: "lock", why: "refit", F });
      return;
    }
    if (hFirst < 0) hFirst = h;
    lastRep = h; lastFrameAtRep = F; hApplied = h;
    F = h + 2;
    log.push({ ev: "follow", h, F });
  }
  return { receive, log, frame: () => F, locked: () => locked };
}

// Child-side model: report only when |h-lastPosted| >= 4 (dead band), driven
// by scrollHeight(frame) which re-measures on every frame change.
function drive(name, contentHOfFrame, opts = {}) {
  const fit = opts.fit || "pane";
  const loop = makeLoop(fit, opts.paneVisible);
  let lastPosted = -999;
  for (let i = 0; i < 200; i++) {
    const h = contentHOfFrame(loop.frame());
    if (Math.abs(h - lastPosted) < 4) break; // child dead band → conversation ends
    lastPosted = h;
    loop.receive(h);
    if (loop.locked()) break;
    if (Math.abs(loop.frame() - (loop._prevF ?? -1)) < 1 && i > 4) break; // converged
    loop._prevF = loop.frame();
  }
  const finalF = loop.frame();
  const natural = contentHOfFrame(440); // proxy: honest content's height is frame-independent
  console.log(`${name.padEnd(26)} finalF=${String(finalF).padStart(5)} locked=${loop.locked()} events=${loop.log.length} last=${JSON.stringify(loop.log[loop.log.length - 1] || null)}`);
  return { name, finalF, locked: loop.locked(), events: loop.log.length };
}

let fail = 0;
const check = (cond, msg) => { if (!cond) { console.error("FAIL:", msg); fail++; } };

// 1) Recorded-mode chaser: scrollHeight = frame + 93 (vh tail + margin —
//    exactly the tape's 475→570→665 shape). Must LOCK at the first compact
//    height (477), NOT at pane height (that over-sized tall-window users).
{
  const r = drive("frame+93 chaser", (F) => F + 93);
  // first report (533) already carries the constant offset → first-compact = 535.
  check(r.locked && r.finalF === 535, `chaser must lock at first-compact 535, got F=${r.finalF} locked=${r.locked}`);
  check(r.events <= 4, `chaser must lock fast (≤4 events), got ${r.events}`);
}

// 2) Honest widget: frame-independent 642px content. Must FOLLOW to natural height, never lock.
{
  const r = drive("honest 642px content", () => 642);
  check(!r.locked && r.finalF === 644, `honest must settle at 644, got F=${r.finalF} locked=${r.locked}`);
}

// 3) Margin filler: body{min-height:100vh} + default margins → scrollHeight =
//    frame + 16 forever (+16px per round, unbounded — the tape's slow burn).
{
  const r = drive("100vh+margin fill", (F) => F + 16);
  check(r.locked && r.finalF <= 900, `margin fill must lock quickly, got F=${r.finalF} locked=${r.locked} ev=${r.events}`);
}

// 3b) Exact fill (margin:0 + 100vh): scrollHeight ≡ frame. Child's 4px dead
//    band absorbs the +2 pad — one tiny bump, no runaway, no false lock.
{
  const r = drive("exact 100vh fill", (F) => F);
  check(r.finalF === 442, `exact fill must be band-harmless at 442, got F=${r.finalF}`);
}

// 4) Converging svg/font settle: small downward/upward ticks, frame-independent.
{
  const seq = [476, 471, 469, 469]; // reflows after fonts land
  const loop = makeLoop("chat");
  for (const h of seq) loop.receive(h);
  console.log(`${"font-settle chat".padEnd(26)} finalF=${String(loop.frame()).padStart(5)} locked=${loop.locked()}`);
  check(!loop.locked() && loop.frame() === 471, `font settle must land at 469+2=471, got ${loop.frame()}`);
}

// 5) Chat-side vh chaser: must freeze at first compact height, not pane height.
{
  const loop = makeLoop("chat");
  for (const h of [475, 570, 665]) loop.receive(h);
  console.log(`${"chat vh-chaser".padEnd(26)} finalF=${String(loop.frame()).padStart(5)} locked=${loop.locked()}`);
  check(loop.locked() && loop.frame() === 477, `chat chaser freezes at 475+2, got ${loop.frame()}`);
}

// 6) The ACTUAL recorded tape sequence from ui-2026-12-01.jsonl (pane, wide=True):
//    475 → (old code) 570 → 665 → 760 → ... 4000. New code must stop early.
{
  const loop = makeLoop("pane");
  for (const h of [475, 570, 665]) loop.receive(h);
  console.log(`${"recorded tape replay".padEnd(26)} finalF=${String(loop.frame()).padStart(5)} locked=${loop.locked()} why=${loop.log[loop.log.length-1]?.why}`);
  check(loop.locked(), "recorded tape must lock");
  check(loop.frame() <= 840, "pane settles to pane height (+2 pad), never beyond");
}

process.exit(fail ? 1 : 0);
