#!/usr/bin/env bash
# One-time setup: stable self-signed code-signing identity for Teach Me
# Everything dev builds. The Keychain ACL ties stored secrets to the signing
# CERTIFICATE, not the binary — so with a stable identity, rebuilds never
# trigger "app wants to use your confidential information" prompts or freezes.
#
# Notarized distribution still requires a real Apple Developer ID — this is
# strictly for local dev builds.
set -euo pipefail

CN="Teach Me Everything Dev"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

security find-certificate -c "$CN" >/dev/null 2>&1 && {
  echo "identity '$CN' already present in the keychain — nothing to do"; exit 0; }

# 10-year self-signed cert with the codeSigning EKU.
openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout "$TMP/key.pem" -out "$TMP/cert.pem" -days 3650 \
  -subj "/CN=$CN" \
  -addext "basicConstraints=critical,CA:FALSE" \
  -addext "keyUsage=critical,digitalSignature" \
  -addext "extendedKeyUsage=codeSigning"

PASS=$(openssl rand -hex 24)
openssl pkcs12 -export -inkey "$TMP/key.pem" -in "$TMP/cert.pem" \
  -name "$CN" -out "$TMP/identity.p12" -passout "pass:$PASS"

# -T codesign: private-key ACL grants /usr/bin/codesign without prompting.
security import "$TMP/identity.p12" -k ~/Library/Keychains/login.keychain-db \
  -P "$PASS" -T /usr/bin/codesign

echo "installed identity:"
security find-identity -p codesigning | grep "$CN"
