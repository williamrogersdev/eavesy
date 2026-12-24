#!/usr/bin/env bash
set -euo pipefail

if [[ "$#" -ne 2 ]]; then
  echo "Usage: $0 <package> <package.sig>" >&2
  exit 2
fi

DESKTOP="$(cd "$(dirname "$0")/.." && pwd)"
ARCHIVE="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
SIGNATURE="$(cd "$(dirname "$2")" && pwd)/$(basename "$2")"

if [[ ! -s "$ARCHIVE" || ! -s "$SIGNATURE" ]]; then
  echo "Updater package or signature is missing or empty." >&2
  exit 1
fi

CARGO_BIN="$(command -v cargo || true)"
if [[ -z "$CARGO_BIN" && -x "$HOME/.cargo/bin/cargo" ]]; then
  CARGO_BIN="$HOME/.cargo/bin/cargo"
fi
if [[ -z "$CARGO_BIN" ]]; then
  echo "cargo was not found; install Rust or source \"\$HOME/.cargo/env\"" >&2
  exit 1
fi

"$CARGO_BIN" run --release --quiet --locked --manifest-path "$DESKTOP/verify-updater/Cargo.toml" -- \
  "$ARCHIVE" "$SIGNATURE" "$DESKTOP/src-tauri/tauri.conf.json"
