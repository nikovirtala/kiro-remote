# 3.5 Remove the OAuth items from core

## Goal
Remove the `OAUTH#` key helpers, repository methods, item types and TTL configuration from `packages/core`.

## Notes
Files: `packages/core/src/repo/keys.ts`, `repository.ts`, `types.ts`, `packages/core/src/config.ts`, and `packages/api/test/emulator.test.ts`. The deployment task from 3.4 holds its own copy of the prefixes.

## Done when
- `pnpm check` passes.
- A grep for `OAUTH#` finds only the deployment task.
