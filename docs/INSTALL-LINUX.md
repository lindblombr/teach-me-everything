# Installing on Linux

**Verified on real hardware** (Fedora 44 Workstation, x86_64, AMD Navi):
`linux-install.sh` ran end-to-end (deps → rustup → npm ci → 325-crate Rust
compile → bundles), `dnf` accepted and installed the produced `.rpm`
(dependency metadata resolves), and the AppImage booted the full
WebKitGTK web process against host libs with zero errors.

Two ready-made paths. Both produce the same app as macOS (Tauri v2, WebKitGTK).

## A. One command (build + install on your machine)

Requires network access and `sudo`. Supports apt (Debian/Ubuntu), dnf (Fedora),
pacman (Arch); other distros get a printed manual path.

```sh
git clone <repo-url> teach-me-everything
cd teach-me-everything
./scripts/linux-install.sh
```

The script installs system deps (webkit2gtk-4.1, gtk3, …), ensures Node ≥ 20
(NodeSource on apt) and Rust (rustup), runs `npm ci && npx tauri build`, then
installs the artifact: `.deb` via apt, `.rpm` via dnf, or AppImage into
`~/.local/bin` with a `.desktop` entry. First Rust compile takes several
minutes; later runs are incremental.

## B. Prebuilt packages from CI (no toolchain needed)

`.github/workflows/build.yml` builds on `ubuntu-22.04` for every `v*` tag
(and via *Run workflow* on demand). Download the `tme-linux` artifact:

| File                     | Install                                              |
| ------------------------ | ---------------------------------------------------- |
| `teach-me-everything*.deb`   | `sudo apt install ./teach-me-everything*.deb`    |
| `teach-me-everything*.rpm`   | `sudo dnf install ./teach-me-everything*.rpm`    |
| `Teach\ Me\ Everything*.AppImage` | `chmod +x` then run                        |

Packages are **unsigned** (personal build). AppImage/FUSE: on distros without
FUSE (e.g. some container images) run with `--appimage-extract-and-run`.

## Runtime requirements (what the .deb/.rpm depend on)

`libwebkit2gtk-4.1-0`, `libgtk-3-0`, `libayatana-appindicator3-1`, `librsvg2-2`
(rpm names: `webkit2gtk4.1`, `gtk3`, `libappindicator-gtk3`, `librsvg2`).

## First run

Open **Settings**, save your model endpoint + API key. Keys go to an
app-local encrypted vault (`~/.local/share/com.teachmeeverything.desktop/secrets/`,
`0600`, XChaCha20-Poly1305) — no plaintext on disk, no OS keychain prompts.

## Font size

`Ctrl++` / `Ctrl+-` / `Ctrl+0` (macOS: `⌘+ / ⌘− / ⌘0`), or the **View** menu.
Scales the whole UI including embedded widgets; persists across launches.
