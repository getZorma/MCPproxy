#!/usr/bin/env bash
# Builds the release installer: one setup.sh with compose.release.yaml embedded, the image and
# the update address filled in. Called by the release workflow.
#
#   scripts/build-installer.sh --image ghcr.io/example/mcpproxy --version 1.2.0 \
#     [--release-url https://github.com/example/mcpproxy/releases/latest/download] [--out dist/setup.sh]
set -euo pipefail
cd "$(dirname "$0")/.."

image="" version="" release_url="" out="dist/setup.sh"
while [[ $# -gt 0 ]]; do
  case $1 in
    --image) image=$2; shift ;;
    --version) version=$2; shift ;;
    --release-url) release_url=$2; shift ;;
    --out) out=$2; shift ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
  shift
done
[[ -n $image && -n $version ]] || { echo "--image and --version are required" >&2; exit 1; }
[[ $image$version$release_url != *[\|\&\\]* ]] || { echo "The values must not contain |, & or \\" >&2; exit 1; }
grep -q '^ZORMA_COMPOSE_EOF$' compose.release.yaml && { echo "compose.release.yaml contains the heredoc end marker" >&2; exit 1; }

mkdir -p "$(dirname "$out")"
awk '/^#@@COMPOSE@@$/ { while ((getline line < "compose.release.yaml") > 0) print line; next } { print }' scripts/setup.sh |
  sed -e "s|^ZORMA_VERSION=\"@@VERSION@@\"|ZORMA_VERSION=\"${version}\"|" \
    -e "s|^ZORMA_IMAGE_DEFAULT=\"@@IMAGE@@\"|ZORMA_IMAGE_DEFAULT=\"${image}:${version}\"|" \
    -e "s|^ZORMA_RELEASE_URL=\"@@RELEASE_URL@@\"|ZORMA_RELEASE_URL=\"${release_url:-@@RELEASE_URL@@}\"|" \
    -e "s|^EMBEDDED=0|EMBEDDED=1|" > "$out"
chmod +x "$out"
bash -n "$out"
grep -q '^EMBEDDED=1$' "$out" && ! grep -q '^#@@COMPOSE@@$' "$out" || { echo "The installer is incomplete" >&2; exit 1; }
echo "Installer: $out (image ${image}:${version})"
