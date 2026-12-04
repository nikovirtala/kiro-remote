# 3.4 Delete the leftover OAuth items from the table with a deployment task

## Goal
A deployment task in `tasks/` deletes the `OAUTH#` items (transactions, codes, CIMD cache, registered clients) from the table, with a dry run.

## Notes
The protocol is in `tasks/README.md`. The task runs once as its own role, defined in `packages/pipeline/src/task-roles.ts` with its cases (a refusal beside every grant) in `packages/pipeline/scripts/simulate-pipeline-policy.ts`. The summary holds counts only. Registered-client items have no expiry, so they would stay forever without this.

## Done when
- The task answers `--needs`, `--dry-run` and `--run`; its tests show it deletes only the `OAUTH#` partition prefixes and refuses another key.
- A dry-run transcript is in the pull request.
- `./scripts/pipeline.sh simulate` last line is in the pull request.
- `tasks/README.md` lists it.
