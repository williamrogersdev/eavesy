#!/usr/bin/env bash
# Starts the built .deb and AppImage on a screen nobody sees, each with its own
# empty home, and checks that the page ran and the capture engine starts.
# Needs xvfb and dbus (apt install xvfb dbus-x11).
set -euo pipefail

BUNDLE="$(cd "$(dirname "$0")/.." && pwd)/src-tauri/target/release/bundle"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

if ! command -v xvfb-run >/dev/null || ! command -v dbus-run-session >/dev/null; then
  if [[ "${CI:-}" != "true" ]]; then
    echo "Install them first: sudo apt install xvfb dbus-x11" >&2
    exit 1
  fi
  sudo apt-get install -y --no-install-recommends xvfb dbus-x11
fi

start() {
  local name="$1" program="$2" home="$WORK/$1-home" log="$WORK/$1.log"
  mkdir -p "$home"
  echo "▸ Starting the $name"
  env -u WAYLAND_DISPLAY -u XDG_DATA_HOME -u XDG_CONFIG_HOME HOME="$home" EAVESY_NO_TELEMETRY=1 APPIMAGE_EXTRACT_AND_RUN=1 \
    timeout --kill-after=5 60 xvfb-run -a dbus-run-session -- "$program" >"$log" 2>&1 &
  local pid=$! second
  for second in $(seq 1 55); do
    sleep 1
    if grep -rqs "web view is running" "$log" "$home/.local/share"; then
      echo "  its page ran after $second s"
      kill "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
      return 0
    fi
    kill -0 "$pid" 2>/dev/null || break
  done
  kill "$pid" 2>/dev/null || true
  echo "The $name didn't start:" >&2
  tail -60 "$log" >&2
  return 1
}

DEB="$(ls "$BUNDLE"/deb/*.deb)"
dpkg-deb --info "$DEB"
dpkg-deb -x "$DEB" "$WORK/deb"
"$WORK/deb/usr/bin/eavesy-capture" --preflight
start deb "$WORK/deb/usr/bin/eavesy"

if APPIMAGE="$(ls "$BUNDLE"/appimage/*.AppImage 2>/dev/null)"; then
  chmod +x "$APPIMAGE"
  start AppImage "$APPIMAGE"
fi
