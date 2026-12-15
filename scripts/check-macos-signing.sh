#!/usr/bin/env bash
# Fail unless a DMG and the DGrid.app inside it are signed with a Developer ID
# Application certificate, notarized and stapled.
#
# Usage: scripts/check-macos-signing.sh <path-to-dmg>
set -euo pipefail

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

[[ $# -eq 1 ]] || fail "usage: $0 <path-to-dmg>"
dmg="$1"
[[ -f "$dmg" ]] || fail "no such file: $dmg"

mount_dir="$(mktemp -d)"
cleanup() {
  hdiutil detach "$mount_dir" -quiet 2>/dev/null || true
  rmdir "$mount_dir" 2>/dev/null || true
}
trap cleanup EXIT

# check_signed <path> <label> <spctl assessment args...>
check_signed() {
  local path="$1" label="$2" details assessment
  shift 2

  codesign --verify --deep --strict "$path" || fail "$label: signature is missing or invalid"

  details="$(codesign -dvv "$path" 2>&1)"
  [[ "$details" == *"Authority=Developer ID Application:"* ]] ||
    fail "$label: not signed with a Developer ID Application certificate"

  xcrun stapler validate "$path" || fail "$label: no stapled notarization ticket"

  assessment="$(spctl --assess -vv "$@" "$path" 2>&1)" ||
    fail "$label: rejected by Gatekeeper: $assessment"
  [[ "$assessment" == *"source=Notarized Developer ID"* ]] ||
    fail "$label: not notarized: $assessment"
}

check_signed "$dmg" "DMG" --type open --context context:primary-signature

hdiutil attach "$dmg" -nobrowse -readonly -quiet -mountpoint "$mount_dir" ||
  fail "could not mount $dmg"
app="$mount_dir/DGrid.app"
[[ -d "$app" ]] || fail "DGrid.app is not in the DMG"

check_signed "$app" "DGrid.app" --type execute

app_details="$(codesign -dvv "$app" 2>&1)"
[[ "$app_details" =~ flags=0x[0-9a-f]+\([a-z,-]*runtime ]] ||
  fail "DGrid.app: hardened runtime is not enabled"

echo "OK: $dmg is signed, notarized and stapled"
