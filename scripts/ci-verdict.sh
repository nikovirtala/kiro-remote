#!/usr/bin/env bash
#
# The verdict of job `ci` (.github/workflows/ci.yml), the one check the ruleset `main` requires.
# It reads the result of every job it needs from the environment and exits 0 only when:
#
#   - lint, build and verify (VERIFY), tests (TEST), browser tests (BROWSER), emulator suites
#     (EMULATOR) and the job that decides whether the engine check is needed (CHANGES) succeeded,
#   - and the engine check (ENGINE) either succeeded, or was skipped because it was not needed
#     (IMAGE_CHANGED is `false`).
#
# So it is green when the engine check passed or wasn't needed, and red when it failed, was
# cancelled, or was needed and did not run (a skipped job is not a success). Tested in
# packages/core/test/ci-engine.test.ts.
set -euo pipefail

verify="${VERIFY:-}" tests="${TEST:-}" browser="${BROWSER:-}" emulator="${EMULATOR:-}"
changes="${CHANGES:-}" engine="${ENGINE:-}" image_changed="${IMAGE_CHANGED:-}"

case "$image_changed" in true) needed=needed ;; false) needed="not needed" ;; *) needed="unknown" ;; esac
echo "lint, build and verify: $verify; tests: $tests; browser tests: $browser; emulator suites: $emulator; changes: $changes; engine check ($needed): $engine"

red() { echo "ci is red: $*" >&2; exit 1; }

for pair in "lint, build and verify:$verify" "tests:$tests" "browser tests:$browser" "emulator suites:$emulator" "the check of what changed:$changes"; do
  [ "${pair##*:}" = success ] || red "${pair%%:*} did not succeed (${pair##*:})"
done

case "$image_changed" in
  true)  [ "$engine" = success ] || red "the engine check is needed, because something that goes into the bridge image changed, and it did not succeed ($engine)" ;;
  false) { [ "$engine" = skipped ] || [ "$engine" = success ]; } || red "the engine check did not succeed ($engine)" ;;
  *)     red "the check of what changed gave no answer (IMAGE_CHANGED='$image_changed'), so the engine check is not known to be needed" ;;
esac
