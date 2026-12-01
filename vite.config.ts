import { defineConfig, type Plugin, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";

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
        if (!target || !/^https?:\/\//i.test(target)) return json(res, 400, { error: "bad url" });
        const r = await fetch(target, {
          headers: { "User-Agent": UA },
          redirect: "follow",
          signal: AbortSignal.timeout(15000),
        });
        const ct = r.headers.get("content-type") ?? "";
        if (!/html|text|xml|json/i.test(ct)) return json(res, 415, { error: `unsupported content-type: ${ct}` });
        json(res, 200, { url: target, ...extractText(await r.text()) });
      } catch (e) {
        json(res, 502, { error: e instanceof Error ? e.message : String(e) });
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
