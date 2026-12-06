#!/bin/bash
# Sends the App Store listing to App Store Connect, and the build to App Review.
#
#   store.sh listing <version>           texts, age rating and screenshots
#   store.sh submit <version> <build>    the same, then submits that build for
#                                        review; it is released when approved
#
# The texts are in mobile/store. SCREENSHOTS is a folder of .png files from
# scripts/smoke.sh; without it the screenshots at Apple are left alone.
# Needs fastlane (brew install fastlane) and an App Store Connect API key with
# the App Manager or Admin role:
#
#   APPLE_API_KEY, APPLE_API_ISSUER, APPLE_API_KEY_PATH   as for release.sh
#
# What App Review needs to reach a person and to sign in (docs/RELEASING.md):
#
#   REVIEW_FIRST_NAME, REVIEW_LAST_NAME, REVIEW_PHONE, REVIEW_EMAIL
#   REVIEW_DEMO_USER, REVIEW_DEMO_PASSWORD
#
# Exits 75 when Apple has not finished processing the build yet (try again in
# a few minutes), and 1 for anything a retry won't fix.
set -euo pipefail

mode="${1:-}"
version="${2:-}"
build="${3:-}"
case "$mode" in
  listing) [ -n "$version" ] ;;
  submit) [ -n "$version" ] && [ -n "$build" ] ;;
  *) false ;;
esac || { sed -n '2,7p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }

root="$(cd "$(dirname "$0")/.." && pwd)"
command -v fastlane >/dev/null 2>&1 || { echo "fastlane is not installed: brew install fastlane" >&2; exit 1; }
[ -n "${APPLE_API_KEY:-}" ] && [ -n "${APPLE_API_ISSUER:-}" ] || { echo "Set APPLE_API_KEY and APPLE_API_ISSUER." >&2; exit 1; }
key_path="${APPLE_API_KEY_PATH:-$HOME/.appstoreconnect/private_keys/AuthKey_$APPLE_API_KEY.p8}"
[ -f "$key_path" ] || { echo "No API key file at $key_path" >&2; exit 1; }
# The review details go to Apple whole or not at all: every one of them for a
# submission, and for a listing either all of them or none.
review_names=(REVIEW_FIRST_NAME REVIEW_LAST_NAME REVIEW_PHONE REVIEW_EMAIL REVIEW_DEMO_USER REVIEW_DEMO_PASSWORD)
review_set=0
for name in "${review_names[@]}"; do [ -z "${!name:-}" ] || review_set=$((review_set + 1)); done
if [ "$mode" = submit ] || [ "$review_set" -gt 0 ]; then
  for name in "${review_names[@]}"; do
    [ -n "${!name:-}" ] || { echo "Set $name: the App Review details are sent together or not at all." >&2; exit 1; }
  done
fi
[ -f "$root/store/review_notes.txt" ] || { echo "No $root/store/review_notes.txt" >&2; exit 1; }

umask 077 # the key file below is never readable by anyone else
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
# fastlane reads the key from a JSON file; it lives only for this run.
ruby -rjson -e 'File.write(ARGV[0], JSON.generate(key_id: ARGV[1], issuer_id: ARGV[2], key: File.read(ARGV[3]), in_house: false))' \
  "$work/key.json" "$APPLE_API_KEY" "$APPLE_API_ISSUER" "$key_path"

args=(--api_key_path "$work/key.json" --app_version "$version"
  --metadata_path "$root/store/metadata" --app_rating_config_path "$root/store/age_rating.json")
export REVIEW_NOTES_FILE="$root/store/review_notes.txt"
if [ -n "${SCREENSHOTS:-}" ]; then
  ls "$SCREENSHOTS"/*.png >/dev/null 2>&1 || { echo "No .png files in $SCREENSHOTS" >&2; exit 1; }
  # deliver wants a folder per language.
  mkdir -p "$work/screenshots/en-US"
  cp "$SCREENSHOTS"/*.png "$work/screenshots/en-US/"
  args+=(--screenshots_path "$work/screenshots")
else
  args+=(--skip_screenshots true)
fi
if [ "$mode" = submit ]; then
  args+=(--build_number "$build" --submit_for_review true --run_precheck_before_submit true)
fi

cd "$root"
if ! FASTLANE_SKIP_UPDATE_CHECK=1 FASTLANE_HIDE_CHANGELOG=1 fastlane deliver "${args[@]}" 2>&1 | tee "$work/deliver.log"; then
  # A build Apple is still processing isn't listed yet. This is the one
  # message deliver gives for that; every other failure is final.
  if grep -qE "Build number: .* does not exist" "$work/deliver.log"; then
    echo "Apple has not finished processing build $build yet." >&2
    exit 75
  fi
  exit 1
fi
if [ "$mode" = submit ]; then
  echo "Submitted Eavesy $version ($build) for review. It is released when Apple approves it."
else
  echo "Updated the App Store listing for Eavesy $version."
fi
