use base64::Engine;
use regex::Regex;
use serde::Deserialize;
use serde::Serialize;
use std::net::{IpAddr, ToSocketAddrs};
use std::time::Duration;
use tauri::Manager;

const UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";

// ─── SSRF guard (fetch_page) ───────────────────────────────────────────────
// The fetch URL is model-chosen, so poisoned search results or pages could
// steer it at internal targets: localhost dev servers, the cloud-metadata
// address 169.254.169.254, the LAN, or the k8s control plane on bridge100.
// Enforcement is deterministic and lives in code, not in the prompt:
//   1. scheme must be http/https (checked by callers + here),
//   2. the host is resolved and EVERY returned address must be public —
//      fail-closed on any internal address, empty results, or DNS errors,
//   3. the validated addresses are PINNED into the request via
//      ClientBuilder::resolve, so a rebinding DNS server cannot swap in an
//      internal IP between check and connect,
//   4. redirects are followed manually (Policy::none) and every hop passes
//      steps 1–3 again, capped at MAX_REDIRECTS,
//   5. response bodies are capped at MAX_FETCH_BYTES.
// Honest limits: exotic IPv6 transition encodings (Teredo/ISATAP) are not
// decoded; see docs/security/web-search-hardening.md.

pub const MAX_FETCH_BYTES: usize = 2 * 1024 * 1024; // 2 MiB body cap
pub const MAX_REDIRECTS: usize = 6;

/// True when an IPv4 address must never be fetched: "this" network, RFC1918,
/// loopback, link-local (incl. cloud metadata 169.254.169.254), CGNAT
/// 100.64/10, benchmarking 198.18/15, documentation TEST-NETs, multicast and
/// reserved space.
pub fn ipv4_is_blocked(o: [u8; 4]) -> bool {
    match o {
        [0, _, _, _] => true,                            // 0.0.0.0/8
        [10, _, _, _] => true,                           // 10/8
        [100, b, _, _] if (64..=127).contains(&b) => true, // 100.64/10 CGNAT
        [127, _, _, _] => true,                          // loopback
        [169, 254, _, _] => true,                        // link-local + metadata
        [172, b, _, _] if (16..=31).contains(&b) => true, // 172.16/12
        [192, 0, 0, _] => true,                          // IETF protocol assignments
        [192, 0, 2, _] => true,                          // TEST-NET-1
        [192, 168, _, _] => true,                        // 192.168/16
        [198, 18 | 19, _, _] => true,                    // 198.18/15 benchmarking
        [198, 51, 100, _] => true,                       // TEST-NET-2
        [203, 0, 113, _] => true,                        // TEST-NET-3
        [224..=255, ..] => true,                         // multicast + reserved
        _ => false,
    }
}

/// True when an IPv6 address must never be fetched: ::, ::1, unique-local
/// fc00::/7, link-local fe80::/10, multicast ff00::/8, and the IPv4-embedding
/// transition forms (IPv4-mapped, IPv4-compatible, well-known NAT64, 6to4),
/// which are decoded and checked as IPv4.
pub fn ipv6_is_blocked(v: std::net::Ipv6Addr) -> bool {
    let s = v.segments();
    if let Some(v4) = v.to_ipv4_mapped() {
        return ipv4_is_blocked(v4.octets());
    }
    // IPv4-compatible ::a.b.c.d (deprecated, but resolvers still hand them
    // out): the embedded IPv4 is the low 32 bits, segments 6–7. This also
    // covers :: (unspecified → 0.0.0.0) and ::1 (loopback → 127.0.0.1).
    if s[0] == 0 && s[1] == 0 && s[2] == 0 && s[3] == 0 && s[4] == 0 && s[5] == 0 {
        return ipv4_is_blocked([
            (s[6] >> 8) as u8,
            (s[6] & 0xff) as u8,
            (s[7] >> 8) as u8,
            (s[7] & 0xff) as u8,
        ]);
    }
    // Well-known NAT64 64:ff9b::/96 embeds IPv4 in the low 32 bits
    if s[0] == 0x0064 && s[1] == 0xff9b && s[2] == 0 && s[3] == 0 && s[4] == 0 && s[5] == 0 {
        let hi = s[6];
        let lo = s[7];
        return ipv4_is_blocked([
            (hi >> 8) as u8,
            (hi & 0xff) as u8,
            (lo >> 8) as u8,
            (lo & 0xff) as u8,
        ]);
    }
    // 6to4 2002::/16 embeds the public IPv4 in segments 1–2
    if s[0] == 0x2002 {
        let hi = s[1];
        let lo = s[2];
        return ipv4_is_blocked([
            (hi >> 8) as u8,
            (hi & 0xff) as u8,
            (lo >> 8) as u8,
            (lo & 0xff) as u8,
        ]);
    }
    v.is_loopback()
        || v.is_unspecified()
        || v.is_multicast()
        || (s[0] & 0xfe00) == 0xfc00 // unique-local fc00::/7
        || (s[0] & 0xffc0) == 0xfe80 // link-local fe80::/10
        || (s[0] & 0xffc0) == 0xfec0 // deprecated site-local fec0::/10
}

pub fn ip_is_blocked(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => ipv4_is_blocked(v.octets()),
        IpAddr::V6(v) => ipv6_is_blocked(v),
    }
}

/// True for hostnames that are internal by name even before DNS: localhost
/// and its variants, plus mDNS/.local and the RFC 8375 home-network name.
pub fn hostname_is_blocked(host: &str) -> bool {
    let h = host.trim_end_matches('.').to_lowercase();
    h == "localhost"
        || h.ends_with(".localhost")
        || h.ends_with(".local")
        || h == "broadcasthost"
        || h.ends_with(".home.arpa")
}

/// Resolve `host:port` (IP literal or name) and refuse unless EVERY returned
/// address is public. Fail-closed: DNS errors and empty answers are blocks.
/// The addresses are returned so the caller can pin them into the request.
pub async fn resolve_public(host: &str, port: u16) -> Result<Vec<IpAddr>, String> {
    if let Ok(ip) = host.parse::<IpAddr>() {
        return if ip_is_blocked(ip) {
            Err(format!("blocked target: {host} is internal"))
        } else {
            Ok(vec![ip])
        };
    }
    if hostname_is_blocked(host) {
        return Err(format!("blocked target: {host} is internal"));
    }
    let h = host.to_string();
    // tauri's async runtime lazily self-initializes, so this works in tests
    // and inside the app without tokio as a direct dependency.
    let addrs = tauri::async_runtime::spawn_blocking(move || -> Result<Vec<IpAddr>, String> {
        (h.as_str(), port)
            .to_socket_addrs()
            .map(|it| it.map(|sa| sa.ip()).collect())
            .map_err(|e| format!("dns lookup failed: {e}"))
    })
    .await
    .map_err(|e| format!("dns task failed: {e}"))??;
    if addrs.is_empty() {
        return Err(format!("blocked target: {host} resolved to nothing"));
    }
    for a in &addrs {
        if ip_is_blocked(*a) {
            return Err(format!(
                "blocked target: {host} resolves to internal {a}"
            ));
        }
    }
    Ok(addrs)
}

// ─── helpers ───────────────────────────────────────────────────────────────

fn client() -> reqwest::Result<reqwest::Client> {
    reqwest::Client::builder()
        .user_agent(UA)
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::limited(6))
        .build()
}

fn decode_entities(s: &str) -> String {
    s.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#039;", "'")
        .replace("&#x27;", "'")
        .replace("&#39;", "'")
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
}

fn strip_tags(s: &str) -> String {
    let no_tags = Regex::new(r"(?s)<[^>]*>")
        .unwrap()
        .replace_all(s, " ")
        .to_string();
    decode_entities(&no_tags)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() => {
                if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                    out.push(v);
                    i += 3;
                } else {
                    out.push(bytes[i]);
                    i += 1;
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// DDG lite wraps result URLs in /l/?uddg=<percent-encoded url> (current) or
/// the older /l/?uddo=<xor'd base64>. Handle both; return href unchanged when
/// neither param is present.
fn decode_ddg(href: &str) -> String {
    let original = href.to_string();
    let query = match href.split_once('?') {
        Some((_, q)) => q,
        None => return original,
    };
    for pair in query.split('&') {
        if let Some(v) = pair.strip_prefix("uddg=") {
            let url = percent_decode(v);
            if url.starts_with("http") {
                return url;
            }
            return original;
        }
    }
    for pair in query.split('&') {
        let v = match pair.strip_prefix("uddo=") {
            Some(v) => v,
            None => continue,
        };
        let v = percent_decode(v).replace(' ', "+");
        let bin = match base64::engine::general_purpose::STANDARD.decode(&v) {
            Ok(b) if b.len() > 3 => b,
            _ => return original,
        };
        let out: Vec<u8> = bin[..bin.len() - 3].iter().map(|b| b ^ 0x25).collect();
        let url = String::from_utf8_lossy(&out).into_owned();
        if url.starts_with("http") {
            return url;
        }
        return original;
    }
    original
}

// ─── search ────────────────────────────────────────────────────────────────

#[derive(Serialize)]
pub struct SearchItem {
    pub title: String,
    pub url: String,
    pub snippet: String,
}

async fn ddg_lite_search(query: &str) -> Result<Vec<SearchItem>, String> {
    let resp = client()
        .map_err(|e| e.to_string())?
        .get("https://lite.duckduckgo.com/lite/")
        .query(&[("q", query)])
        .send()
        .await
        .map_err(|e| format!("ddg request failed: {e}"))?;
    let status = resp.status();
    let html = resp.text().await.map_err(|e| e.to_string())?;

    let link_re = Regex::new(r#"(?s)<a[^>]*class=['"]result-link['"][^>]*>(.*?)</a>"#).unwrap();
    let href_re = Regex::new(r#"href=['"]([^'"]+)['"]"#).unwrap();
    let snip_re = Regex::new(r#"(?s)class=['"]result-snippet['"][^>]*>(.*?)</td>"#).unwrap();

    let links: Vec<(String, String)> = link_re
        .captures_iter(&html)
        .filter_map(|c| {
            let whole = c.get(0)?.as_str();
            let href = href_re
                .captures(whole)
                .map(|h| h[1].to_string())
                .unwrap_or_default();
            if href.is_empty() {
                return None;
            }
            // DDG wraps real results in protocol-relative redirects:
            // //duckduckgo.com/l/?uddg=<encoded> — decode those; only bare
            // '/'-relative hrefs are site chrome. (Was: uddo-only check, so
            // every uddg result fell into the chrome bucket → search dead.)
            let url = if href.contains("uddg=") || href.contains("uddo=") {
                let d = decode_ddg(&href);
                if d.starts_with("http") {
                    d
                } else {
                    return None;
                }
            } else if href.starts_with('/') {
                return None; // site chrome links
            } else {
                href
            };
            Some((url, strip_tags(&c[1])))
        })
        .collect();
    let snippets: Vec<String> = snip_re
        .captures_iter(&html)
        .map(|c| {
            let s = strip_tags(&c[1]);
            s.chars().take(300).collect()
        })
        .collect();

    let items: Vec<SearchItem> = links
        .into_iter()
        .enumerate()
        .map(|(i, (url, title))| SearchItem {
            title,
            url,
            snippet: snippets.get(i).cloned().unwrap_or_default(),
        })
        .take(8)
        .collect();
    if items.is_empty() {
        // Name the real failure mode on the tape: 202/403/bot pages and
        // markup drift look identical ("empty") unless status is surfaced.
        let marker = if html.contains("result-link") { "links-present" } else { "no-markers" };
        return Err(format!("ddg-lite empty (http {}, {marker}, {}B)", status.as_u16(), html.len()));
    }
    Ok(items)
}

#[derive(Deserialize)]
struct WikiResp {
    query: Option<WikiQuery>,
}
#[derive(Deserialize)]
struct WikiQuery {
    search: Option<Vec<WikiHit>>,
}
#[derive(Deserialize)]
struct WikiHit {
    #[serde(default)]
    title: String,
    #[serde(default)]
    snippet: String,
}

async fn wiki_search(query: &str) -> Result<Vec<SearchItem>, String> {
    let raw: serde_json::Value = client()
        .map_err(|e| e.to_string())?
        .get("https://en.wikipedia.org/w/api.php")
        // Wikimedia throttles generic browser UAs; API policy wants a product UA.
        .header(
            "User-Agent",
            "TeachMeEverything/0.1 (educational learning app) reqwest",
        )
        .query(&[
            ("action", "query"),
            ("list", "search"),
            ("srsearch", query),
            ("srlimit", "8"),
            ("format", "json"),
        ])
        .send()
        .await
        .map_err(|e| e.to_string())?
        .json()
        .await
        .map_err(|e| e.to_string())?;
    // Surface API-level errors (bad request, throttle) instead of reporting
    // a silent-but-legal response as "empty".
    if let Some(err) = raw.get("error") {
        let code = err.get("code").and_then(|c| c.as_str()).unwrap_or("error");
        let info = err.get("info").and_then(|i| i.as_str()).unwrap_or("");
        return Err(format!("wikipedia api {code}: {info}"));
    }
    let resp: WikiResp =
        serde_json::from_value(raw).map_err(|e| format!("wikipedia parse: {e}"))?;

    let items: Vec<SearchItem> = resp
        .query
        .and_then(|q| q.search)
        .unwrap_or_default()
        .into_iter()
        .map(|h| {
            let enc = h.title.replace(' ', "_");
            SearchItem {
                title: h.title,
                url: format!(
                    "https://en.wikipedia.org/wiki/{}",
                    percent_encode_minimal(&enc)
                ),
                snippet: {
                    let s = strip_tags(&h.snippet);
                    s.chars().take(300).collect()
                },
            }
        })
        .collect();
    if items.is_empty() {
        return Err("wikipedia empty".into());
    }
    Ok(items)
}

fn percent_encode_minimal(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'_' | b'-' | b'.' | b'~' | b'(' | b')' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

#[tauri::command]
async fn web_search(query: String) -> Result<Vec<SearchItem>, String> {
    run_search(query).await
}

pub async fn run_search(query: String) -> Result<Vec<SearchItem>, String> {
    let q = query.trim();
    if q.is_empty() {
        return Err("missing q".into());
    }
    match ddg_lite_search(q).await {
        Ok(items) => Ok(items),
        Err(e1) => wiki_search(q)
            .await
            .map_err(|e2| format!("search failed: ddg:{e1} wiki:{e2}")),
    }
}

// ─── fetch_page ────────────────────────────────────────────────────────────

#[derive(Serialize)]
struct FetchedPage {
    url: String,
    title: String,
    text: String,
}

fn extract_text(html: &str) -> (String, String) {
    let title = Regex::new(r"(?s)<title[^>]*>(.*?)</title>")
        .unwrap()
        .captures(html)
        .map(|c| strip_tags(&c[1]))
        .unwrap_or_default();
    let mut cleaned = html.to_string();
    for pat in [
        r"(?s)<script\b.*?</script>",
        r"(?s)<style\b.*?</style>",
        r"(?s)<nav\b.*?</nav>",
        r"(?s)<footer\b.*?</footer>",
        r"(?s)<header\b.*?</header>",
        r"(?s)<aside\b.*?</aside>",
        r"(?s)<form\b.*?</form>",
        r"(?s)<noscript\b.*?</noscript>",
        r"(?s)<!--.*?-->",
    ] {
        if let Ok(re) = Regex::new(pat) {
            cleaned = re.replace_all(&cleaned, " ").to_string();
        }
    }
    let text = strip_tags(&cleaned);
    (title, text.chars().take(8000).collect())
}

/// Fetch one URL with the SSRF guard applied at every step: scheme check,
/// DNS resolve + public-IP validation + address pinning, manual redirect
/// hops (each re-validated), and a hard body-size cap. Redirects are NOT
/// delegated to reqwest's policy — a hop must pass the same gate as the
/// first request, or a 301 from a public page could smuggle the fetcher
/// inward.
async fn guarded_fetch(url_str: &str) -> Result<(String, String, String), String> {
    let mut url = reqwest::Url::parse(url_str).map_err(|_| "bad url".to_string())?;
    for _hop in 0..=MAX_REDIRECTS {
        if url.scheme() != "http" && url.scheme() != "https" {
            return Err("bad url: scheme not http(s)".into());
        }
        let host = url.host_str().ok_or("bad url: no host")?.to_string();
        let port = url.port_or_known_default().ok_or("bad url: no port")?;
        let addrs = resolve_public(&host, port).await?;
        // Pin the validated addresses so DNS cannot rebind between check
        // and connect. Ports in the URL always win (reqwest documents this).
        let sock_addrs: Vec<std::net::SocketAddr> = addrs
            .into_iter()
            .map(|ip| std::net::SocketAddr::new(ip, port))
            .collect();
        let client = reqwest::Client::builder()
            .user_agent(UA)
            .timeout(Duration::from_secs(20))
            .redirect(reqwest::redirect::Policy::none())
            .resolve_to_addrs(&host, &sock_addrs)
            .build()
            .map_err(|e| e.to_string())?;
        let resp = client
            .get(url.clone())
            .send()
            .await
            .map_err(|e| format!("fetch failed: {e}"))?;
        let status = resp.status();
        if status.is_redirection() {
            let Some(loc) = resp.headers().get("location").and_then(|v| v.to_str().ok()) else {
                return Err(format!("redirect with no location ({status})"));
            };
            let next = url
                .join(loc)
                .map_err(|_| format!("bad redirect target: {loc}"))?;
            url = next;
            continue;
        }
        let ct = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_lowercase();
        if !(ct.contains("html") || ct.contains("text") || ct.contains("xml") || ct.contains("json"))
        {
            return Err(format!("unsupported content-type: {ct}"));
        }
        // Cap the body: `Response::chunk()` (no stream feature needed) lets
        // us stop reading at MAX_FETCH_BYTES instead of pulling a
        // multi-gigabyte "text" response into memory. The extracted text is
        // truncated to 8000 chars anyway; the cap protects the process.
        let mut resp = resp;
        let mut body: Vec<u8> = Vec::new();
        let mut capped = false;
        while let Some(chunk) = resp.chunk().await.map_err(|e| e.to_string())? {
            body.extend_from_slice(&chunk);
            if body.len() > MAX_FETCH_BYTES {
                body.truncate(MAX_FETCH_BYTES);
                capped = true;
                break;
            }
        }
        let _ = capped; // truncation is silent; extract_text caps at 8000 chars regardless
        let body_str = String::from_utf8_lossy(&body).to_string();
        let (title, text) = extract_text(&body_str);
        return Ok((url.to_string(), title, text));
    }
    Err(format!("too many redirects (>{MAX_REDIRECTS})"))
}

#[tauri::command]
async fn fetch_page(url: String) -> Result<FetchedPage, String> {
    let (final_url, title, text) = guarded_fetch(&url).await?;
    Ok(FetchedPage {
        url: final_url,
        title,
        text,
    })
}

// ─── Encrypted secrets vault ───────────────────────────────────────────────
// NOT the OS keychain: classic Keychain ACL checks route through the security
// agent and can prompt or hang (observed in production: settings froze).
// Instead: a JSON map encrypted with XChaCha20-Poly1305 plus a separate
// random key file, both mode 0600, in the app data dir. No daemon, no ACL,
// nothing that can ever prompt. Threat model stated honestly: prevents
// plaintext secrets on disk; an attacker with your user-level file access is
// out of scope (they can read any app config anyway). Later release builds
// may re-offer the Data-Protection Keychain behind a Developer ID identity.

use chacha20poly1305::aead::{Aead, KeyInit};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use rand::RngCore;
use std::path::{Path, PathBuf};

type VaultMap = serde_json::Map<String, serde_json::Value>;

pub fn default_vault_dir() -> Result<PathBuf, String> {
    if let Ok(d) = std::env::var("TME_VAULT_DIR") {
        return Ok(d.into());
    }
    let home = std::env::var("HOME").map_err(|_| "cannot locate vault dir (no HOME)".to_string())?;
    Ok(Path::new(&home).join("Library/Application Support/com.teachmeeverything.desktop/secrets"))
}

fn load_map(dir: &Path) -> Result<VaultMap, String> {
    let vf = dir.join("vault.json.enc");
    if !vf.exists() {
        return Ok(VaultMap::new());
    }
    let key = std::fs::read(dir.join("vault.key")).map_err(|e| e.to_string())?;
    if key.len() != 32 {
        return Err("vault key has wrong length".into());
    }
    let blob = std::fs::read(&vf).map_err(|e| e.to_string())?;
    if blob.len() < 25 {
        return Err("vault file truncated".into());
    }
    let (nonce, ct) = blob.split_at(24);
    let pt = XChaCha20Poly1305::new_from_slice(&key)
        .map_err(|e| e.to_string())?
        .decrypt(XNonce::from_slice(nonce), ct.as_ref())
        .map_err(|_| "vault failed to decrypt (key file corrupted or replaced)".to_string())?;
    let v: serde_json::Value = serde_json::from_slice(&pt).map_err(|e| e.to_string())?;
    v.as_object().cloned().ok_or_else(|| "vault contents are not an object".into())
}

fn save_map(dir: &Path, map: &VaultMap) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let kf = dir.join("vault.key");
    if !kf.exists() {
        let mut key = vec![0u8; 32];
        rand::thread_rng().fill_bytes(&mut key);
        std::fs::write(&kf, &key).map_err(|e| e.to_string())?;
    }
    let key = std::fs::read(&kf).map_err(|e| e.to_string())?;
    let pt = serde_json::to_vec(map).map_err(|e| e.to_string())?;
    let mut nonce = [0u8; 24];
    rand::thread_rng().fill_bytes(&mut nonce);
    let ct = XChaCha20Poly1305::new_from_slice(&key)
        .map_err(|e| e.to_string())?
        .encrypt(XNonce::from_slice(&nonce), pt.as_ref())
        .map_err(|_| "vault encryption failed".to_string())?;
    let mut blob = nonce.to_vec();
    blob.extend_from_slice(&ct);
    let vf = dir.join("vault.json.enc");
    std::fs::write(&vf, blob).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&kf, std::fs::Permissions::from_mode(0o600)).ok();
        std::fs::set_permissions(&vf, std::fs::Permissions::from_mode(0o600)).ok();
    }
    Ok(())
}

pub fn vault_set(dir: &Path, key: &str, value: &str) -> Result<(), String> {
    let mut m = load_map(dir)?;
    m.insert(key.into(), value.into());
    save_map(dir, &m)
}

pub fn vault_get(dir: &Path, key: &str) -> Result<Option<String>, String> {
    Ok(load_map(dir)?
        .get(key)
        .and_then(|v| v.as_str())
        .map(String::from))
}

pub fn vault_del(dir: &Path, key: &str) -> Result<(), String> {
    let mut m = load_map(dir)?;
    if m.remove(key).is_some() {
        save_map(dir, &m)?;
    }
    Ok(())
}

// Plain wrappers so the self-test works without a running app.
pub fn sec_set(key: &str, value: &str) -> Result<(), String> {
    vault_set(&default_vault_dir()?, key, value)
}
pub fn sec_get(key: &str) -> Result<Option<String>, String> {
    vault_get(&default_vault_dir()?, key)
}
pub fn sec_del(key: &str) -> Result<(), String> {
    vault_del(&default_vault_dir()?, key)
}

/// CLI self-test (`--secrets-selftest`, stage via TME_SELFTEST env).
/// Run `create` with one build and `verify` with the next rebuild to prove
/// the vault is identity-independent — a rebuild can never re-lock it, which
/// is exactly what the old Keychain ACL could (and did) do.
pub fn secrets_selftest() -> i32 {
    let stage = std::env::var("TME_SELFTEST").unwrap_or_else(|_| "roundtrip".into());
    let key = "selftest.crossbuild";
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let outcome: Result<(), String> = (|| match stage.as_str() {
        "create" => {
            let val = format!("probe-{nanos}");
            sec_set(key, &val)?;
            println!("CREATED {val}");
            Ok(())
        }
        "verify" => match sec_get(key) {
            Ok(Some(v)) => {
                println!("READ {v}");
                sec_del(key)?;
                if v.starts_with("probe-") {
                    Ok(())
                } else {
                    Err(format!("unexpected value {v}"))
                }
            }
            Ok(None) => Err("vault entry missing — data dir wiped or key/vault file lost".into()),
            Err(e) => Err(e),
        },
        _ => {
            let val = format!("probe-{nanos}");
            sec_set(key, &val)?;
            let got = sec_get(key)?;
            sec_del(key)?;
            if got.as_deref() == Some(val.as_str()) {
                println!("ROUNDTRIP OK");
                Ok(())
            } else {
                Err(format!("mismatch: wrote {val}, read {got:?}"))
            }
        }
    })();
    match outcome {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("SELFTEST FAIL: {e}");
            2
        }
    }
}

// Vault file I/O stays on the blocking pool (slow-disk insurance) and the
// directory comes from Tauri's own path resolver so it tracks the bundle id.
fn app_vault_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("secrets"))
}

#[tauri::command]
async fn secret_set(app: tauri::AppHandle, key: String, value: String) -> Result<(), String> {
    let dir = app_vault_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || vault_set(&dir, &key, &value))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn secret_get(app: tauri::AppHandle, key: String) -> Result<Option<String>, String> {
    let dir = app_vault_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || vault_get(&dir, &key))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn secret_del(app: tauri::AppHandle, key: String) -> Result<(), String> {
    let dir = app_vault_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || vault_del(&dir, &key))
        .await
        .map_err(|e| e.to_string())?
}

// ─── trace tape ─────────────────────────────────────────────────────────────
//
// JSONL logs for debugging: `model-<date>.jsonl` (every model request/
// response, redacted at the source) and `ui-<date>.jsonl` (widget lifecycle,
// renderer errors, boot). Shared timestamp + session/turn ids on each line
// correlate a bad widget back to the model output that produced it.
// Oldest-first pruning keeps the directory under TME_TRACE_CAP_MB (default
// 100). File I/O stays on the blocking pool, like the vault.

fn app_traces_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("traces"))
}

fn trace_cap_bytes() -> u64 {
    std::env::var("TME_TRACE_CAP_MB")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(100)
        .saturating_mul(1 << 20)
}

/// UTC `YYYY-MM-DD` from unix seconds. Deliberately dumb: subtract whole
/// years/months from 1970 (≈60 iterations) — provably correct, no chrono.
fn is_leap(y: i64) -> bool {
    y % 4 == 0 && (y % 100 != 0 || y % 400 == 0)
}

fn utc_date(secs: u64) -> String {
    let mut days = (secs / 86400) as i64; // days since 1970-01-01
    let mut year: i64 = 1970;
    loop {
        let yd: i64 = if is_leap(year) { 366 } else { 365 };
        if days < yd {
            break;
        }
        days -= yd;
        year += 1;
    }
    let mdays: [i64; 12] = [
        31,
        if is_leap(year) { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    let mut month = 1usize;
    for md in mdays {
        if days < md {
            break;
        }
        days -= md;
        month += 1;
    }
    format!("{year:04}-{month:02}-{:02}", days + 1)
}

/// Delete whole `.jsonl` files, oldest mtime first, until the directory fits
/// under `cap_bytes`. `protect` (the file just appended to) is never deleted
/// — a single >cap day is a soft overflow, documented, not a data-loss bug.
fn prune_traces(
    dir: &std::path::Path,
    cap_bytes: u64,
    protect: &std::path::Path,
) -> std::io::Result<usize> {
    use std::fs;
    let mut files: Vec<(PathBuf, u64, std::time::SystemTime)> = Vec::new();
    for e in fs::read_dir(dir)? {
        let p = e?.path();
        if p == protect || p.extension().and_then(|x| x.to_str()) != Some("jsonl") {
            continue;
        }
        let md = fs::metadata(&p)?;
        if !md.is_file() {
            continue;
        }
        files.push((
            p,
            md.len(),
            md.modified().unwrap_or(std::time::SystemTime::UNIX_EPOCH),
        ));
    }
    let mut total = fs::metadata(protect).map(|m| m.len()).unwrap_or(0)
        + files.iter().map(|(_, s, _)| *s).sum::<u64>();
    files.sort_by_key(|(_, _, t)| *t);
    let mut removed = 0usize;
    for (p, s, _) in files {
        if total <= cap_bytes {
            break;
        }
        if fs::remove_file(&p).is_ok() {
            total -= s;
            removed += 1;
        }
    }
    Ok(removed)
}

fn trace_append_sync(dir: &std::path::Path, file: &str, lines: &str) -> Result<(), String> {
    use std::fs;
    use std::io::Write;
    if file != "model" && file != "ui" {
        return Err(format!("bad trace lane {file:?}"));
    }
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let path = dir.join(format!("{file}-{}.jsonl", utc_date(secs)));
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| e.to_string())?;
    f.write_all(lines.as_bytes()).map_err(|e| e.to_string())?;
    f.write_all(b"\n").map_err(|e| e.to_string())?;
    // Pruning failures must never surface as a logging error to the app.
    let _ = prune_traces(dir, trace_cap_bytes(), &path);
    Ok(())
}

#[tauri::command]
async fn trace_append(app: tauri::AppHandle, file: String, lines: String) -> Result<(), String> {
    let dir = app_traces_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || trace_append_sync(&dir, &file, &lines))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn trace_dir(app: tauri::AppHandle) -> Result<String, String> {
    let dir = app_traces_dir(&app)?;
    Ok(dir.display().to_string())
}

#[tauri::command]
async fn trace_reveal(app: tauri::AppHandle) -> Result<(), String> {
    let dir = app_traces_dir(&app)?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let opener = if cfg!(target_os = "macos") {
        "open"
    } else {
        "xdg-open"
    };
    std::process::Command::new(opener)
        .arg(&dir)
        .spawn()
        .map_err(|e| format!("{opener} failed: {e}"))?;
    Ok(())
}

// ─── entry ─────────────────────────────────────────────────────────────────

/// Menu items that must never take the whole menu (and app boot) down:
/// an unparseable label/accelerator skips the item, logs, moves on.
fn try_menu_item(
    app: &tauri::App,
    id: &str,
    text: &str,
) -> Option<tauri::menu::MenuItem<tauri::Wry>> {
    match tauri::menu::MenuItemBuilder::with_id(id, text).build(app) {
        Ok(m) => Some(m),
        Err(e) => {
            eprintln!("[menu] skipping item {text:?}: {e}");
            None
        }
    }
}

/// Item with a native key equivalent. WKWebView swallows Cmd+/Cmd- before
/// JS keydown ever fires (its reserved page-zoom keys), so a JS-only handler
/// cannot own these in the packaged app — the label promised ⌘+ while nothing
/// was bound. Native accelerator -> menu event -> font_cmd is the path that
/// actually works; bumpFont dedupes any double-fire from the JS fallback.
fn try_menu_item_acc(
    app: &tauri::App,
    id: &str,
    text: &str,
    accel: &str,
) -> Option<tauri::menu::MenuItem<tauri::Wry>> {
    let built = tauri::menu::MenuItemBuilder::with_id(id, text)
        .accelerator(accel)
        .build(app);
    match built {
        Ok(m) => Some(m),
        Err(e) => {
            eprintln!("[menu] accelerator {accel:?} failed for {text:?}: {e}; binding without it");
            try_menu_item(app, id, text)
        }
    }
}

/// Full menu bar (App/Edit/Window are required once we replace the default:
/// otherwise Edit loses Copy/Paste and macOS loses Quit). Font-size items
/// carry no native accelerator on purpose — menu clicks land as events and
/// the key equivalents are handled in JS (⌘/Ctrl +/-/0), which avoids both
/// muda accelerator-parsing roulette and double-counted keypresses.
fn build_app_menu(app: &tauri::App) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{MenuBuilder, PredefinedMenuItem, SubmenuBuilder};

    let (up_lbl, down_lbl, reset_lbl) = if cfg!(target_os = "macos") {
        ("Increase Font ⌘+", "Decrease Font ⌘−", "Reset Font ⌘0")
    } else {
        ("Increase Font Ctrl++", "Decrease Font Ctrl+-", "Reset Font Ctrl+0")
    };
    let up = try_menu_item_acc(app, "font_up", up_lbl, "CmdOrCtrl+Plus");
    // Bare Cmd+= (no Shift) is covered by the always-on JS keydown handler;
    // muda here has no hidden-item API, and bumpFont dedupes the overlap.
    let down = try_menu_item_acc(app, "font_down", down_lbl, "CmdOrCtrl+Minus");
    let reset = try_menu_item_acc(app, "font_reset", reset_lbl, "CmdOrCtrl+0");

    let mut view = SubmenuBuilder::new(app, "View");
    if let Some(i) = &up {
        view = view.item(i);
    }
    if let Some(i) = &down {
        view = view.item(i);
    }
    if let Some(i) = &reset {
        view = view.item(i);
    }
    let view = view.build()?;

    let edit = SubmenuBuilder::new(app, "Edit")
        .item(&PredefinedMenuItem::undo(app, None)?)
        .item(&PredefinedMenuItem::redo(app, None)?)
        .separator()
        .item(&PredefinedMenuItem::cut(app, None)?)
        .item(&PredefinedMenuItem::copy(app, None)?)
        .item(&PredefinedMenuItem::paste(app, None)?)
        .item(&PredefinedMenuItem::select_all(app, None)?)
        .build()?;

    let mut window = SubmenuBuilder::new(app, "Window")
        .item(&PredefinedMenuItem::minimize(app, None)?)
        .item(&PredefinedMenuItem::maximize(app, None)?);
    if cfg!(target_os = "macos") {
        window = window.item(&PredefinedMenuItem::fullscreen(app, None)?);
    }
    let window = window.build()?;

    let mut builder = MenuBuilder::new(app);
    #[cfg(target_os = "macos")]
    {
        let app_submenu = SubmenuBuilder::new(app, "Teach Me Everything")
            .item(&PredefinedMenuItem::about(app, None, None)?)
            .separator()
            .item(&PredefinedMenuItem::services(app, None)?)
            .separator()
            .item(&PredefinedMenuItem::hide(app, None)?)
            .item(&PredefinedMenuItem::hide_others(app, None)?)
            .item(&PredefinedMenuItem::show_all(app, None)?)
            .separator()
            .item(&PredefinedMenuItem::quit(app, None)?)
            .build()?;
        builder = builder.item(&app_submenu);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let file = SubmenuBuilder::new(app, "File")
            .item(&PredefinedMenuItem::close_window(app, None)?)
            .build()?;
        builder = builder.item(&file);
    }
    let menu = builder.item(&edit).item(&view).item(&window).build()?;
    Ok(menu)
}

// ── widget transport store ────────────────────────────────────
// Bounded stash of generated widget documents, keyed by id, served by the
// `widget:` URI scheme registered in run(). Insertion order is tracked so the
// oldest documents prune first (cap ~32 — each full lesson widget is a few KB).
static WIDGET_DOCS: std::sync::OnceLock<
    std::sync::Mutex<(std::collections::VecDeque<String>, std::collections::HashMap<String, String>)>,
> = std::sync::OnceLock::new();

fn widget_docs(
) -> &'static std::sync::Mutex<(std::collections::VecDeque<String>, std::collections::HashMap<String, String>)>
{
    WIDGET_DOCS.get_or_init(|| std::sync::Mutex::new((std::collections::VecDeque::new(), std::collections::HashMap::new())))
}

const WIDGET_DOC_CAP: usize = 32;

#[tauri::command]
fn widget_put(id: String, html: String) -> Result<usize, String> {
    if id.is_empty()
        || id.len() > 64
        || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("bad widget id".into());
    }
    let mut g = widget_docs().lock().map_err(|_| "poisoned".to_string())?;
    if !g.1.contains_key(&id) {
        g.0.push_back(id.clone());
    }
    let n = html.len();
    g.1.insert(id, html);
    while g.0.len() > WIDGET_DOC_CAP {
        if let Some(old) = g.0.pop_front() {
            g.1.remove(&old);
        }
    }
    Ok(n)
}

fn widget_take(uri_path: &str) -> Option<String> {
    let id = uri_path.trim_start_matches('/').trim_end_matches(".html");
    widget_docs().lock().ok().and_then(|g| g.1.get(id).cloned())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_http::init())
        // Widget transport: generated widget HTML is served from this process
        // over a dedicated `widget:` scheme. Rationale (trace-tape incident,
        // v0.1): inside the packaged macOS app, inline scripts in srcdoc/blob
        // child frames NEVER ran and real load events never fired — ~10/10
        // widgets failed identically — while byte-identical documents load and
        // report in every out-of-app WKWebView harness (wktest5-18: bare
        // WKWebView, tauri-scheme parents, CSP via meta and header, both
        // transports). Serving over a plain custom-scheme URL sidesteps every
        // srcdoc/blob special case (wry cancels URL-less navigations, per
        // wry-0.58 navigation.rs) and any CSP inheritance from the app page.
        // Isolation is unchanged: iframes keep sandbox="allow-scripts".
        .register_asynchronous_uri_scheme_protocol("widget", |_ctx, req, responder| {
            let path = req.uri().path().to_string();
            let resp = match widget_take(&path) {
                Some(html) => tauri::http::Response::builder()
                    .status(200)
                    .header("Content-Type", "text/html; charset=utf-8")
                    .header("Cache-Control", "no-store")
                    .body(html.into_bytes())
                    .expect("static builder cannot fail"),
                None => tauri::http::Response::builder()
                    .status(404)
                    .header("Content-Type", "text/plain")
                    .body(b"no such widget".to_vec())
                    .expect("static builder cannot fail"),
            };
            responder.respond(resp);
        })
        .on_menu_event(|app, event| {
            use tauri::Emitter;
            match event.id().as_ref() {
                "font_up" => {
                    let _ = app.emit("font_cmd", "up");
                }
                "font_down" => {
                    let _ = app.emit("font_cmd", "down");
                }
                "font_reset" => {
                    let _ = app.emit("font_cmd", "reset");
                }
                _ => {}
            }
        })
        .setup(|app| {
            match build_app_menu(app) {
                Ok(m) => {
                    if let Err(e) = app.set_menu(m) {
                        eprintln!("[menu] set_menu failed, keeping default: {e}");
                    }
                }
                Err(e) => eprintln!("[menu] custom menu failed, keeping default: {e}"),
            }
            #[cfg(debug_assertions)]
            {
                // Debug-only self-report so the dev loop can see what the
                // window actually loaded and whether the SPA booted — no
                // pixels, no accessibility tree, no TCC prompts.
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.eval(
                        "fetch('http://localhost:5199/__devlog',{method:'POST',body:JSON.stringify({tag:'eval',msg:'href='+location.href+' title='+document.title+' isTauri='+('__TAURI_INTERNALS__' in window)+' rootChildren='+(document.getElementById('root')?document.getElementById('root').childElementCount:-1),stack:null})})",
                    );
                    // Second report after the SPA has had time to boot.
                    let w2 = w.clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(std::time::Duration::from_millis(2500));
                        let _ = w2.eval(
                            "fetch('http://localhost:5199/__devlog',{method:'POST',body:JSON.stringify({tag:'eval2',msg:'href='+location.href+' rootChildren='+(document.getElementById('root')?document.getElementById('root').childElementCount:-1)+' bodyLen='+document.body.innerText.length,stack:null})})",
                        );
                    });
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            web_search,
            fetch_page,
            secret_set,
            secret_get,
            secret_del,
            trace_append,
            trace_dir,
            trace_reveal,
            widget_put
        ])
        .run(tauri::generate_context!())
        .expect("error while running Teach Me Everything");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn widget_transport_store_prune_and_serve() {
        for i in 0..(WIDGET_DOC_CAP + 8) {
            widget_put(format!("w{i}"), format!("<html>{i}</html>")).unwrap();
        }
        {
            let g = widget_docs().lock().unwrap();
            assert_eq!(g.1.len(), WIDGET_DOC_CAP, "bounded stash");
            assert!(g.1.contains_key(&format!("w{}", WIDGET_DOC_CAP + 7)), "newest kept");
            assert!(!g.1.contains_key("w0"), "oldest pruned");
        }
        assert_eq!(
            widget_take(&format!("/w{}.html", WIDGET_DOC_CAP + 7)).unwrap(),
            format!("<html>{}</html>", WIDGET_DOC_CAP + 7)
        );
        assert!(widget_take("/missing.html").is_none());
        assert!(widget_put("bad/id".into(), "x".into()).is_err());
        assert!(widget_put("".into(), "x".into()).is_err());
    }

    #[test]
    fn entity_and_tag_stripping() {
        assert_eq!(strip_tags("<b>Quantum &amp; stuff</b>  <i>x</i>"), "Quantum & stuff x");
        assert_eq!(decode_entities("a&#039;b&nbsp;c"), "a'b c");
    }

    #[test]
    fn ddg_uddo_roundtrip() {
        // build a uddo the way DDG does: xor 0x25, append 3 junk bytes, b64
        let url = "https://en.wikipedia.org/wiki/Pythagorean_theorem";
        let mut bytes: Vec<u8> = url.bytes().map(|b| b ^ 0x25).collect();
        bytes.extend_from_slice(b"xyz");
        let uddo = base64::engine::general_purpose::STANDARD.encode(&bytes);
        let href = format!("/l/?uddo={uddo}&rt=x&kd-1=a");
        assert_eq!(decode_ddg(&href), url);
        // percent-encoded plus signs survive too
        let href2 = format!("/l/?uddo={}", uddo.replace('+', "%2B"));
        assert_eq!(decode_ddg(&href2), url);
        // passthrough for direct hrefs / garbage
        assert_eq!(decode_ddg("https://example.com"), "https://example.com");
        assert_eq!(decode_ddg("/l/?uddo=%21%21"), "/l/?uddo=%21%21");
    }

    #[test]
    fn ddg_uddg_decode() {
        // The scheme DDG actually serves since ~2023 (and the reason search
        // went dead when only uddo was handled): protocol-relative redirect
        // with a plain percent-encoded uddg param.
        let href = "//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.cuemath.com%2Falgebra%2Fsolving%2Dlinear%2Dequations%2F&rut=30faa27d";
        assert_eq!(decode_ddg(href), "https://www.cuemath.com/algebra/solving-linear-equations/");
        // uddg wins over a garbage uddo in the same href
        let both = "/l/?uddg=https%3A%2F%2Fx.io%2Fa&uddo=!!";
        assert_eq!(decode_ddg(both), "https://x.io/a");
    }

    #[test]
    fn extract_text_basics() {
        let html = r#"<html><head><title>Hi &amp; bye</title><script>var a="<b>";</script></head>
        <body><nav>menu junk</nav><p>Hello&nbsp;<b>world</b></p><footer>links</footer></body></html>"#;
        let (title, text) = extract_text(html);
        assert_eq!(title, "Hi & bye");
        assert!(text.contains("Hello world"), "got: {text}");
        assert!(!text.contains("menu junk"));
        assert!(!text.contains("var a"));
    }

    #[test]
    fn percent_decode_basics() {
        assert_eq!(percent_decode("a%2Fb%20c"), "a/b c");
        assert_eq!(percent_decode("plain"), "plain");
    }

    #[test]
    fn utc_date_anchors() {
        assert_eq!(utc_date(0), "1970-01-01");
        assert_eq!(utc_date(86_400), "1970-01-02");
        assert_eq!(utc_date(1_582_934_400), "2020-02-29"); // leap day
        assert_eq!(utc_date(1_709_164_800), "2024-02-29"); // leap day again
        assert_eq!(utc_date(4_102_444_800), "2100-01-01"); // 2100 is NOT a leap year
        assert_eq!(utc_date(1_700_000_000), "2023-11-14");
    }

    #[test]
    fn prune_deletes_oldest_first_and_protects_current() {
        use std::fs::{self, File};
        use std::time::{Duration, UNIX_EPOCH};
        let dir = std::env::temp_dir().join(format!("tme-prune-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let mk = |name: &str, size: usize, age_secs: u64| {
            let p = dir.join(name);
            fs::write(&p, vec![b'x'; size]).unwrap();
            // distinct explicit mtimes: epoch + age offset ordering
            let t = UNIX_EPOCH + Duration::from_secs(1_000_000 + age_secs);
            File::options()
                .write(true)
                .open(&p)
                .unwrap()
                .set_times(std::fs::FileTimes::new().set_modified(t))
                .unwrap();
            p
        };
        let oldest = mk("model-2020-01-01.jsonl", 100, 0);
        let newer = mk("model-2020-01-02.jsonl", 100, 500);
        let note = mk("notes.txt", 999, 0); // non-jsonl: never touched
        let current = mk("model-2026-11-29.jsonl", 50, 9999);

        // 250 total <= 250 cap: nothing goes
        assert_eq!(prune_traces(&dir, 250, &current).unwrap(), 0);
        assert!(oldest.exists() && newer.exists());

        // cap 200 < 250 total: oldest (model-2020-01-01) dies first, current survives
        assert_eq!(prune_traces(&dir, 200, &current).unwrap(), 1);
        assert!(!oldest.exists(), "oldest jsonl should be pruned");
        assert!(newer.exists());
        assert!(current.exists());

        // cap 10 < everything: newer dies too; current + non-jsonl never do
        assert_eq!(prune_traces(&dir, 10, &current).unwrap(), 1);
        assert!(!newer.exists());
        assert!(current.exists());
        assert!(note.exists(), "non-jsonl files are out of scope");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn trace_append_writes_lanes_and_rejects_unknown() {
        use std::fs;
        let dir = std::env::temp_dir().join(format!("tme-trace-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);

        trace_append_sync(&dir, "model", "{\"a\":1}\n{\"b\":2}").unwrap();
        trace_append_sync(&dir, "ui", "{\"ev\":\"boot\"}").unwrap();
        assert!(trace_append_sync(&dir, "etc", "x").is_err(), "only model|ui lanes");

        let secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let f = dir.join(format!("model-{}.jsonl", utc_date(secs)));
        let body = fs::read_to_string(&f).unwrap();
        assert_eq!(body.matches('\n').count(), 2, "two lines, each newline-terminated");
        assert!(body.starts_with("{\"a\":1}"));
        assert!(dir.join(format!("ui-{}.jsonl", utc_date(secs))).exists());

        let _ = fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod net_probe_tests {
    use super::*;
    #[tokio::test]
    #[ignore]
    async fn probe_search_engines_live() {
        let q = "solving linear equations";
        match ddg_lite_search(q).await {
            Ok(v) => println!("ddg ok {} items; first={:?}", v.len(), v.first().map(|x| (&x.title, &x.url))),
            Err(e) => println!("ddg ERR: {e}"),
        }
        match wiki_search(q).await {
            Ok(v) => println!("wiki ok {} items; first={:?}", v.len(), v.first().map(|x| &x.title)),
            Err(e) => println!("wiki ERR: {e}"),
        }
    }
}
