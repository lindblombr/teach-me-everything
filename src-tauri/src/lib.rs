use base64::Engine;
use regex::Regex;
use serde::Deserialize;
use serde::Serialize;
use std::time::Duration;

const UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";
const KEYCHAIN_SERVICE: &str = "com.teachmeeverything.desktop";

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

/// DDG lite wraps result URLs in /l/?uddo=<xor'd base64>. Mirror the JS decoder.
fn decode_ddg(href: &str) -> String {
    let original = href.to_string();
    let query = match href.split_once('?') {
        Some((_, q)) => q,
        None => return original,
    };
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
            let url = if href.contains("uddo=") {
                decode_ddg(&href)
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
        return Err("ddg-lite empty".into());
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
    let resp: WikiResp = client()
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

#[tauri::command]
async fn fetch_page(url: String) -> Result<FetchedPage, String> {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("bad url".into());
    }
    let resp = client()
        .map_err(|e| e.to_string())?
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("fetch failed: {e}"))?;
    let ct = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_lowercase();
    if !(ct.contains("html") || ct.contains("text") || ct.contains("xml") || ct.contains("json")) {
        return Err(format!("unsupported content-type: {ct}"));
    }
    let body = resp.text().await.map_err(|e| e.to_string())?;
    let (title, text) = extract_text(&body);
    Ok(FetchedPage { url, title, text })
}

// ─── Keychain-backed secrets ───────────────────────────────────────────────
// Impl functions are plain so they are testable without a running app; the
// #[tauri::command] wrappers below are the IPC surface.

pub fn sec_set(key: &str, value: &str) -> Result<(), String> {
    let entry = keyring::Entry::new(KEYCHAIN_SERVICE, key).map_err(|e| e.to_string())?;
    entry.set_password(value).map_err(|e| e.to_string())
}

pub fn sec_get(key: &str) -> Result<Option<String>, String> {
    let entry = keyring::Entry::new(KEYCHAIN_SERVICE, key).map_err(|e| e.to_string())?;
    match entry.get_password() {
        Ok(v) => Ok(Some(v)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

pub fn sec_del(key: &str) -> Result<(), String> {
    let entry = keyring::Entry::new(KEYCHAIN_SERVICE, key).map_err(|e| e.to_string())?;
    match entry.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

/// CLI self-test (`--secrets-selftest`, stage via TME_SELFTEST env).
/// Run `create` with one build and `verify` with the next rebuild to prove
/// the signing identity (and therefore the Keychain ACL) is stable across
/// builds — a broken identity shows up as a hang/prompt or NoEntry here.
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
            Ok(None) => Err("NoEntry — ACL/identity broke across builds".into()),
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

#[tauri::command]
async fn secret_set(key: String, value: String) -> Result<(), String> {
    // NEVER on the main thread: a keychain ACL check can block on the security
    // agent, and a blocked main thread = frozen UI.
    tauri::async_runtime::spawn_blocking(move || sec_set(&key, &value))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn secret_get(key: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || sec_get(&key))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn secret_del(key: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || sec_del(&key))
        .await
        .map_err(|e| e.to_string())?
}

// ─── entry ─────────────────────────────────────────────────────────────────

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_http::init())
        .invoke_handler(tauri::generate_handler![
            web_search,
            fetch_page,
            secret_set,
            secret_get,
            secret_del
        ])
        .run(tauri::generate_context!())
        .expect("error while running Teach Me Everything");
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
// build probe 073055000
