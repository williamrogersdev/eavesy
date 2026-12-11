#!/usr/bin/env bash
# Publishes a signed .deb and AppImage to R2, then the manifest the updater
# reads. Run by macos-release.yml after approval.
#   publish-linux.sh <folder holding the packages and their .sig files>
# Needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID, and web's dependencies.
set -euo pipefail

if [[ "$#" -ne 1 ]]; then
  echo "Usage: $0 <folder>" >&2
  exit 2
fi
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
DIST="$(cd "$1" && pwd)"
VERSION="$(jq -r .version "$REPO/desktop/src-tauri/tauri.conf.json")"
DEB="$DIST/Eavesy_${VERSION}_amd64.deb"
APPIMAGE="$DIST/Eavesy_${VERSION}_amd64.AppImage"
SITE=https://eavesy.com

for file in "$DEB" "$DEB.sig" "$APPIMAGE" "$APPIMAGE.sig"; do
  if [[ ! -s "$file" ]]; then
    echo "Missing or empty: $file. Nothing has been uploaded." >&2
    exit 1
  fi
done

cd "$REPO/web"
put() { bunx wrangler r2 object put "eavesy-audio/downloads/linux/$1" --file "$2" --content-type "$3" --remote; }
sha() { sha256sum | awk '{print $1}'; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# A released file never changes: installed copies and scripts may point at it.
for file in "$DEB" "$APPIMAGE"; do
  name="$(basename "$file")"
  status="$(curl --silent --show-error --output "$WORK/published" --write-out '%{http_code}' "$SITE/api/downloads/linux/$name")"
  if [[ "$status" == 200 ]]; then
    if ! cmp --silent "$WORK/published" "$file"; then
      echo "$name is already published with different bytes. Bump the version instead." >&2
      exit 1
    fi
  elif [[ "$status" != 404 ]]; then
    echo "Can't tell whether $name is already published: the site answered $status. Nothing has been uploaded." >&2
    exit 1
  fi
done

echo "▸ Uploading Eavesy $VERSION for Linux"
put "$(basename "$DEB")" "$DEB" application/vnd.debian.binary-package
put "$(basename "$APPIMAGE")" "$APPIMAGE" application/vnd.appimage

echo "▸ Checking that the site serves the same bytes"
for file in "$DEB" "$APPIMAGE"; do
  if [[ "$(curl --fail --silent --show-error "$SITE/api/downloads/linux/$(basename "$file")" | sha)" != "$(sha <"$file")" ]]; then
    echo "$(basename "$file") doesn't download as it was uploaded. The download page and the updater still offer the last release." >&2
    exit 1
  fi
done

echo "▸ Making it the newest release"
put eavesy-latest.deb "$DEB" application/vnd.debian.binary-package
put eavesy-latest.AppImage "$APPIMAGE" application/vnd.appimage

MANIFEST="$WORK/latest.json"
PREVIOUS="$WORK/previous.json"
# Absent before the first release.
bunx wrangler r2 object get eavesy-audio/downloads/linux/latest.json --file "$PREVIOUS" --remote || rm -f "$PREVIOUS"
jq -n --arg version "$VERSION" --arg date "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg base "$SITE/api/downloads/linux" \
  --rawfile deb "$DEB.sig" --rawfile appimage "$APPIMAGE.sig" '{
    version: $version,
    pub_date: $date,
    platforms: {
      "linux-deb-x86_64": { url: "\($base)/Eavesy_\($version)_amd64.deb", signature: ($deb | rtrimstr("\n")) },
      "linux-appimage-x86_64": { url: "\($base)/Eavesy_\($version)_amd64.AppImage", signature: ($appimage | rtrimstr("\n")) }
    }
  }' >"$MANIFEST"
put latest.json "$MANIFEST" application/json

for kind in deb appimage; do
  offered="$(curl --fail --silent --show-error "$SITE/api/updates/linux-$kind/x86_64/0.0.0" | jq -r .version || true)"
  if [[ "$offered" != "$VERSION" ]]; then
    echo "The updater offers '$offered' to a $kind install instead of $VERSION. Putting the last manifest back." >&2
    if [[ -s "$PREVIOUS" ]]; then put latest.json "$PREVIOUS" application/json; fi
    exit 1
  fi
done
echo "▸ Published: $SITE/download/linux"
