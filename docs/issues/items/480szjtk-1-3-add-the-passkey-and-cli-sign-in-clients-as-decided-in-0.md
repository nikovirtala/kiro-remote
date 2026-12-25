# 1.3 Add the passkey and CLI sign-in clients as decided in 0.4

## Goal
KiroRemoteAuth gains a regular public app client carrying the `/passkeys/added` callback, and, as decided in 0.4, either a CIMD policy for exactly `https://<host>/oauth/clients/cli.json` or a loopback client for the CLI.

## Notes
NCO-8, NCO-9; design 5.3 and Q-10. The passkey add page (`/passkeys/add`) must keep working while the facade client still exists, so both clients carry the callback until 3.6 removes the facade client. Files: `packages/auth/src/construct.ts`, `packages/api` passkey routes if they read the client id, `docs/users.md` (the `/passkeys/add?client_id=` line).

## Done when
- Tests assert the callback URLs and the policy or loopback callback.
- `/passkeys/add` forwards with the new client id in a router test.
- `pnpm check` passes.
