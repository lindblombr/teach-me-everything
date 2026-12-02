import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { Block } from "../core/blocks";
import { evaluateSmoke, lintWidgetHtml, type SmokeReport } from "../core/widgets";
import { traceUI } from "../core/trace";
import type { GlossHostApi } from "./gloss";
import { fixWidget } from "./doctor";
import { isTauri, tauriWidgetPut } from "./tauri";
import { FONT_SCALE_EVENT, loadScale } from "./fontScale";

/** Stable, collision-unlikely id for the stashed widget doc (FNV-1a 64-bit,
 *  over the wrapped source; inputs are a few KB so cost is negligible). */
export function widgetDocId(s: string): string {
  let h1 = 0xcbf29ce484222325n;
  const PRIME = 0x100000001b3n;
  for (let i = 0; i < s.length; i++) {
    h1 ^= BigInt(s.charCodeAt(i));
    h1 = (h1 * PRIME) & 0xffffffffffffffffn;
  }
  return `w${s.length.toString(36)}-${h1.toString(36)}`;
}

/**
 * Sandboxed renderer for agent-generated HTML learning widgets.
 *
 * Guardrail layers (see docs/GUARDRAILS.md):
 *  - iframe sandbox="allow-scripts" only → opaque origin: no localStorage,
 *    no top-frame access, no forms, no popups, no same-origin data.
 *  - CSP meta inside the doc: no external loads, no framing, no fetching.
 *  - Watermark overlay: REMOVED (Dec 2026). Under the app's CSS zoom,
 *    position:fixed inside the iframe anchored to the zoom-inflated viewport
 *    and fabricated phantom scroll overflow — it made widgets measure super
 *    tall and bred horizontal scrollbars. Injected content scrubs stray
 *    #tme-wm* nodes a model may still emit from habit.
 *  - ACCEPTANCE HARNESS (injected below): the widget is mounted, every
 *    control is clicked/dragged, and we measure JS errors, real DOM/pixel
 *    response, and whether an instruction is visible. Failures auto-trigger
 *    the "widget doctor" (a repair call to the model), max 2 rounds.
 */

const MAX_FIX_ROUNDS = 2;

/** Fixed design viewport every widget is authored and measured against.
 *  The card owns ALL geometry: the iframe's layout box is ALWAYS exactly
 *  this wide, and the only thing the pane's width can do is visually SCALE
 *  the whole visual (transform). The child never learns the pane width,
 *  never reports a width, and cannot negotiate — width feedback loops are
 *  structurally impossible now (they cost three rebuilds to kill ad hoc).
 *  Height remains child-reported autofit (content height is the child's
 *  business); at a constant viewport width it cannot reflow, so the height
 *  locks never need invalidation. */
export const WIDGET_DESIGN_W = 460;

/**
 * Harness injected into every widget. Reports via postMessage to the parent
 * (opaque-origin sandbox still allows that). Counts only NON-watermark
 * mutations so our own overlay can't fake a "responsive" result.
 */
const SMOKE_SCRIPT = `
(function(){
  try{parent.postMessage({__tmeProbe:1,at:Date.now()},"*");}catch(e){} /* channel probe: no timers, no DOM — if THIS doesn't reach the parent, the message channel itself is the failure */
  /* autofit: report natural content height so the embedder sizes the iframe to
     the widget instead of forcing inner scrolling (4px dead-band + child-side
     memory stops vh-layout resize oscillation) */
  var lastH=-1;
  function reportH(){try{
    /* TRUE content height — never max(scrollHeight, offsetHeight): those are
       always >= the viewport, so an honest widget shorter than its frame
       would report the FRAME height, pace it 1:1, and trip the slope lock as
       a false viewport-chaser (settled at the stale default 440 with real
       content scrolling underneath — the 'unnecessarily short' bug).
       body.offsetHeight + margins is frame-independent by construction; the
       children scan catches abs-positioned tails that overflow the body box.
       Width is host-owned at the design viewport: nothing to report. */
    var b=document.body;if(!b)return;
    var cs=getComputedStyle(b);
    var mg=(parseFloat(cs.marginTop)||0)+(parseFloat(cs.marginBottom)||0);
    var m=0,kids=b.children;
    for(var i=0;i<kids.length;i++){var k=kids[i];
      var bot=k.offsetTop+k.offsetHeight;if(bot>m)m=bot;}
    var h=Math.max(b.offsetHeight,m)+mg;
    if(h>0&&Math.abs(h-lastH)>=4){lastH=h;parent.postMessage({__tmeHeight:h},"*");}
  }catch(e){}}
  reportH();
  addEventListener("load",reportH);
  addEventListener("resize",reportH);
  if(window.ResizeObserver){try{new ResizeObserver(reportH).observe(document.documentElement);}catch(e){}}
  var R={errors:[],controls:0,checked:0,mutations:0,canvas:false,animating:false,canvasResponded:false,instructions:false,completed:false,wide:false};
  window.addEventListener('error',function(e){if(R.errors.length<3)R.errors.push(String(e.message||'error').slice(0,160));});
  window.addEventListener('unhandledrejection',function(e){if(R.errors.length<3)R.errors.push('promise: '+String(e.reason).slice(0,140));});
  function send(){try{var d=document.documentElement;R.wide=d.scrollWidth>d.clientWidth+2;parent.postMessage({__tmeSmoke:R},'*');}catch(e){}}
  function mine(rec){
    var t=rec.target;var el=t&&(t.nodeType===1?t:t.parentElement);
    if(el&&el.closest&&el.closest('#tme-wm,#tme-wm-badge,#tme-wm-style'))return false;
    for(var i=0;i<rec.addedNodes.length;i++){var n=rec.addedNodes[i];
      if(n.nodeType===1&&/^tme-/.test(n.id||''))return false;}
    if(el&&el.id&&/^tme-/.test(el.id))return false;
    return true;
  }
  function boot(){
    if(!document.body){setTimeout(boot,100);return;}
    setTimeout(run,500); /* let app scripts settle */
  }
  function run(){
    var mo=new MutationObserver(function(rs){for(var i=0;i<rs.length;i++)if(mine(rs[i]))R.mutations++;});
    mo.observe(document.documentElement,{subtree:true,childList:true,attributes:true,characterData:true});
    var txt=(document.body.innerText||'').replace(/\\s+/g,' ').slice(0,4000);
    R.instructions=/(\\btry\\b|\\bclick\\b|\\bdrag\\b|\\bslide\\b|\\bpress\\b|\\bmove\\b|\\btap\\b|\\badjust\\b|\\btoggle\\b|\\btype\\b|\\bpull\\b|\\bwhat happens\\b)/i.test(txt);
    var rawCtl=document.querySelectorAll('button,input,select,textarea,[role=button]');
    // NOTE: no visibility filtering — offsetParent/getClientRects lie (null/0)
    // in hidden/background tabs until a layout pass happens; empirically
    // proven flaky. Event dispatch + MutationObserver + canvas toDataURL
    // all work without layout, so interactivity evidence needs none.
    var ctl=[].slice.call(rawCtl);
    R.controls=ctl.length;
    var canv=[].slice.call(document.querySelectorAll('canvas'));
    R.canvas=canv.length>0;
    function snap(c){try{return c.toDataURL();}catch(e){return '';}}
    var c0=canv[0];
    var before=c0?snap(c0):'';
    setTimeout(function(){
      if(c0&&before){var mid=snap(c0);R.animating=(mid&&mid!==before);before=mid||before;}
      var i=0,limit=Math.min(ctl.length,6); /* caps worst-case: hidden tabs clamp setTimeout to 1s */
      function step(){
        if(i>=limit){probeCanvas();return;}
        var el=ctl[i++];
        try{
          var tag=el.tagName;
          if(tag==='INPUT'){
            var t=(el.type||'').toLowerCase();
            if(t==='range'||t==='number'){
              var mx=parseFloat(el.max||'100'),mn=parseFloat(el.min||'0');
              el.value=String(mn+(mx-mn)*(parseFloat(el.value||String(mn))>mn+(mx-mn)*0.6?0.25:0.75));
              el.dispatchEvent(new Event('input',{bubbles:true}));
              el.dispatchEvent(new Event('change',{bubbles:true}));
            } else if(t==='checkbox'||t==='radio'){el.click();}
            else{el.dispatchEvent(new Event('input',{bubbles:true}));}
          } else if(tag==='SELECT'){
            if(el.options.length>1){el.selectedIndex=(el.selectedIndex+1)%el.options.length;
              el.dispatchEvent(new Event('change',{bubbles:true}));}
          } else {
            el.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,view:window}));
            el.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,view:window}));
            el.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,view:window}));
          }
          R.checked++;
        }catch(e){if(R.errors.length<3)R.errors.push('interact: '+String(e.message||e).slice(0,120));}
        setTimeout(step,130);
      }
      function probeCanvas(){
        if(!c0){finish();return;}
        try{
          var r=c0.getBoundingClientRect(),cx=r.left+r.width/2,cy=r.top+r.height/2;
          var opt=function(x,y){return {bubbles:true,cancelable:true,view:window,clientX:x,clientY:y};};
          c0.dispatchEvent(new PointerEvent('pointerdown',opt(cx,cy)));
          for(var k=1;k<=6;k++){
            c0.dispatchEvent(new PointerEvent('pointermove',opt(cx+k*8*r.width/100+1,cy+k*3)));
            document.dispatchEvent(new MouseEvent('mousemove',opt(cx+k*8*r.width/100+1,cy+k*3)));
          }
          c0.dispatchEvent(new PointerEvent('pointerup',opt(cx+50,cy+18)));
          c0.dispatchEvent(new MouseEvent('mousedown',opt(cx,cy)));
          for(var k2=1;k2<=6;k2++)c0.dispatchEvent(new MouseEvent('mousemove',opt(cx+k2*9,cy+k2*4)));
          c0.dispatchEvent(new MouseEvent('mouseup',opt(cx+54,cy+24)));
        }catch(e){}
        setTimeout(function(){
          try{var after=snap(c0);if(after&&before)R.canvasResponded=(after!==before);}catch(e){}
          finish();
        },400);
      }
      function finish(){
        mo.disconnect();R.completed=true;send();
      }
      step();
    },c0?260:20);
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',boot);else boot();
  setTimeout(function(){if(!R.completed){R.completed=false;send();}},15000); /* watchdog (hidden tabs clamp timers to 1s; full sweep ≈10s worst case) */
})();`;

export function wrap(html: string): string {
  const isDoc = /<html[\s>]/i.test(html.slice(0, 400));
  const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; media-src data:;">`;
  // Scrollbars inside a widget are always a bug: the frame is supposed to fit
  // the content. When a transient mismatch does occur, a visible V-scrollbar
  // steals 15px of width and breeds a phantom H-scrollbar on top. Hide them in
  // the child (the parent's fit logic remains the real fix).
  const barless = `<style>::-webkit-scrollbar{width:0!important;height:0!important;display:none!important}html{scrollbar-width:none!important}</style>`;
  // HOST STYLESHEET — the "de-alienation" contract. Sizing rules are
  // !important (the widget cannot override them: margins, padding, width
  // games, horizontal phantom scroll are structurally gone). Typography
  // mirrors the app's body rule (styles.css) WITHOUT !important so a widget
  // may still style itself, but defaults read like the chat instead of an
  // anonymous web page. Background stays transparent so the card's surface
  // shows through — widgets never paint their own page background.
  const hostCss = `<style id="tme-host">*,*::before,*::after{box-sizing:border-box}html,body{margin:0!important;padding:0!important;max-width:100%!important}html{font:15px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#e6edf3;background:transparent;overflow-x:hidden}body{background:transparent!important}</style>`;
  // Hover-to-define bridge: widgets live behind an opaque sandbox origin, so
  // the app's pointer machinery can't see their text. The child extracts the
  // word under the pointer itself (caret API, its own coords) and forwards
  // {word, sentence, rect}; WidgetFrame maps child px → screen px and feeds
  // the GlossLayer host API (same 3s dwell, same model, same tooltip).
  const glossBridge = `<script>(function(){var SKIP='button,input,select,textarea,[role=button],code,pre,.katex,.katex-display,a';var last=0;
addEventListener('mousemove',function(e){var t=Date.now();if(t-last<120)return;last=t;
var r=document.caretRangeFromPoint?document.caretRangeFromPoint(e.clientX,e.clientY):null;var n=r&&r.startContainer;
if(!n||n.nodeType!==3){parent.postMessage({__tmeGloss:null},'*');return;}
var el=n.parentElement;if(!el||el.closest(SKIP)){parent.postMessage({__tmeGloss:null},'*');return;}
var text=n.textContent||'';var i=Math.min(r.startOffset,text.length);var W=/[\\p{L}\\p{N}'\u2019-]/u;var a=i,b=i;
while(a>0&&W.test(text[a-1]))a--;while(b<text.length&&W.test(text[b]))b++;
var w=text.slice(a,b).replace(/^[ '\u2019-]+|[ '\u2019-]+$/g,'');
if(w.length<3||/^[0-9.,_-]+$/.test(w)){parent.postMessage({__tmeGloss:null},'*');return;}
var range=document.createRange();try{range.setStart(n,a);range.setEnd(n,b);}catch(x){return;}
// geometric gate: the caret probe snaps to the nearest caret EVEN FROM BLANK
// SPACE, so require the pointer to actually land on the word's own box
var seg=null,rs=range.getClientRects();
for(var q=0;q<rs.length;q++){var r2=rs[q];if(r2.width<=0||r2.height<=0)continue;
if(e.clientX>=r2.left-4&&e.clientX<=r2.right+4&&e.clientY>=r2.top-5&&e.clientY<=r2.bottom+5){seg=r2;break;}}
if(!seg){parent.postMessage({__tmeGloss:null},'*');return;}
var ctxEl=el.closest('p,li,td,th,h1,h2,h3,blockquote')||el;
parent.postMessage({__tmeGloss:{word:w,sentence:(ctxEl.innerText||'').slice(0,300),lx:seg.left,ly:seg.top,lw:seg.width,lh:seg.height}},'*');
},true);})();</script>`;
  // smoke harness goes in <head> BEFORE any widget script, so its
  // window.onerror catches load-time errors too (fixture-proven).
  const smoke = `<script>${SMOKE_SCRIPT}</script>`;
  // The watermark overlay is DROPPED (user call, Dec 2026): position:fixed
  // inside the iframe anchors to the zoom-inflated viewport under the app's
  // CSS zoom — the overlay extended past the visible corner, inflating the
  // child's scrollWidth/scrollHeight with phantom overflow. That fed the
  // autofit loop huge heights ("super tall") and bred horizontal scrollbars.
  // This guard now only STRIPS any watermark nodes a model emitted from
  // habit (older prompts mentioned the stamp).
  const guard = `<script>(function(){function scrub(){["tme-wm","tme-wm-badge","tme-wm-style"].forEach(function(i){var e=document.getElementById(i);if(e&&e.parentNode)e.parentNode.removeChild(e);});}if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',scrub);else scrub();})();</script>`;
  if (isDoc) {
    let out = html;
    if (/<head[^>]*>/i.test(out)) {
      out = out
        .replace(/<head([^>]*)>/i, `<head$1>${csp}${barless}${smoke}`)
        .replace(/<\/head>/i, `${hostCss}</head>`); // AFTER the widget's own styles
    } else {
      // <html> with no <head>: synthesize one — CSP, harness and host CSS all
      // require it (a silent miss here was a real security/harness hole).
      out = out.replace(/<html([^>]*)>/i, `<html$1><head>${csp}${barless}${smoke}${hostCss}</head>`);
    }
    if (/<\/body>/i.test(out)) out = out.replace(/<\/body>/i, `${guard}${glossBridge}</body>`);
    else out += `${hostCss}${guard}${glossBridge}`; // no </body>: parser relocates this into it
    return out;
  }
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${csp}${barless}${smoke}${hostCss}</head><body>${html}${guard}${glossBridge}</body></html>`;
}

type Status =
  | { s: "checking" }
  | { s: "pass" }
  | { s: "fixing"; round: number }
  | { s: "fail"; why: string[] };

/**
 * fix: asks the model for a repaired widget (injected from App so this
 * component never touches settings/keys). Returns null when unfixable.
 */
export const WidgetFrame = memo(function WidgetFrame({
  block,
  traceId = "w?",
  fix = fixWidget,
  fit = "chat",
}: {
  block: Extract<Block, { kind: "widget" }>;
  traceId?: string;
  fix?: (html: string, issues: string[]) => Promise<string | null>;
  /** Where this frame lives: "pane" may settle a viewport-chasing widget to the
   *  viewport height (self-consistent there); "chat" must stay compact. */
  fit?: "chat" | "pane";
}) {
  const [html, setHtml] = useState(block.content);
  const [status, setStatus] = useState<Status>({ s: "checking" });
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const roundsRef = useRef(0);
  const busyRef = useRef(false);

  const srcDoc = useMemo(() => wrap(html), [html]);

  // Transport (desktop): the document is stashed in the Rust process
  // (`widget_put`) and loaded as a plain `widget://localhost/<id>.html` URL.
  // srcdoc AND blob both died inside the packaged WKWebView app (see the long
  // comment in src-tauri/lib.rs run(): 10/10 widgets, markup-only, zero child
  // scripts, wry's navigation layer + srcdoc/blob special cases). A custom
  // scheme with real URL + our own response headers sidesteps all of it.
  // Web build keeps srcdoc — it verifiably works there (browser harness green).
  // Content-driven iframe height, reported by the child (see autofit in
  // SMOKE_SCRIPT). The fixed 440px frame forced taller widgets to scroll
  // *inside* the widget box — the user should never scroll within a widget;
  // the chat scrolls instead. +2px absorbs subpixel bottoms.
  const [frameH, setFrameH] = useState<number | null>(null);
  // Growth-loop guard: widgets whose layout follows the viewport (height:100%,
  // min-height:vh) grow every time we grow — report→stretch→report forever.
  // Six consecutive climbs ≥4px each ⇒ viewport-locked content: freeze compact
  // (that content fits its viewport by definition) and stop chasing.
  const hLock = useRef(false);
  const hClimb = useRef(0);
  const hApplied = useRef(0);
  const hFirst = useRef(-1);
  const lastRep = useRef(0); // previous accepted report
  const lastFrameAtRep = useRef(0); // frame height the child saw when it made it
  const slopeRun = useRef(0); // consecutive slope-1 (viewport-tracking) pairs
  const autofitTraced = useRef(false);
  const [childSrc, setChildSrc] = useState<{ key: string; url?: string; doc?: string } | null>(null);
  // Host-owned width (WIDGET_DESIGN_W): the card's width picks only the SCALE
  // factor. The iframe layout box NEVER changes, the child never reports a
  // width — width negotiation is structurally impossible. (The deleted
  // swNat/wGen/wideNow apparatus: freeze-only → slope-guard → 33.5Mpx
  // snowball → geometry-scoped locks. Three rebuilds to learn this.)
  const wrapRef = useRef<HTMLDivElement>(null);
  const [wrapW, setWrapW] = useState(0); // live card content width (RO-driven)
  // App zoom (Cmd +/-). WKWebView renders iframe contents at effective zoom
  // 1 — ancestor zoom simply doesn't reach in — so we CANCEL whatever zoom
  // the engine does propagate (self zoom = 1/z) and RE-APPLY the factor
  // through our own transform. One formula, deterministic in either engine:
  // screen height of text = designPx x scale x z, exactly like chat text.
  const [zoom, setZoom] = useState(loadScale);
  useEffect(() => {
    const h = (e: Event) => setZoom((e as CustomEvent<number>).detail);
    window.addEventListener(FONT_SCALE_EVENT, h);
    return () => window.removeEventListener(FONT_SCALE_EVENT, h);
  }, []);
  useEffect(() => {
    const w = wrapRef.current;
    if (!w || !window.ResizeObserver) return;
    const ro = new ResizeObserver(() => setWrapW(w.clientWidth));
    ro.observe(w);
    setWrapW(w.clientWidth);
    return () => ro.disconnect();
  }, [childSrc?.key]);
  useEffect(() => {
    setFrameH(null); // new document → new natural height
    hLock.current = false;
    hClimb.current = 0;
    hApplied.current = 0;
    hFirst.current = -1;
    lastRep.current = 0;
    lastFrameAtRep.current = 0;
    slopeRun.current = 0;
    autofitTraced.current = false;
    if (!isTauri) {
      setChildSrc({ key: srcDoc, doc: srcDoc });
      return;
    }
    let cancelled = false;
    const id = widgetDocId(srcDoc);
    tauriWidgetPut(id, srcDoc)
      .then(() => {
        if (!cancelled) setChildSrc({ key: id, url: `widget://localhost/${id}.html` });
      })
      .catch((e: unknown) => {
        traceUI({ ev: "widget", stage: "widget_put_fail", traceId, err: String(e) });
        if (!cancelled) setChildSrc({ key: srcDoc, doc: srcDoc }); // last-resort fallback
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [srcDoc]);
  const loadN = useRef(0);

  // Trace tape: one mount line per (re)mount includes the static-lint findings.
  useEffect(() => {
    if (block.open) return;
    traceUI({
      ev: "widget",
      stage: "mount",
      traceId,
      len: html.length,
      lint: lintWidgetHtml(html),
      html, // the tape must survive the session: yesterday's failing widget
             // can only be debugged from the log if the log carries its source
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [html, block.open]);

  // new streamed widget → reset the acceptance pipeline
  useEffect(() => {
    setHtml(block.content);
    setStatus({ s: "checking" });
    roundsRef.current = 0;
    busyRef.current = false;
  }, [block.content]);

  // Parent-side watchdog: a widget stuck in while(true) can block its own
  // in-iframe watchdog too — only the parent can call that hang out.
  // Budget: WebKit clamps timers in hidden/background windows to ≥1 s each;
  // the child's settle+sweep+15 s-watchdog chain can honestly take ~25 s
  // when throttled. 35 s keeps "really hung" distinct from "WebKit throttled".
  useEffect(() => {
    if (status.s !== "checking") return;
    const t = setTimeout(() => {
      traceUI({ ev: "widget", stage: "watchdog", traceId });
      void runFailurePath(
        ["the widget never reported back within 35s — likely an infinite loop or a crash so hard its own test harness froze"],
        html
      );
    }, 35_000);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [html, status.s]);

  const runFailurePath = async (reasons: string[], currentHtml: string) => {
    if (busyRef.current) return;
    busyRef.current = true;
    const issues = [...new Set([...lintWidgetHtml(currentHtml), ...reasons])];
    traceUI({ ev: "widget", stage: "issues", traceId, issues, round: roundsRef.current });
    if (fix && roundsRef.current < MAX_FIX_ROUNDS) {
      roundsRef.current += 1;
      setStatus({ s: "fixing", round: roundsRef.current });
      try {
        const fixed = await fix(currentHtml, issues);
        const applied = !!(fixed && fixed.trim() !== currentHtml.trim());
        traceUI({ ev: "widget", stage: "fix_result", traceId, round: roundsRef.current, applied, len: fixed?.length ?? 0 });
        if (applied) {
          setHtml(fixed); // fresh iframe → harness re-runs → loop or pass
          setStatus({ s: "checking" });
          busyRef.current = false;
          return;
        }
      } catch {
        /* doctor unreachable → fall through to fail badge */
      }
      traceUI({ ev: "widget", stage: "fail", traceId, why: issues });
      setStatus({ s: "fail", why: issues });
    } else {
      traceUI({ ev: "widget", stage: "fail", traceId, why: issues, roundsExhausted: roundsRef.current >= MAX_FIX_ROUNDS });
      setStatus({ s: "fail", why: issues });
    }
    busyRef.current = false;
  };

  // Smoke results from the (possibly re-mounted) iframe.
  useEffect(() => {
    const onMsg = (e: MessageEvent) => {
      if (e.data && (e.data as { __tmeProbe?: unknown }).__tmeProbe === 1) {
        traceUI({ ev: "widget", stage: "child_hello", traceId });
        return;
      }
      if (e.data && typeof (e.data as { __tmeHeight?: unknown }).__tmeHeight === "number") {
        const frame = iframeRef.current;
        const h = (e.data as { __tmeHeight: number }).__tmeHeight;
        if (!frame || e.source !== frame.contentWindow) return;
        if (h < 80 || h > 4000 || hLock.current) return;
        const F = frame.clientHeight;
        const dF = F - lastFrameAtRep.current;
        const dR = h - lastRep.current;
        // Slope detector (the "super long" bug): content sized from the
        // viewport re-reports as the frame grows — report ≈ ratio·frame +
        // content. Ratio ≥0.75 means the fixed point is ≥4× the content
        // (a 100vh tail = ratio exactly 1, unbounded). Honest content is
        // frame-INdependent: after we hand it its natural height the report
        // stops moving (ratio ≈0); font/svg settles report while the frame
        // didn't change (dF < 8). Two consecutive high-slope pairs → lock.
        const slopeLikely = lastRep.current > 0 && dF >= 8 && dR >= 8 && dR >= dF * 0.75;
        slopeRun.current = slopeLikely ? slopeRun.current + 1 : 0;
        if (slopeRun.current >= 2) {
          hLock.current = true; // height tracks the viewport, not the content
          // Settle at the FIRST COMPACT report — the height the widget asked
          // for before any chase. (Settling to pane visible height looked
          // "flush" but over-sized vh-tailed widgets to 890+px; user: too tall.)
          const settle = Math.max(80, hFirst.current > 0 ? hFirst.current : h);
          hApplied.current = settle;
          setFrameH(settle + 2);
          traceUI({ ev: "widget", stage: "height_lock", traceId, fit, h: settle, chased_to: h, why: "slope1" });
          return;
        }
        // Second discriminator: viewport-FILLING content (body{min-height:100vh})
        // reports heights that merely re-FIT the frame it was handed
        // (h ≈ clientHeight, +2 pad), forever, +2px per round — slow but just
        // as unbounded as the slope-1 chase. Counting refits directly (not
        // gated on climb magnitude) catches it: honest content converges and
        // the child's dead band goes silent long before six refits stack up.
        const refit = h <= F + 4;
        hClimb.current = refit ? hClimb.current + 1 : 0;
        if (hClimb.current >= 6) {
          hLock.current = true; // viewport-following content: stop chasing it
          const settle = Math.max(80, hFirst.current > 0 ? hFirst.current : h);
          hApplied.current = settle;
          setFrameH(settle + 2);
          traceUI({ ev: "widget", stage: "height_lock", traceId, fit, h: settle, chased_to: h, why: "refit" });
          return;
        }
        if (hFirst.current < 0) hFirst.current = h;
        lastRep.current = h;
        lastFrameAtRep.current = F;
        hApplied.current = h;
        setFrameH(h + 2);
        if (!autofitTraced.current) {
          autofitTraced.current = true;
          traceUI({ ev: "widget", stage: "autofit", traceId, h });
        }
        return;
      }
      // Hover-to-define bridge from the child (see glossBridge in wrap()).
      if (e.data && "__tmeGloss" in (e.data as object)) {
        const frame = iframeRef.current;
        if (!frame || e.source !== frame.contentWindow) return;
        const host = (window as unknown as { __tmeGlossHost?: GlossHostApi }).__tmeGlossHost;
        if (!host) return;
        const g = (e.data as { __tmeGloss: { word: string; sentence: string; lx: number; ly: number; lw: number; lh: number } | null }).__tmeGloss;
        if (!g) { host.clear(); return; }
        // child px → screen px through the iframe's actual rendered box
        const r = frame.getBoundingClientRect();
        const sc = r.width > 0 ? r.width / WIDGET_DESIGN_W : 1;
        host.hover({
          word: g.word, sentence: g.sentence,
          x: r.left + g.lx * sc, y: r.top + g.ly * sc, w: g.lw * sc, h: g.lh * sc,
        });
        return;
      }
      if (!e.data || (e.data as { __tmeSmoke?: unknown }).__tmeSmoke === undefined) return;
      const frame = iframeRef.current;
      if (!frame || e.source !== frame.contentWindow) {
        // A real report we refused to trust — put it on the tape; a source
        // mismatch here (e.g. WebKit exposing a different WindowProxy for a
        // sandboxed srcdoc frame) is otherwise invisible and looks exactly
        // like "the widget never answered".
        if (status.s === "checking")
          traceUI({ ev: "widget", stage: "smoke_dropped", traceId, srcNull: e.source === null });
        return;
      }
      if (status.s !== "checking") return;
      const report = e.data as { __tmeSmoke: SmokeReport };
      // R.wide is meaningful again: the child's viewport is the exact design
      // width, so horizontal overflow is a real content defect — doctor food.
      const why = evaluateSmoke({ ...report.__tmeSmoke });
      traceUI({ ev: "widget", stage: "smoke", traceId, why, report: report.__tmeSmoke });
      if (why.length === 0) {
        traceUI({ ev: "widget", stage: "pass", traceId });
        setStatus({ s: "pass" });
      } else void runFailurePath(why, html);
    };
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [html, status.s]);

  if (block.open) {
    return (
      <div className="widget-frame widget-building">
        <div className="widget-building-inner">🛠️ Building interactive visual…</div>
      </div>
    );
  }

  const openTab = () => {
    const blob = new Blob([srcDoc], { type: "text/html" });
    window.open(URL.createObjectURL(blob), "_blank");
  };

  const badge =
    status.s === "checking" ? (
      <span className="widget-badge widget-badge-checking" title="mounting, clicking every control, checking for response">
        self-testing…
      </span>
    ) : status.s === "fixing" ? (
      <span className="widget-badge widget-badge-fixing" title="the self-test failed; asking the tutor to repair it">
        🔧 repairing ({status.round}/{MAX_FIX_ROUNDS})…
      </span>
    ) : status.s === "pass" ? (
      <span className="widget-badge widget-badge-pass" title="the app clicked every control and the widget responded">
        ✓ self-tested
      </span>
    ) : (
      <span className="widget-badge widget-badge-fail" title={status.why.join("\n")}>
        ⚠ needs work
      </span>
    );

  return (
    <div className="widget-frame">
      <div className="widget-bar">
        <span className="widget-dot" /> Interactive learning visual {badge}
        <button className="widget-expand" onClick={openTab} title="Open in new tab">
          ⤢
        </button>
      </div>
      {status.s === "fail" && (
        <div className="widget-fail-note">
          This widget didn’t pass the app’s self-test. Hover the badge for details — the tutor can
          also just explain this one with words; ask away.
        </div>
      )}
      {childSrc &&
        (() => {
          // The card owns ALL width: the iframe is always the design viewport;
          // pane width and app zoom only decide the SCALE (k = fit x zoom).
          // Self-zoom 1/z first cancels any ancestor-zoom propagation, so k
          // is the whole visual story in every engine.
          const s = wrapW > 0 ? wrapW / WIDGET_DESIGN_W : 1;
          const k = s * zoom;
          const hCss = frameH ?? 440;
          return (
            // wrapper reserves 460k/z × hCss·k/z css px (the island's visual
            // box divided by its net zoom) — algebraically just hCss*s.
            <div ref={wrapRef} className="widget-scaler" style={{ height: Math.round(hCss * s) + "px" }}>
              <iframe
                ref={iframeRef}
                key={childSrc.key}
                title="Learning widget"
                sandbox="allow-scripts"
                src={childSrc.url}
                srcDoc={childSrc.doc}
                className="widget-iframe"
                style={{
                  height: hCss + "px",
                  width: WIDGET_DESIGN_W + "px",
                  zoom: zoom !== 1 ? String(1 / zoom) : undefined,
                  transform: k !== 1 ? `scale(${k})` : undefined,
                  transformOrigin: "0 0",
                }}
                onPointerLeave={() => (window as unknown as { __tmeGlossHost?: GlossHostApi }).__tmeGlossHost?.leave()}
                onLoad={() => {
                  loadN.current += 1;
                  if (status.s === "checking")
                    traceUI({ ev: "widget", stage: "iframe_load", traceId, loadN: loadN.current });
                }}
              />
            </div>
          );
        })()}
    </div>
  );
});
