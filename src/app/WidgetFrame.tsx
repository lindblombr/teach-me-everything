import { memo, useMemo } from "react";
import type { Block } from "../core/blocks";

/**
 * Sandboxed renderer for agent-generated HTML learning widgets.
 *
 * Guardrail layers (see docs/GUARDRAILS.md):
 *  - iframe sandbox="allow-scripts" only → opaque origin: no localStorage,
 *    no top-frame access, no forms, no popups, no same-origin data.
 *  - CSP meta inside the doc: no external loads, no framing, no fetching.
 *  - Watermark overlay: fixed, pointer-events:none, high z-index, re-injected
 *    on a timer — a deterrence layer, not an enforcement layer (documented).
 */

function wrap(html: string): string {
  const isDoc = /<html[\s>]/i.test(html.slice(0, 400));
  const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; media-src data:;">`;
  const guard = `
<style id="tme-wm-style">
  #tme-wm{position:fixed!important;inset:0!important;pointer-events:none!important;z-index:2147483647!important;
    background:repeating-linear-gradient(135deg,transparent 0 340px,rgba(140,150,170,.06) 340px 341px);}
  #tme-wm-badge{position:fixed!important;right:8px!important;bottom:8px!important;z-index:2147483647!important;
    pointer-events:none!important;font:600 10px/1.4 system-ui,sans-serif!important;letter-spacing:.09em!important;
    text-transform:uppercase!important;color:rgba(160,170,190,.75)!important;
    background:rgba(10,14,22,.72)!important;border:1px solid rgba(160,170,190,.25)!important;
    padding:4px 8px!important;border-radius:6px!important;max-width:60%!important;text-align:right!important;}
</style>
<script>
(function(){
  function paint(){
    if(!document.getElementById('tme-wm')){var o=document.createElement('div');o.id='tme-wm';document.body&&document.body.appendChild(o);}
    var b=document.getElementById('tme-wm-badge');
    if(!b&&document.body){b=document.createElement('div');b.id='tme-wm-badge';document.body.appendChild(b);}
    if(b)b.textContent='Teach Me Everything · concept illustration · not learner work';
    var st=document.getElementById('tme-wm-style');
    if(st&&!document.head.contains(st))document.head.appendChild(st);
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',paint);else paint();
  setInterval(paint,800);
})();
</script>`;
  if (isDoc) {
    return html
      .replace(/<head([^>]*)>/i, `<head$1>${csp}`)
      .replace(/<\/body>/i, `${guard}</body>`);
  }
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${csp}</head><body style="margin:0;font-family:system-ui,sans-serif;color:#e6e9f0;background:#10131a">${html}${guard}</body></html>`;
}

export const WidgetFrame = memo(function WidgetFrame({ block }: { block: Extract<Block, { kind: "widget" }> }) {
  const srcDoc = useMemo(() => wrap(block.content), [block.content]);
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
  return (
    <div className="widget-frame">
      <div className="widget-bar">
        <span className="widget-dot" /> Interactive learning visual
        <button className="widget-expand" onClick={openTab} title="Open in new tab">
          ⤢
        </button>
      </div>
      <iframe
        title="Learning widget"
        sandbox="allow-scripts"
        srcDoc={srcDoc}
        className="widget-iframe"
      />
    </div>
  );
});
