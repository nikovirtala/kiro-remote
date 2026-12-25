# 3.6 Remove the facade app client and its options

## Goal
Remove the facade app client, the `cimdAllowedHosts` and pre-registered client options, the `FacadeClientId` output and the docs step that uses it.

## Notes
Files: `packages/auth/src/construct.ts`, `packages/cdk/src/construct.ts`, `stack.ts`, `bin/app.ts`, `docs/users.md`. Refresh tokens issued to the facade client stop working.

## Done when
- Tests show the pool has only the clients from 1.2 and 1.3.
- `pnpm check` passes.
