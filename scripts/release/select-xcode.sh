#!/usr/bin/env bash
set -euo pipefail

# Apple Speech needs the macOS 26 SDK. Probe the toolchains themselves since
# hosted images can expose aliases and default to an older Xcode.
installed_xcodes() {
  local dev version
  for dev in /Applications/Xcode*.app/Contents/Developer "$(xcode-select -p || true)"; do
    [[ -d "$dev" ]] || continue
    version="$(DEVELOPER_DIR="$dev" xcodebuild -version 2>/dev/null)" || continue
    awk -v dev="$dev" '$1 == "Xcode" && int($2) >= 26 { print $2, dev }' <<< "$version"
  done
}

xcode_dev="$(installed_xcodes | sort -Vr | sed -n '1s/^[^ ]* //p')"
if [[ -z "$xcode_dev" ]]; then
  echo "::error::Building the Apple Speech helper requires Xcode 26 or later. No compatible Xcode found on this runner."
  exit 1
fi

sudo xcode-select -s "$xcode_dev"
export DEVELOPER_DIR="$xcode_dev"
echo "DEVELOPER_DIR=$xcode_dev" >> "$GITHUB_ENV"
xcodebuild -version
xcrun swiftc --version
