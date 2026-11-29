//! Live-network smoke for the native search command (DuckDuckGo Lite → Wikipedia).
//! Not `#[ignore]`d: it's the proof that `web_search` works without the sidecar.

#[tokio::test]
async fn native_web_search_returns_results() {
    let items = tme_desktop_lib::run_search("pythagorean theorem".into())
        .await
        .expect("web_search failed");
    assert!(!items.is_empty(), "no results");
    let joined = items
        .iter()
        .map(|i| format!("{} {}", i.title, i.url))
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    assert!(joined.contains("pythagor"), "unexpected results: {joined}");
    assert!(
        items.iter().all(|i| i.url.starts_with("http")),
        "bad urls"
    );
    println!("{} results, first: {:?}", items.len(), items[0].url);
}
