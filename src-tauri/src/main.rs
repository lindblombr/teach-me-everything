#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if std::env::args().any(|a| a == "--secrets-selftest") {
        std::process::exit(tme_desktop_lib::secrets_selftest());
    }
    tme_desktop_lib::run()
}
