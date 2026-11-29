use base64::Engine;
use regex::Regex;
use serde::Deserialize;
use serde::Serialize;
use std::time::Duration;
use tauri::Manager;

const UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";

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
    let up = try_menu_item(app, "font_up", up_lbl);
    let down = try_menu_item(app, "font_down", down_lbl);
    let reset = try_menu_item(app, "font_reset", reset_lbl);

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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_http::init())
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
