# 1.11 Make `kiro-remote login` follow the discovered authorization server

## Goal
The CLI reads the authorization server from the protected-resource metadata, finds its endpoints through RFC 8414 or OIDC discovery, and signs in with the client id from 0.4, against the facade or Cognito.

## Notes
NCO-8; design 5.3. Files: `packages/mcp/src/oauth.ts`, `cli-commands.ts`, `loopback.ts`, `token-provider.ts`, tests in `packages/mcp/test/`. Refresh and revoke use the discovered endpoints. The loopback redirect keeps an ephemeral port, which Cognito accepts for loopback hosts.

## Done when
- Tests with a fake authorization server for each discovery document shape (RFC 8414, OIDC only).
- The existing facade login tests pass unchanged.
- A refresh test uses the discovered token endpoint.
- `pnpm check` passes.
