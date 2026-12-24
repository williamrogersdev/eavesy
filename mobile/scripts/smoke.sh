#!/bin/bash
# Runs the app end to end on an iPhone simulator against a stand-in for the
# account (EavesyUITests): the check a release has to pass in place of trying
# the build on a phone. It also writes the App Store screenshots.
#
#   smoke.sh                 run the check
#   smoke.sh <folder>        the same, and write the screenshots there
#
# SIMULATOR names the simulator (default "Eavesy smoke", an iPhone 17 Pro Max
# made on first use: the 6.9-inch size the App Store asks for). OUT is where
# the build and the test result go (default mobile/build).
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
out="${OUT:-$root/build}"
name="${SIMULATOR:-Eavesy smoke}"
shots="${1:-}"
mkdir -p "$out"

udid="$(xcrun simctl list devices available | sed -nE "s/^ +$name \(([0-9A-F-]{36})\).*/\1/p" | head -1)"
if [ -z "$udid" ]; then
  # The newest Pro Max the installed simulators can run (the list isn't in order).
  for type in $(xcrun simctl list devicetypes | sed -nE 's/^iPhone ([0-9]+) Pro Max \((.*)\)$/\1 \2/p' | sort -rn | cut -d' ' -f2); do
    udid="$(xcrun simctl create "$name" "$type" 2>/dev/null)" && break
  done
  [ -n "$udid" ] || { echo "No iPhone Pro Max simulator can be made with the installed runtimes." >&2; exit 1; }
fi
# A new simulator takes minutes to boot for the first time, so it boots while the
# app builds. An error here (already booted, say) is settled by bootstatus below.
xcrun simctl boot "$udid" >/dev/null 2>&1 || true
trap 'xcrun simctl shutdown "$udid" >/dev/null 2>&1 || true' EXIT

run=()
if command -v mulchie >/dev/null 2>&1; then run=(mulchie run --label "eavesy: iOS smoke" --); fi
env=()
if [ -n "$shots" ]; then
  mkdir -p "$shots"
  shots="$(cd "$shots" && pwd)"
  rm -f "$shots"/*.png
  env=(TEST_RUNNER_SCREENSHOTS_DIR="$shots")
fi

smoke=(-project "$root/Eavesy.xcodeproj" -scheme Eavesy -destination "id=$udid"
  -derivedDataPath "$out/DerivedData" -only-testing:EavesyUITests)
${run[@]+"${run[@]}"} xcodebuild build-for-testing "${smoke[@]}"

xcrun simctl bootstatus "$udid" -b >/dev/null
# A clean start every time: no account or library left from the last run.
xcrun simctl uninstall "$udid" com.eavesy.mobile >/dev/null 2>&1 || true
xcrun simctl status_bar "$udid" override --time "9:41" --batteryState charged --batteryLevel 100 --cellularBars 4 --wifiBars 3 >/dev/null 2>&1 || true

rm -rf "$out/smoke.xcresult"
status=0
env ${env[@]+"${env[@]}"} ${run[@]+"${run[@]}"} xcodebuild test-without-building "${smoke[@]}" \
  -resultBundlePath "$out/smoke.xcresult" || status=$?
if [ "$status" -ne 0 ]; then
  echo "The smoke test failed. The result, with a screenshot of each step, is in $out/smoke.xcresult" >&2
  exit "$status"
fi
if [ -n "$shots" ]; then
  count="$(find "$shots" -name '*.png' | wc -l | tr -d ' ')"
  [ "$count" -ge 3 ] || { echo "Only $count screenshots were written to $shots" >&2; exit 1; }
  echo "Wrote $count screenshots to $shots"
fi
echo "Smoke test passed."
