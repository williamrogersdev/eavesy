#!/usr/bin/env bash
# What building and running the Linux app needs on Ubuntu and Debian.
# CI runs this; on your own computer: sudo desktop/scripts/linux-deps.sh
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive
apt-get update
# libunwind-dev by name: GitHub's runners come with another one in its place.
apt-get install -y --no-install-recommends \
  build-essential curl file patchelf pkg-config \
  libayatana-appindicator3-dev libgtk-3-dev librsvg2-dev libssl-dev libwebkit2gtk-4.1-dev \
  libunwind-dev libgstreamer1.0-dev libgstreamer-plugins-base1.0-dev \
  gstreamer1.0-plugins-base gstreamer1.0-plugins-good gstreamer1.0-plugins-ugly gstreamer1.0-libav gstreamer1.0-pipewire \
  xdg-utils
