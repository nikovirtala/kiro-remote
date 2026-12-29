#!/usr/bin/env bash
#
# The verdict of job `ci` (.github/workflows/ci.yml), the one check the ruleset `main` requires.
# It reads the result of every job it needs from the environment and exits 0 only when:
#
#   - lint, build and verify (VERIFY) and the job that decides what is needed (CHANGES) succeeded,
#   - tests (TEST), browser tests (BROWSER) and emulator suites (EMULATOR) each either succeeded,
#     or were skipped because the suites were not needed (SUITES_NEEDED is `false`: the change is
#     documents and records only, scripts/suites-needed.sh),
#   - and the engine check (ENGINE) either succeeded, or was skipped because it was not needed
#     (IMAGE_CHANGED is `false`).
#
# So a job that was not needed is green when it was skipped or passed, and red when it failed, was
# cancelled, or was needed and did not run (a skipped job is not a success). An answer that is
# missing is red too: it is not known that the job was not needed. Tested in
# packages/core/test/ci-engine.test.ts and ci-suites.test.ts.
set -euo pipefail

verify="${VERIFY:-}" tests="${TEST:-}" browser="${BROWSER:-}" emulator="${EMULATOR:-}"
changes="${CHANGES:-}" engine="${ENGINE:-}" image_changed="${IMAGE_CHANGED:-}"
suites_needed="${SUITES_NEEDED:-}"

case "$image_changed" in true) needed=needed ;; false) needed="not needed" ;; *) needed="unknown" ;; esac
case "$suites_needed" in true) suites=needed ;; false) suites="not needed" ;; *) suites="unknown" ;; esac
echo "lint, build and verify: $verify; changes: $changes; suites ($suites): tests: $tests; browser tests: $browser; emulator suites: $emulator; engine check ($needed): $engine"

red() { echo "ci is red: $*" >&2; exit 1; }

for pair in "lint, build and verify:$verify" "the check of what changed:$changes"; do
  [ "${pair##*:}" = success ] || red "${pair%%:*} did not succeed (${pair##*:})"
done

for pair in "tests:$tests" "browser tests:$browser" "emulator suites:$emulator"; do
  name="${pair%%:*}" result="${pair##*:}"
  case "$suites_needed" in
    true)  [ "$result" = success ] || red "$name are needed, because something other than documents and records changed, and did not succeed ($result)" ;;
    false) { [ "$result" = skipped ] || [ "$result" = success ]; } || red "$name did not succeed ($result)" ;;
    *)     red "the check of what changed gave no answer (SUITES_NEEDED='$suites_needed'), so $name are not known to be unneeded" ;;
  esac
done

case "$image_changed" in
  true)  [ "$engine" = success ] || red "the engine check is needed, because something that goes into the bridge image changed, and it did not succeed ($engine)" ;;
  false) { [ "$engine" = skipped ] || [ "$engine" = success ]; } || red "the engine check did not succeed ($engine)" ;;
  *)     red "the check of what changed gave no answer (IMAGE_CHANGED='$image_changed'), so the engine check is not known to be needed" ;;
esac
