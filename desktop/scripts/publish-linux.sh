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

MANIFEST="$WORK/latest.json"
jq -n --arg version "$VERSION" --arg date "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg base "$SITE/api/downloads/linux" \
  --rawfile deb "$DEB.sig" --rawfile appimage "$APPIMAGE.sig" '{
    version: $version,
    pub_date: $date,
    platforms: {
      "linux-deb-x86_64": { url: "\($base)/Eavesy_\($version)_amd64.deb", signature: ($deb | rtrimstr("\n")) },
      "linux-appimage-x86_64": { url: "\($base)/Eavesy_\($version)_amd64.AppImage", signature: ($appimage | rtrimstr("\n")) }
    }
  }' >"$MANIFEST"
# This one write is the release: the download links and the updater both go by
# it, and everything it names is already up and checked. So there is nothing to
# take back, and running this script again is safe if it stops anywhere.
echo "▸ Making it the newest release"
put latest.json "$MANIFEST" application/json

for kind in deb appimage; do
  offered="$(curl --fail --silent --show-error --retry 3 --retry-all-errors "$SITE/api/updates/linux-$kind/x86_64/0.0.0" | jq -r .version || true)"
  if [[ "$offered" != "$VERSION" ]]; then
    echo "$VERSION is out and can be downloaded, but asked for a $kind update the site answered '$offered'. Check $SITE/api/updates/linux-$kind/x86_64/0.0.0 by hand." >&2
    exit 1
  fi
done
echo "▸ Published: $SITE/download/linux"
