import DOMPurify from "dompurify";
import { marked } from "marked";
import katex from "katex";

/**
 * Markdown → sanitized HTML, with KaTeX math.
 *
 * Pipeline order matters:
 *  1. Park fenced/inline code as alphanumeric tokens so math extraction never
 *     eats `$$` inside code samples.
 *  2. Extract $…$, $$…$$, \(…\), \[…\] → katex.renderToString (trust:false:
 *     raw HTML inside TeX is disabled, so the output is safe to splice AFTER
 *     sanitization), parked as tokens.
 *  3. Restore code, run marked, sanitize everything with DOMPurify.
 *  4. Swap math tokens for their KaTeX HTML (trusted, never user markup).
 */

const CODE_PLC = "TMECODE730";
const MATH_PLC = "TMEMATH730";

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function renderMarkdown(text: string): string {
  const code: string[] = [];
  const math: string[] = [];

  // 1. park code
  let src = text.replace(/(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`)/g, (m) => {
    code.push(m);
    return `${CODE_PLC}${code.length - 1}Z`;
  });

  // 2. extract math (display first, then the inline forms)
  const stashMath = (tex: string, display: boolean): string => {
    let html: string;
    try {
      html = katex.renderToString(tex, { displayMode: display, throwOnError: false, strict: false });
    } catch {
      return escapeHtml(display ? `$$${tex}$$` : `$${tex}$`); // fallback: literal, honest
    }
    math.push(html);
    return `${MATH_PLC}${math.length - 1}Z`;
  };
  src = src
    .replace(/\$\$([\s\S]+?)\$\$/g, (_m, tex) => stashMath(tex.trim(), true))
    .replace(/\\\[([\s\S]+?)\\\]/g, (_m, tex) => stashMath(tex.trim(), true))
    .replace(/\\\(([\s\S]+?)\\\)/g, (_m, tex) => stashMath(tex.trim(), false))
    // inline $…$: no space right after $, no space right before closing $,
    // no newline inside — keeps "$5 and $10" unrendered-but-harmless
    .replace(/\$(?!\s)((?:[^$\n]|\\\$)+?)(?<!\s)\$/g, (_m, tex) => stashMath(tex, false));

  // 3. code back, markdown, sanitize
  src = src.replace(new RegExp(`${CODE_PLC}(\\d+)Z`, "g"), (_m, i) => code[+i] ?? "");
  const html = marked.parse(src, { async: false, gfm: true, breaks: true }) as string;
  let out = DOMPurify.sanitize(html, { ADD_ATTR: ["target"] });

  // 4. math back (KaTeX-rendered; trust:false means no raw HTML passthrough)
  out = out.replace(new RegExp(`${MATH_PLC}(\\d+)Z`, "g"), (_m, i) => math[+i] ?? "");
  return out;
}
