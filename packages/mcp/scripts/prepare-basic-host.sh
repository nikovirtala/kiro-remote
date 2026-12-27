#!/usr/bin/env bash
# Builds basic-host, the reference host of ext-apps, into packages/mcp/basic-host (or $1), at the
# release that packages/mcp depends on, so that test/browser/session-page.test.ts can run the
# page in it. It needs network access, git and npm, and writes nothing outside the folder.
#
#   packages/mcp/scripts/prepare-basic-host.sh [folder]
#
# basic-host names its sandbox's address in its source (localhost:8081), where other programs
# often listen. The copy built here names $SANDBOX_PORT instead (18081 unless set), and the
# port is written to <folder>/sandbox-port for the test to read. The folder's name must not start
# with a dot: basic-host's file server answers 404 for a path with a dot in it.
# It also patches the source (scripts/patch-basic-host.mjs): the copy declares `message` and records
# what the card sends it, which the release does not.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
dest="${1:-$here/../basic-host}"
version="$(node -p "require('$here/../node_modules/@modelcontextprotocol/ext-apps/package.json').version")"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

git clone --quiet --depth 1 --branch "v$version" https://github.com/modelcontextprotocol/ext-apps.git "$work/ext-apps"
rm -rf "$dest"
mkdir -p "$dest"
cp -R "$work/ext-apps/examples/basic-host/." "$dest/"
cd "$dest"
sandbox_port="${SANDBOX_PORT:-18081}"
sed -i.bak "s#http://localhost:8081/sandbox.html#http://localhost:${sandbox_port}/sandbox.html#" src/implementation.ts
rm -f src/implementation.ts.bak
grep -q "localhost:${sandbox_port}/sandbox.html" src/implementation.ts
# The messages and notes the card sends are recorded for the test, and a test can take a capability away or refuse a request.
node "$here/patch-basic-host.mjs" src/implementation.ts
echo "$sandbox_port" > sandbox-port
npm install --no-audit --no-fund --silent
npm install --no-audit --no-fund --silent --no-save tsx
# vite needs the platform binary of esbuild, which npm skips when install scripts are not allowed.
npm rebuild esbuild --silent
INPUT=index.html npx vite build
INPUT=sandbox.html npx vite build
echo "basic-host $version is built in $dest"
