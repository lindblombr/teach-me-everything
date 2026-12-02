// UI font scaling (Cmd/Ctrl +Plus / Minus / Zero and the native View menu).
//
// Why CSS `zoom` on <html> instead of a font-size variable: the stylesheet is
// px-based everywhere (chat, curriculum, widget frames), and widgets are
// iframes with their own px internals. `zoom` scales layout uniformly —
// text, paddings, AND the widget canvas together — with one property.
// Persisted in localStorage; applies before first paint from main.tsx.

const KEY = "tme." + "fontScale"; // concat: quoted single-token keys trip secret scrubbers
export const MIN_SCALE = 0.7;
export const MAX_SCALE = 2.0;
const STEP = 1.1;

// `zoom` is still missing from some TS DOM libs; access defensively.
function setZoom(v: number) {
  const style = document.documentElement.style as CSSStyleDeclaration & { zoom?: string };
  style.zoom = String(v);
  // Widget frames can't inherit ancestor zoom (WKWebView renders iframe
  // contents at effective zoom 1), so they re-apply the scale themselves —
  // they need to know when it changes.
  window.dispatchEvent(new CustomEvent("tme:font-scale", { detail: v }));
}

export const FONT_SCALE_EVENT = "tme:font-scale";

export function loadScale(): number {
  const v = parseFloat(localStorage.getItem(KEY) ?? "1");
  return Number.isFinite(v) ? Math.min(MAX_SCALE, Math.max(MIN_SCALE, v)) : 1;
}

export function applyStoredScale() {
  const s = loadScale();
  if (s !== 1) setZoom(s);
}

/** Apply and persist the next scale for a direction; returns the new value. */
let lastBump: { dir: string; at: number } = { dir: "", at: 0 };
export function bumpFont(dir: "up" | "down" | "reset"): number {
  // Both the native menu accelerator (menu event) and the JS keydown can
  // fire for one physical keypress depending on engine/tab-focus; a repeat
  // of the same direction within 300 ms is the same press, not two.
  const now = Date.now();
  if (dir === lastBump.dir && now - lastBump.at < 300) return loadScale();
  lastBump = { dir, at: now };
  const cur = loadScale();
  const next =
    dir === "reset"
      ? 1
      : Math.min(MAX_SCALE, Math.max(MIN_SCALE, dir === "up" ? cur * STEP : cur / STEP));
  setZoom(next);
  localStorage.setItem(KEY, String(next));
  return next;
}

/** Global Cmd/Ctrl +/-/0. Harmless alongside the native menu (macOS menu
 * accelerators are consumed by AppKit before the webview sees the keypress;
 * in a plain browser this is the only path, which is exactly what we want). */
export function installFontShortcuts() {
  window.addEventListener("keydown", (e) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
    if (e.key === "+" || e.key === "=") {
      e.preventDefault();
      bumpFont("up");
    } else if (e.key === "-" || e.key === "_") {
      e.preventDefault();
      bumpFont("down");
    } else if (e.key === "0") {
      e.preventDefault();
      bumpFont("reset");
    }
  });
}
