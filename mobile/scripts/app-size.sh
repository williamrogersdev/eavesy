#!/bin/bash
# Prints the size of a built Eavesy.app and warns when it passes the budget in
# docs/plans/mobile.md. Usage: app-size.sh path/to/Eavesy.app
set -euo pipefail

app="${1:?usage: app-size.sh path/to/Eavesy.app}"
budget_kb=$((10 * 1024))

[ -d "$app" ] || { echo "no app at $app" >&2; exit 1; }

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
zip="$tmp/Eavesy.zip"
(cd "$(dirname "$app")" && zip -qry "$zip" "$(basename "$app")")

on_disk_kb=$(du -sk "$app" | cut -f1)
zipped_kb=$(( ($(stat -f%z "$zip") + 1023) / 1024 ))
# The executable's name comes from the app, so a rename doesn't break the report.
binary="$app/$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$app/Info.plist" 2>/dev/null || true)"
if [ -f "$binary" ]; then binary_kb=$(( ($(stat -f%z "$binary") + 1023) / 1024 )); else binary_kb="unknown"; fi

echo "### Eavesy for iPhone: app size"
echo
echo "| | KB |"
echo "|---|---:|"
echo "| Compressed (about what is downloaded) | $zipped_kb |"
echo "| On disk | $on_disk_kb |"
echo "| Main binary | $binary_kb |"
echo "| Budget, compressed | $budget_kb |"

if [ "$zipped_kb" -gt "$budget_kb" ]; then
  echo
  echo "::warning title=App size::Eavesy.app is ${zipped_kb} KB compressed, over the ${budget_kb} KB budget."
fi
