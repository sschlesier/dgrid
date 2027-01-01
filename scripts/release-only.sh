#!/usr/bin/env bash
# Prints "true" when the changes between two commits are release-only: the changelog,
# and version fields in the files a version bump touches. Otherwise prints "false".
#
# Usage: scripts/release-only.sh <base> <head>
set -euo pipefail

base=$1
head=$2

no() {
  echo false
  exit 0
}

# same_json <file> <jq filter>: the file matches at both commits once the filter is applied
same_json() {
  local before after
  before=$(git show "$base:$1" | jq -S "$2") || return 1
  after=$(git show "$head:$1" | jq -S "$2") || return 1
  [[ "$before" == "$after" ]]
}

without_cargo_version() {
  git show "$1:src-tauri/Cargo.toml" | sed '/^\[package\]/,/^\[/{/^version = /d;}'
}

version_at() {
  git show "$1:package.json" | jq -r .version
}

files=$(git diff --name-only "$base" "$head")
[[ -n "$files" ]] || no

while IFS= read -r file; do
  case "$file" in
    CHANGES.md) ;;
    package.json | src-tauri/tauri.conf.json)
      same_json "$file" 'del(.version)' || no
      ;;
    package-lock.json)
      same_json "$file" 'del(.version, .packages[""].version)' || no
      ;;
    src-tauri/Cargo.toml)
      [[ "$(without_cargo_version "$base")" == "$(without_cargo_version "$head")" ]] || no
      ;;
    # A version bump regenerates Cargo.lock, so its crate versions can move with it.
    src-tauri/Cargo.lock)
      [[ "$(version_at "$base")" != "$(version_at "$head")" ]] || no
      ;;
    *) no ;;
  esac
done <<<"$files"

echo true
