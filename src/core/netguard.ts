// ─── SSRF guard (dev middleware + tests) ───────────────────────────────────
// Pure predicates mirroring the native Rust guard in src-tauri/src/lib.rs
// (keep the two in sync — the Rust copy is the shipped enforcement; this one
// covers the vite dev middleware and is unit-testable with `node --test`).
//
// Threat: the model chooses fetch_page URLs, so poisoned search results or
// pages could steer the fetcher at internal targets — localhost dev servers,
// cloud metadata (169.254.169.254), the LAN, or the k8s control plane.
// Enforcement is deterministic and lives in code, not in the prompt.
//
// This module is dependency-free (no node: imports) so it runs both under
// Node's type-stripping test runner and inside the vite config bundle.

/** Parse a strict dotted-quad IPv4. Returns [a,b,c,d] or null. */
export function parseIpv4(s: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const out: number[] = [];
  for (let i = 1; i <= 4; i++) {
    const g = m[i];
    // reject leading zeros ("010" is octal in some resolvers — fail closed)
    if (g.length > 1 && g.startsWith("0")) return null;
    const n = Number(g);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

/**
 * Parse an IPv6 literal into its eight 16-bit groups, handling "::"
 * compression and embedded dotted-quad tails. Returns null when invalid.
 */
export function parseIpv6(ip: string): number[] | null {
  let s = ip.trim().toLowerCase();
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
  if (!s.includes(":")) return null;
  const dd = s.indexOf("::");
  if (dd >= 0 && s.indexOf("::", dd + 1) >= 0) return null; // multiple "::"
  const head = dd >= 0 ? s.slice(0, dd) : s;
  const tail = dd >= 0 ? s.slice(dd + 2) : "";
  const groups = (part: string): number[] | null => {
    if (part === "") return [];
    const out: number[] = [];
    for (const g of part.split(":")) {
      if (g === "") return null;
      if (g.includes(".")) {
        // embedded IPv4 — only meaningful as the final group pair
        const v4 = parseIpv4(g);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
        out.push(parseInt(g, 16));
      }
    }
    return out;
  };
  const hg = groups(head);
  const tg = dd >= 0 ? groups(tail) : groups(s);
  if (!hg || !tg) return null;
  if (dd >= 0) {
    const fill = 8 - hg.length - tg.length;
    if (fill < 0) return null;
    return [...hg, ...Array(fill).fill(0), ...tg];
  }
  return hg.length === 8 ? hg : null;
}

/** True when the string is an IP literal (v4 or v6, brackets allowed). */
export function isIpLiteral(host: string): boolean {
  return parseIpv4(host) !== null || parseIpv6(host) !== null;
}

/** v4 block rules — mirrors ipv4_is_blocked in src-tauri/src/lib.rs. */
function blockedV4(o: number[]): string | null {
  const [a, b] = o;
  if (a === 0) return "0.0.0.0/8";
  if (a === 10) return "10.0.0.0/8";
  if (a === 100 && b >= 64 && b <= 127) return "100.64.0.0/10 (CGNAT)";
  if (a === 127) return "127.0.0.0/8 (loopback)";
  if (a === 169 && b === 254) return "169.254.0.0/16 (link-local/metadata)";
  if (a === 172 && b >= 16 && b <= 31) return "172.16.0.0/12";
  if (a === 192 && b === 0 && o[2] === 0) return "192.0.0.0/24";
  if (a === 192 && b === 0 && o[2] === 2) return "192.0.2.0/24 (TEST-NET-1)";
  if (a === 192 && b === 168) return "192.168.0.0/16";
  if (a === 198 && (b === 18 || b === 19)) return "198.18.0.0/15 (benchmarking)";
  if (a === 198 && b === 51 && o[2] === 100) return "198.51.100.0/24 (TEST-NET-2)";
  if (a === 203 && b === 0 && o[2] === 113) return "203.0.113.0/24 (TEST-NET-3)";
  if (a >= 224) return "224.0.0.0/3 (multicast/reserved)";
  return null;
}

/** v6 block rules on parsed groups — mirrors ipv6_is_blocked in Rust. */
function blockedV6Groups(g: number[]): string | null {
  const v4bytes = (hi: number, lo: number) => [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff];
  const zeroFirst5 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
  if (zeroFirst5 && g[5] === 0xffff) {
    // IPv4-mapped ::ffff:a.b.c.d
    return blockedV4(v4bytes(g[6], g[7]));
  }
  if (zeroFirst5 && g[5] === 0) {
    // IPv4-compatible ::a.b.c.d — check :: and ::1 first so the reason
    // says loopback/unspecified instead of falling into 0.0.0.0/8.
    if (g[6] === 0 && g[7] === 0) return ":: (unspecified)";
    if (g[6] === 0 && g[7] === 1) return "::1 (loopback)";
    return blockedV4(v4bytes(g[6], g[7]));
  }
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    // well-known NAT64 64:ff9b::/96
    return blockedV4(v4bytes(g[6], g[7]));
  }
  if (g[0] === 0x2002) {
    // 6to4 2002::/16 embeds the IPv4 in segments 1–2
    return blockedV4(v4bytes(g[1], g[2]));
  }
  if ((g[0] & 0xfe00) === 0xfc00) return "fc00::/7 (unique-local)";
  if ((g[0] & 0xffc0) === 0xfe80) return "fe80::/10 (link-local)";
  if ((g[0] & 0xffc0) === 0xfec0) return "fec0::/10 (deprecated site-local)";
  if ((g[0] & 0xff00) === 0xff00) return "ff00::/8 (multicast)";
  return null;
}

/**
 * True when an IPv6 address is loopback/unspecified/multicast without the
 * embedded-v4 rules above (those are handled inside blockedV6Groups).
 */
function blockedV6Plain(g: number[]): string | null {
  if (g.every((x) => x === 0)) return ":: (unspecified)";
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 1)
    return "::1 (loopback)";
  if ((g[0] & 0xff00) === 0xff00) return "ff00::/8 (multicast)";
  return null;
}

/**
 * Classify an IP literal: returns a reason string when the address must
 * never be fetched, or null when it is allowed. Fail-closed: anything that
 * does not parse as a valid IP is reported as blocked.
 */
export function blockedIpString(ip: string): string | null {
  const s = ip.trim();
  const v4 = parseIpv4(s);
  if (v4) return blockedV4(v4);
  const v6 = parseIpv6(s);
  if (v6) return blockedV6Groups(v6) ?? blockedV6Plain(v6);
  return `unparseable ip "${s}"`;
}

/** Hostnames that are internal by name even before DNS. */
export function blockedHostname(host: string): string | null {
  const h = host.trim().replace(/\.$/, "").toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost")) return `${h} (localhost)`;
  if (h.endsWith(".local")) return `${h} (mDNS)`;
  if (h === "broadcasthost") return "broadcasthost";
  if (h.endsWith(".home.arpa")) return `${h} (RFC 8375)`;
  return null;
}

export type TargetCheck = { ok: true; url: URL } | { ok: false; reason: string };

/**
 * Synchronous first gate for a fetch target: scheme must be http(s), the
 * hostname must not be internally-named, and IP literals must be public.
 * DNS resolution of names is the caller's job (async, fail-closed).
 */
export function checkTargetUrl(raw: string): TargetCheck {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "bad url" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    return { ok: false, reason: `bad url: scheme ${url.protocol} not http(s)` };
  const host = url.hostname; // v6 literals arrive bracketed
  const bare = host.replace(/^\[|\]$/g, "");
  if (isIpLiteral(bare)) {
    const r = blockedIpString(bare);
    if (r) return { ok: false, reason: `blocked target: ${bare} is internal (${r})` };
    return { ok: true, url };
  }
  const hn = blockedHostname(bare);
  if (hn) return { ok: false, reason: `blocked target: ${hn}` };
  return { ok: true, url };
}