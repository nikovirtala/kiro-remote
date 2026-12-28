#!/usr/bin/env bash
#
# The engine smoke of the bridge image: builds the image for linux/arm64 from the kiro-cli version
# in packages/bridge/kiro-cli.version, then starts the engine in it with a dummy key and checks
# that it answers the way the bridge needs, once as the image's own user and once as a non-root
# user (Lambda's sandbox user is not root). What it judges: packages/bridge/src/engine-smoke.ts,
# and docs/testing.md, "Building the bridge image and the engine smoke". CI (job `engine`) and a
# person run this same script; it holds no secret and needs no AWS credentials.
#
#   ./scripts/engine-smoke.sh                  # build, then smoke
#   ./scripts/engine-smoke.sh --skip-build     # smoke an image that is already built (--tag)
#   ./scripts/engine-smoke.sh --tag NAME       # the image's tag (default kiro-remote-bridge-lambda:<version>)
#
# Needs Docker, Node >= 26 and `pnpm install` (the smoke runs the bridge's own client). On a
# machine that is not arm64, Docker needs QEMU for linux/arm64.
set -euo pipefail

root="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/.." >/dev/null 2>&1 && pwd)"
cd "$root"

build=true
tag=""
platform="linux/arm64"
while [ $# -gt 0 ]; do
  case "$1" in
    --skip-build) build=false ;;
    --tag) shift; tag="${1:?--tag needs a name}" ;;
    --tag=*) tag="${1#--tag=}" ;;
    --platform) shift; platform="${1:?--platform needs a value}" ;;
    -h|--help) sed -n '2,17p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "ERROR: unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done

version="$("$root/scripts/kiro-cli-version.sh")"
tag="${tag:-kiro-remote-bridge-lambda:$version}"
echo "==> kiro-cli $version (packages/bridge/kiro-cli.version), image $tag, $platform"

if [ "$build" = true ]; then
  echo "==> docker build"
  docker build --platform "$platform" --build-arg "KIRO_CLI_VERSION=$version" \
    -f packages/bridge/Dockerfile.lambda -t "$tag" .
fi

smoke() {
  node packages/bridge/scripts/engine-smoke.ts --image "$tag" --expect-version "$version" --platform "$platform" "$@"
}

echo "==> engine smoke, as the image's own user"
smoke
echo "==> engine smoke, as a non-root user (10001:10001)"
smoke --user 10001:10001
echo "==> engine smoke passed for kiro-cli $version"
