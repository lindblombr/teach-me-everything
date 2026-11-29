//! Real secret-store roundtrip (macOS Keychain / Windows Credential Manager /
//! libsecret). Kept as an ignored-by-default integration test: run with
//!   cargo test --test secrets_roundtrip -- --ignored
//! because it touches the user's actual secret store.

#[test]
#[ignore]
fn keychain_roundtrip() {
    let key = "it.roundtrip.probe";
    let val = "tme-test-value-".to_string() + &std::process::id().to_string();

    tme_desktop_lib::sec_set(key, &val).expect("sec_set failed");
    let got = tme_desktop_lib::sec_get(key).expect("sec_get failed");
    assert_eq!(got.as_deref(), Some(val.as_str()), "value read back mismatch");

    tme_desktop_lib::sec_del(key).expect("sec_del failed");
    let gone = tme_desktop_lib::sec_get(key).expect("sec_get after del failed");
    assert_eq!(gone, None, "entry should be gone after delete");
}
