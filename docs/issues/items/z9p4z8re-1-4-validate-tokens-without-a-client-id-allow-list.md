# 1.4 Validate tokens without a client-id allow-list

## Goal
`authenticate()` no longer checks the `client_id` claim against an allow-list; it keeps the signature, issuer, expiry, `token_use`, resource binding and scope checks.

## Notes
NCO-7. `authenticate()` is in `packages/core/src/auth/` (the verifier builds it with `clientId: null`); tests in `packages/auth/src/authenticate.test.ts`. Tokens from the facade client keep working, so this is safe to ship before the cutover. Implements the ADR from 0.5.

## Done when
- Tests: a valid token from an unlisted client id with the right `aud` and scope is accepted; wrong issuer, missing or other `aud`, `token_use` `id`, expired, and insufficient scope are each refused.
- The allow-list configuration is gone from `packages/core/src/config.ts` and the API's environment.
- `pnpm check` passes.
