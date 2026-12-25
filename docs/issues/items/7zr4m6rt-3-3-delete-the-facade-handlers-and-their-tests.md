# 3.3 Delete the facade handlers and their tests

## Goal
Remove authorize, callback, token, register, CIMD, clients, KMS, PKCE and the Cognito port from `packages/auth`, the facade routing in `packages/api`, and their tests, keeping the construct and the protected-resource metadata.

## Notes
Files: `packages/auth/src/` (`authorize.ts`, `callback.ts`, `token.ts`, `register.ts`, `cimd.ts`, `clients.ts`, `kms.ts`, `pkce.ts`, `cognito.ts`, `config.ts` and their tests), `packages/api/src/facade.ts` and the `/oauth` branch of `router.ts`, `packages/api/test/` facade tests, `e2e` references.

## Done when
- `pnpm check` passes.
- `grep -rn "oauth/register\|oauth/authorize\|oauth/token" packages e2e` finds nothing.
- The pull request shows the number of lines removed.
