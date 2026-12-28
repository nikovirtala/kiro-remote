#!/usr/bin/env bash
#
# Prints the kiro-cli version the bridge image is built from: the one line of
# packages/bridge/kiro-cli.version (or of the file named as the first argument), checked. Exit 1
# with a message on stderr when the file is missing, empty or holds anything but a version.
# scripts/deploy.sh, scripts/engine-smoke.sh and CI read the version through it, the CDK app reads
# the same file (packages/cdk/src/kiro-cli-version.ts), and a test makes both answer the same.
#
#   ./scripts/kiro-cli-version.sh                 # prints the version, for example 1.2.3
#   echo 1.2.3 > packages/bridge/kiro-cli.version    # move it
set -euo pipefail

root="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/.." >/dev/null 2>&1 && pwd)"
file="${1:-$root/packages/bridge/kiro-cli.version}"
name="${1:-packages/bridge/kiro-cli.version}"

fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

[ -f "$file" ] && [ -r "$file" ] || fail "$name cannot be read: it must hold the kiro-cli version the bridge image is built from, one line like 1.2.3."
version="$(<"$file")"
version="${version#"${version%%[![:space:]]*}"}"
version="${version%"${version##*[![:space:]]}"}"
[ -n "$version" ] || fail "$name is empty: it must hold the kiro-cli version the bridge image is built from, one line like 1.2.3."
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "$name does not hold a kiro-cli version: \"${version:0:80}\". It must be one line of three numbers, like 1.2.3."
printf '%s\n' "$version"
