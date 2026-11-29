#!/usr/bin/env bash
# Teach Me Everything — one-shot Linux build & install.
#
#   git clone <repo> && cd teach-me-everything && ./scripts/linux-install.sh
#
# Installs system deps for your distro family (apt / dnf / pacman), ensures
# a recent Node + Rust toolchain, builds the Tauri bundle, and installs the
# resulting package. Bundles produced: .deb + AppImage on apt systems,
# .rpm + AppImage on dnf systems, AppImage elsewhere.
#
# Needs sudo for system packages; re-run is safe (idempotent checks).
set -euo pipefail
cd "$(dirname "$0")/.."

NODE_MIN=20
say() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
need_sudo() { if [ "$(id -u)" -ne 0 ]; then sudo -E "$@"; else "$@"; fi }

# ── 1. distro family ───────────────────────────────────────────────────────
PKG=""
if command -v apt-get >/dev/null 2>&1; then PKG=apt
elif command -v dnf >/dev/null 2>&1; then PKG=dnf
elif command -v pacman >/dev/null 2>&1; then PKG=pacman
fi
[ -n "$PKG" ] || { echo "Unsupported distro (need apt, dnf, or pacman). Install Node>=20 + Rust + webkit2gtk-4.1 + gtk3 manually, then: npm ci && npx tauri build"; exit 1; }
say "Distro package manager: $PKG"

# ── 2. system dependencies ─────────────────────────────────────────────────
TAME_DEPS='curl wget file ca-certificates pkg-config build-essential libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev patchelf libssl-dev'
case "$PKG" in
  apt)
    say "apt: updating index (sudo)"
    need_sudo apt-get update -qq
    # Tauri's own build deps via apt build-dep when the source package exists
    need_sudo apt-get install -y -qq $TAME_DEPS || true
    ;;
  dnf)
    say "dnf: installing build deps (sudo)"
    need_sudo dnf install -y gcc gcc-c++ make pkgconf-pkg-config findutils file \
      webkit2gtk4.1-devel gtk3-devel libappindicator-gtk3-devel librsvg2-devel \
      patchelf openssl-devel curl wget rpm-build
    ;;
  pacman)
    say "pacman: installing build deps (sudo)"
    need_sudo pacman -Sy --needed --noconfirm \
      base-devel pkgconf webkit2gtk-4.1 gtk3 libappindicator-gtk3 librsvg \
      patchelf openssl curl wget
    ;;
esac

# ── 3. Node >= 20 (Vite 7 requirement) ─────────────────────────────────────
node_ok() {
  command -v node >/dev/null 2>&1 || return 1
  local major; major="$(node -v | sed 's/^v//;s/\..*//')"
  [ "$major" -ge "$NODE_MIN" ]
}
if ! node_ok; then
  say "Node >= $NODE_MIN not found — installing Node 22"
  case "$PKG" in
    apt)
      need_sudo bash -c 'curl -fsSL https://deb.nodesource.com/setup_22.x | bash -'
      need_sudo apt-get install -y -qq nodejs
      ;;
    dnf)  need_sudo dnf install -y nodejs npm ;;   # Fedora 40+ ships Node 22
    pacman) need_sudo pacman -Sy --needed --noconfirm nodejs npm ;;
  esac
fi
node_ok || { echo "Node >= $NODE_MIN still missing — install it manually and re-run."; exit 1; }
say "node $(node -v) / npm $(npm -v)"

# ── 4. Rust (rustup, minimal profile) ──────────────────────────────────────
if ! command -v cargo >/dev/null 2>&1; then
  say "Installing Rust via rustup"
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal
fi
[ -f "$HOME/.cargo/env" ] && . "$HOME/.cargo/env" || true
say "cargo $(cargo --version)"

# ── 5. build ───────────────────────────────────────────────────────────────
say "npm ci"
npm ci --no-audit --no-fund
case "$PKG" in
  apt) BUNDLES="deb,appimage" ;;
  dnf) BUNDLES="rpm,appimage" ;;
  *)   BUNDLES="appimage" ;;
esac
say "npx tauri build --bundles $BUNDLES (first run compiles Rust — minutes)"
npx tauri build --bundles "$BUNDLES"

# ── 6. install the artifact ────────────────────────────────────────────────
OUT=src-tauri/target/release/bundle
say "Artifacts:"; find "$OUT" -type f \( -name '*.deb' -o -name '*.rpm' -o -name '*.AppImage' \) -exec ls -lh {} +

DEB=$(find "$OUT/deb" -name '*.deb' 2>/dev/null | head -1 || true)
RPM=$(find "$OUT/rpm" -name '*.rpm' 2>/dev/null | head -1 || true)
APP=$(find "$OUT/appimage" -name '*.AppImage' 2>/dev/null | head -1 || true)

if [ -n "$DEB" ]; then
  say "Installing $DEB (sudo)"
  need_sudo apt-get install -y -qq "$DEB" 2>/dev/null || need_sudo dpkg -i "$DEB"
elif [ -n "$RPM" ]; then
  say "Installing $RPM (sudo)"
  need_sudo dnf install -y "$RPM"
elif [ -n "$APP" ]; then
  say "No system package path — installing AppImage to ~/.local/bin"
  mkdir -p "$HOME/.local/bin"
  install -m 0755 "$APP" "$HOME/.local/bin/teach-me-everything"
  mkdir -p "$HOME/.local/share/applications"
  cat > "$HOME/.local/share/applications/teach-me-everything.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Teach Me Everything
Exec=$HOME/.local/bin/teach-me-everything
Icon=teach-me-everything
Categories=Education;
EOF
  echo "Launch via app menu or ~/.local/bin/teach-me-everything"
fi

say "Done. Launch 'Teach Me Everything' from your app menu."
echo "First run: open Settings and save your model endpoint/API key (stored in an encrypted app-local vault)."
