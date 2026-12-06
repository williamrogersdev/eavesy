#!/bin/bash
# Archives Eavesy for iPhone and sends it to TestFlight.
#
#   release.sh check    Release archive without signing. Needs no Apple account;
#                       proves the release build compiles.
#   release.sh ipa      Signed archive, exported as an .ipa for App Store Connect.
#   release.sh upload   Signed archive, uploaded to App Store Connect (TestFlight).
#
# Signing is Xcode's automatic signing. The team comes from APPLE_TEAM_ID, or
# from the keychain when every signing identity there belongs to one team.
# Xcode talks to Apple either as the account signed in under Xcode > Settings >
# Accounts, or, when the first two of these are set, with an App Store Connect
# API key:
#
#   APPLE_API_KEY        key ID
#   APPLE_API_ISSUER     issuer ID
#   APPLE_API_KEY_PATH   the .p8 file (default ~/.appstoreconnect/private_keys/AuthKey_<key ID>.p8)
#
# BUILD_NUMBER sets the build number (default: the UTC time, yyyymmddHHMMSS, so
# each upload is newer than the last). OUT sets where the archive and the .ipa
# go (default mobile/build). What has to exist at Apple first is in
# docs/RELEASING.md under "iPhone app".
set -euo pipefail

mode="${1:-}"
case "$mode" in
  check|ipa|upload) ;;
  *) sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2 ;;
esac

root="$(cd "$(dirname "$0")/.." && pwd)"
out="${OUT:-$root/build}"
archive="$out/Eavesy.xcarchive"
build_number="${BUILD_NUMBER:-$(date -u +%Y%m%d%H%M%S)}"
mkdir -p "$out"
rm -rf "$archive"
[ "$mode" = check ] || rm -rf "$out/export"

# On a machine shared with other builds, take a turn in its build queue.
run=()
if command -v mulchie >/dev/null 2>&1; then run=(mulchie run --label "eavesy: iOS $mode" --); fi

base=(-project "$root/Eavesy.xcodeproj" -scheme Eavesy -configuration Release
  -destination 'generic/platform=iOS' -derivedDataPath "$out/DerivedData")

if [ "$mode" = check ]; then
  ${run[@]+"${run[@]}"} xcodebuild "${base[@]}" -archivePath "$archive" \
    CURRENT_PROJECT_VERSION="$build_number" CODE_SIGNING_ALLOWED=NO archive
  "$root/scripts/app-size.sh" "$archive/Products/Applications/Eavesy.app"
  exit 0
fi

team="${APPLE_TEAM_ID:-}"
team_from="APPLE_TEAM_ID"
if [ -z "$team" ]; then
  team_from="the keychain"
  teams="$(security find-identity -v -p codesigning | sed -nE 's/.*\(([A-Z0-9]{10})\)".*/\1/p' | sort -u)"
  [ -n "$teams" ] || { echo "Set APPLE_TEAM_ID: no signing identity in the keychain to read it from." >&2; exit 1; }
  if [ "$(printf '%s\n' "$teams" | wc -l)" -gt 1 ]; then
    echo "Set APPLE_TEAM_ID: the keychain has signing identities from more than one team." >&2
    exit 1
  fi
  team="$teams"
fi
[[ "$team" =~ ^[A-Z0-9]{10}$ ]] || { echo "APPLE_TEAM_ID must be the 10-character team ID." >&2; exit 1; }
echo "Signing for team $team (from $team_from)."

auth=(-allowProvisioningUpdates)
if [ -n "${APPLE_API_KEY:-}" ] || [ -n "${APPLE_API_ISSUER:-}" ]; then
  [ -n "${APPLE_API_KEY:-}" ] && [ -n "${APPLE_API_ISSUER:-}" ] || { echo "Set APPLE_API_KEY and APPLE_API_ISSUER together." >&2; exit 1; }
  key_path="${APPLE_API_KEY_PATH:-$HOME/.appstoreconnect/private_keys/AuthKey_$APPLE_API_KEY.p8}"
  [ -f "$key_path" ] || { echo "No API key file at $key_path" >&2; exit 1; }
  auth+=(-authenticationKeyPath "$key_path" -authenticationKeyID "$APPLE_API_KEY" -authenticationKeyIssuerID "$APPLE_API_ISSUER")
fi

log="$out/archive.log"
if ! ${run[@]+"${run[@]}"} xcodebuild "${base[@]}" -archivePath "$archive" \
  CURRENT_PROJECT_VERSION="$build_number" DEVELOPMENT_TEAM="$team" "${auth[@]}" archive >"$log" 2>&1; then
  grep -E "error:" "$log" | sort -u >&2 || true
  if grep -q "has no devices" "$log"; then
    echo >&2
    echo "Xcode makes a development profile before it archives, and a profile needs" >&2
    echo "one registered device. Plug in an iPhone and open the project in Xcode once," >&2
    echo "or add a device at developer.apple.com/account/resources/devices." >&2
  fi
  echo "Archive failed. Full log: $log" >&2
  exit 1
fi

version="$(/usr/libexec/PlistBuddy -c 'Print :ApplicationProperties:CFBundleShortVersionString' "$archive/Info.plist" 2>/dev/null || echo "?")"

destination=export
[ "$mode" = upload ] && destination=upload
options="$out/ExportOptions.plist"
cat >"$options" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>$destination</string>
  <key>teamID</key><string>$team</string>
  <key>signingStyle</key><string>automatic</string>
  <key>manageAppVersionAndBuildNumber</key><false/>
  <key>uploadSymbols</key><true/>
</dict>
</plist>
PLIST

${run[@]+"${run[@]}"} xcodebuild -exportArchive -archivePath "$archive" -exportPath "$out/export" \
  -exportOptionsPlist "$options" "${auth[@]}"

if [ "$mode" = upload ]; then
  echo "Uploaded Eavesy $version ($build_number). It shows in TestFlight once Apple has processed it."
else
  echo "Exported Eavesy $version ($build_number) to $out/export"
fi
