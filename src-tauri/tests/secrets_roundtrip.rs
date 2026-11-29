//! Round-trip against the REAL encrypted vault, in a temp dir. No OS secret
//! store involved — this now runs as a normal (non-ignored) test.

use std::path::Path;

#[test]
fn vault_roundtrip() {
    let dir = std::env::temp_dir().join(format!("tme-vault-it-{}", std::process::id()));
    let d = Path::new(&dir);

    tme_desktop_lib::vault_set(d, "it.probe", "v1").unwrap();
    assert_eq!(tme_desktop_lib::vault_get(d, "it.probe").unwrap().as_deref(), Some("v1"));
    tme_desktop_lib::vault_set(d, "it.probe", "v2").unwrap();
    assert_eq!(tme_desktop_lib::vault_get(d, "it.probe").unwrap().as_deref(), Some("v2"));

    // stored encrypted and locked down
    let blob = std::fs::read(d.join("vault.json.enc")).unwrap();
    assert!(!String::from_utf8_lossy(&blob).contains("v2"), "plaintext leaked into vault file");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(d.join("vault.key")).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "key file must be owner-only");
    }

    tme_desktop_lib::vault_del(d, "it.probe").unwrap();
    assert_eq!(tme_desktop_lib::vault_get(d, "it.probe").unwrap(), None);
    let _ = std::fs::remove_dir_all(&dir);
}
