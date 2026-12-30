#!/usr/bin/env bash
#
# Does a change need the test suites? Reads the changed file names, one per line, on stdin; prints
# `false` when every one of them is a document or a record, and `true` otherwise. CI uses it to
# decide whether the jobs `tests`, `browser tests` and `emulator suites` run on a pull request
# (.github/workflows/ci.yml); `lint, build and verify` always runs, and it reads the records.
#
# Only what is listed below counts as a document. A file of any other kind, or a new kind, needs
# the suites until somebody lists it here, and so does an empty list of changes: it is not known
# that nothing needs testing.
#
# A file that a test or a build reads is not a document, whatever its name: tasks/README.md is read
# by packages/pipeline/src/tasks.test.ts, packages/mcp/skills/ (Markdown) is served by the MCP
# server and embedded by the CDK app, and .github/workflows/ is read by tests. They are not listed.
# The survey of what is read: docs/testing.md#what-runs-where.
#
# List the names with --no-renames: git prints only the new name of a renamed file, so a file
# moved out of packages/ into docs/ would be seen as a document and not as a change of code.
#
#   git diff --name-only --no-renames HEAD^1 HEAD | ./scripts/suites-needed.sh
set -euo pipefail

# Files at the top of the repository.
top_documents=(
  AGENTS.md
  README.md
  SECURITY.md
  LICENSE
)

# Under each folder, with the extensions that count. A file in a folder below these is not listed.
#   <folder>/ <extensions, separated by |>
flat_folders=(
  "docs/|md"
  "docs/design/|md"
  "docs/plan/|md"
  "docs/reviews/|md"
)

# The records, with any depth under them: the decision log (adr) and the issue log (issues).
record_folders=(
  "docs/adr/|md|yaml|toml"
  "docs/issues/|md|yaml|toml"
)

has_extension() {
  local file="$1" extensions="$2" ext
  local IFS='|'
  for ext in $extensions; do
    [[ "$file" == *".$ext" ]] && return 0
  done
  return 1
}

is_document() {
  local file="$1" entry folder rest extensions
  for entry in "${top_documents[@]}"; do
    [[ "$file" == "$entry" ]] && return 0
  done
  for entry in "${flat_folders[@]}"; do
    folder="${entry%%|*}" extensions="${entry#*|}"
    if [[ "$file" == "$folder"* ]]; then
      rest="${file#"$folder"}"
      [[ "$rest" != */* ]] && has_extension "$rest" "$extensions" && return 0
    fi
  done
  for entry in "${record_folders[@]}"; do
    folder="${entry%%|*}" extensions="${entry#*|}"
    if [[ "$file" == "$folder"* ]]; then
      rest="${file#"$folder"}"
      [[ "$rest" != *..* ]] && has_extension "$rest" "$extensions" && return 0
    fi
  done
  return 1
}

seen=false
while IFS= read -r file; do
  [ -n "$file" ] || continue
  seen=true
  if ! is_document "$file"; then
    echo true
    exit 0
  fi
done
if [ "$seen" = true ]; then
  echo false
else
  echo true
fi
