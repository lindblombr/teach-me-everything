import { defineConfig, type Plugin, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import { lookup } from "node:dns/promises";
import { checkTargetUrl, blockedIpString, isIpLiteral } from "./src/core/netguard.ts";

/**
 * Dev-server API used by the agent harness tools (web_search, fetch_page).
 * In native builds (Expo / Tauri) these are provided by a small sidecar or
 * Rust command with the same shapes — see docs/ARCHITECTURE.md.
 *
 * Search driver chain: SearXNG (SEARXNG_BASE env) -> DuckDuckGo Lite -> Wikipedia.
 */

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";

function decodeEnt(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;|&#039;/g, "'")
    .replace(/&nbsp;/g, " ");
}
function stripTags(s: string): string {
  return decodeEnt(s.replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
}

async function searxngSearch(q: string, base: string) {
  const r = await fetch(
    `${base.replace(/\/$/, "")}/search?q=${encodeURIComponent(q)}&format=json`,
    { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(12000) }
  );
  if (!r.ok) throw new Error(`searxng ${r.status}`);
  const d = (await r.json()) as { results?: { title: string; url: string; content: string }[] };
  return (d.results ?? [])
    .slice(0, 8)
    .map((x) => ({ title: stripTags(x.title), url: x.url, snippet: stripTags(x.content).slice(0, 300) }));
}

async function ddgLiteSearch(q: string) {
  const r = await fetch(`https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(q)}`, {
    headers: { "User-Agent": UA, Accept: "text/html" },
    signal: AbortSignal.timeout(12000),
  });
  const html = await r.text();
  const links = [
    ...html.matchAll(/<a[^>]+class=['"]result-link['"][^>]*>/g),
  ].map((m) => {
    const href = /href=['"]([^'"]+)['"]/.exec(m[0])?.[1] ?? "";
    const title = stripTags(html.slice((m.index ?? 0) + m[0].length).split("</a>")[0] ?? "");
    return { href, title };
  });
  const snippets = [...html.matchAll(/class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/g)].map(
    (m) => stripTags(m[1]).slice(0, 300)
  );
  const out = links
    .filter((l) => l.href && (!l.href.startsWith("/") || l.href.includes("uddg=") || l.href.includes("uddo=")))
    .map((l, i) => ({
      // DDG lite wraps URLs in a redirect: /l/?uddg=<encoded> (current) or
      // /l/?uddo=<xor'd b64> (legacy); else passes through directly
      url: l.href.includes("uddg=") || l.href.includes("uddo=") ? decodeDdg(l.href) : l.href,
      title: l.title,
      snippet: snippets[i] ?? "",
    }))
    .filter((x) => /^https?:/.test(x.url));
  if (out.length === 0) throw new Error("ddg-lite empty");
  return out.slice(0, 8);
}

function decodeDdg(href: string): string {
  try {
    const u = new URL(href, "https://lite.duckduckgo.com");
    const uddg = u.searchParams.get("uddg"); // current scheme: plain percent-encoded URL
    if (uddg) return uddg;
    const uddo = u.searchParams.get("uddo"); // legacy: xor 0x25 + 3 junk bytes + b64
    if (!uddo) return href;
    const bin = atob(uddo.replace(/ /g, "+"));
    let s = "";
    for (let i = 0; i < bin.length - 3; i++) s += String.fromCharCode(bin.charCodeAt(i) ^ 0x25);
    return s || href;
  } catch {
    return href;
  }
}

async function wikiSearch(q: string) {
  const r = await fetch(
    `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
      q
    )}&srlimit=8&format=json&origin=*`,
    { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(12000) }
  );
  const d = (await r.json()) as { query?: { search?: { title: string; snippet: string }[] } };
  return (d.query?.search ?? []).map((x) => ({
    title: x.title,
    url: `https://en.wikipedia.org/wiki/${encodeURIComponent(x.title.replace(/ /g, "_"))}`,
    snippet: stripTags(x.snippet).slice(0, 300),
  }));
}

async function webSearch(q: string) {
  const searx = process.env.SEARXNG_BASE;
  const drivers: (() => Promise<{ title: string; url: string; snippet: string }[]>)[] = [];
  if (searx) drivers.push(() => searxngSearch(q, searx));
  drivers.push(() => ddgLiteSearch(q), () => wikiSearch(q));
  let lastErr: unknown = new Error("no search driver configured");
  for (const d of drivers) {
    try {
      const out = await d();
      if (out.length) return out;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

// ─── guarded fetch (SSRF) ───────────────────────────────────────────────────
// Mirrors the native Rust guard (src-tauri/src/lib.rs guarded_fetch) for the
// dev server: scheme + hostname + IP-literal gate (checkTargetUrl), fail-closed
// DNS validation of every resolved address, MANUAL redirect following with the
// full gate re-applied per hop, and a body-size cap. Honest dev-only limit:
// unlike the native path (address pinning via resolve_to_addrs), undici here
// re-resolves at connect time, leaving a narrow DNS-rebinding window; the
// shipped native shell has no such window. See docs/security/web-search-hardening.md.

const MAX_FETCH_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 6;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

async function resolvePublicAddrs(host: string): Promise<void> {
  const bare = host.replace(/^\[|\]$/g, "");
  if (isIpLiteral(bare)) return; // checkTargetUrl already validated literals
  let addrs: { address: string }[];
  try {
    addrs = await lookup(bare, { all: true });
  } catch (e) {
    throw new Error(`blocked target: dns lookup failed for ${bare}`);
  }
  if (!addrs.length) throw new Error(`blocked target: ${bare} resolved to nothing`);
  for (const a of addrs) {
    const r = blockedIpString(a.address);
    if (r) throw new Error(`blocked target: ${bare} resolves to internal ${a.address} (${r})`);
  }
}

async function guardedFetch(target: string): Promise<{ url: string; title: string; text: string }> {
  let current = target;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const chk = checkTargetUrl(current);
    if (!chk.ok) throw new Error(chk.reason);
    const url = chk.url;
    await resolvePublicAddrs(url.hostname);
    const r = await fetch(url, {
      headers: { "User-Agent": UA },
      redirect: "manual",
      signal: AbortSignal.timeout(15000),
    });
    if (REDIRECT_STATUS.has(r.status)) {
      const loc = r.headers.get("location");
      if (!loc) throw new Error(`redirect with no location (${r.status})`);
      current = new URL(loc, url).href; // relative hops resolve; gate re-runs next loop
      continue;
    }
    const ct = r.headers.get("content-type") ?? "";
    if (!/html|text|xml|json/i.test(ct)) {
      throw new Error(`unsupported content-type: ${ct}`);
    }
    // Read with a cap: stop pulling bytes past MAX_FETCH_BYTES (the extracted
    // text is truncated to 8000 chars anyway; the cap protects the process).
    let body = "";
    if (r.body) {
      const reader = r.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        total += value.byteLength;
        if (total > MAX_FETCH_BYTES) {
          await reader.cancel();
          break;
        }
      }
      const buf = Buffer.concat(chunks.map((c) => Buffer.from(c)));
      body = buf.toString("utf8").slice(0, MAX_FETCH_BYTES);
    }
    return { url: url.href, ...extractText(body) };
  }
  throw new Error(`too many redirects (>${MAX_REDIRECTS})`);
}

function extractText(html: string): { title: string; text: string } {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim() ?? "";
  const clean = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<(nav|footer|header|aside|form|noscript)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ");
  const text = decodeEnt(clean).replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
  return { title: stripTags(title), text: text.slice(0, 8000) };
}

function json(res: import("node:http").ServerResponse, code: number, body: unknown) {
  res.statusCode = code;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.end(JSON.stringify(body));
}

function tmeDevApi(): Plugin {
  const attach = (server: { middlewares: ViteDevServer["middlewares"] }) => {
    server.middlewares.use("/api/search", async (req, res) => {
      try {
        const u = new URL(req.url ?? "", "http://local");
        const q = u.searchParams.get("q")?.trim();
        if (!q) return json(res, 400, { error: "missing q" });
        json(res, 200, { query: q, results: await webSearch(q) });
      } catch (e) {
        json(res, 502, { error: e instanceof Error ? e.message : String(e) });
      }
    });

    server.middlewares.use("/api/fetch", async (req, res) => {
      try {
        const u = new URL(req.url ?? "", "http://local");
        const target = u.searchParams.get("url");
        if (!target) return json(res, 400, { error: "missing url" });
        const page = await guardedFetch(target);
        json(res, 200, page);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        // SSRF blocks are a 403 (the target was refused on purpose), not a
        // 502 upstream failure — the difference shows up in dev logs.
        json(res, msg.startsWith("blocked target") ? 403 : 502, { error: msg });
      }
    });

    // Dev-only diagnostic pipe: the webview POSTs JSON events (fetch-spy
    // stacks, repro results) here so an agent can read them straight off
    // disk. WKWebView console output is invisible to os_log, and
    // pixel/AX inspection of the app is blocked by TCC. This lives only in
    // the dev server, so it never ships in a release bundle.
    server.middlewares.use("/__devlog", async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const fs = await import("node:fs");
      fs.appendFileSync(".devlog.jsonl", Buffer.concat(chunks).toString("utf8").trim() + "\n");
      json(res, 200, { ok: true });
    });
  };
  return {
    name: "tme-dev-api",
    configureServer: attach,
    configurePreviewServer: attach,
  };
}

export default defineConfig({
  plugins: [react(), tmeDevApi()],
  server: { port: 5199, strictPort: true },
});
