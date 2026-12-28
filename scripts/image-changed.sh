#!/usr/bin/env bash
#
# Does a change touch what goes into the bridge image? Reads the changed file names, one per line,
# on stdin; prints `true` when one of them is an input of the image and `false` otherwise.
# CI uses it to decide whether the job `engine` runs on a pull request (.github/workflows/ci.yml):
# the job builds the image and installs kiro-cli from Kiro's servers, so a pull request that does
# not touch the image must not depend on them.
#
# The inputs are what packages/bridge/Dockerfile.lambda COPYs (a test in packages/core checks the
# list against it), the version file among them, minus test files, which the image does not
# run, plus the files that build and run the engine smoke.
#
# List the names with --no-renames: git prints only the new name of a renamed file, so a file
# moved out of an input path would not be seen.
#
#   git diff --name-only --no-renames HEAD^1 HEAD | ./scripts/image-changed.sh
set -euo pipefail

inputs=(
  package.json
  pnpm-lock.yaml
  pnpm-workspace.yaml
  tsconfig.base.json
  .dockerignore
  packages/core/
  packages/bridge/
  packages/cdk/package.json
  # The engine smoke, and the job that runs it.
  scripts/engine-smoke.sh
  scripts/kiro-cli-version.sh
  scripts/image-changed.sh
  .github/workflows/ci.yml
)

# Files under these are copied into the build context but are not in the image.
is_test() {
  case "$1" in
    */test/*|*.test.ts|*.spec.ts) return 0 ;;
    *) return 1 ;;
  esac
}

matches() {
  local file="$1" input
  for input in "${inputs[@]}"; do
    case "$input" in
      */) [[ "$file" == "$input"* ]] && return 0 ;;
      *) [[ "$file" == "$input" ]] && return 0 ;;
    esac
  done
  return 1
}

while IFS= read -r file; do
  [ -n "$file" ] || continue
  if matches "$file" && ! is_test "$file"; then
    echo true
    exit 0
  fi
done
echo false
