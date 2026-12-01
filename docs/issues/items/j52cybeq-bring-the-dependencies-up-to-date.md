# Bring the dependencies up to date

## Goal
Every npm dependency, the Node and pnpm pins, the pipeline's mise and the kiro-cli version the bridge image is built from move to their latest stable releases, in one pull request with one commit per major upgrade.

## Notes
Majors that need more than a few lines of code changes are left and listed in the pull request under Next. kiro-cli moves only if its engine still answers the JSON-RPC methods kas-engine.ts sends and the session-not-found error isKiroSessionNotFound matches.

## Done when
- pnpm check passes on the latest Node 26 LTS patch and the latest pnpm.
- Both stacks synthesize with placeholder context, and the template diff before and after is explained in the pull request.
- pnpm outdated -r lists only what the pull request names under Next, with the reason.
