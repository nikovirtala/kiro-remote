# 2.5 Describe the new sign-in flow in the docs

## Goal
Rewrite the docs that describe the facade so they describe Cognito's own flow.

## Notes
NCO-14. Files: `docs/mcp.md` (the authenticating section and its sequence diagram), `docs/rest-api.md` (the endpoint table), `README.md`, `SECURITY.md`, `docs/testing.md`, `docs/users.md`, `docs/deploy.md`, `docs/README.md`. Use the documentation skill.

## Done when
- No page describes the facade as the current sign-in (a grep of these files for `/oauth/register`, `/oauth/authorize` and `facade` finds only the removal plan).
- The sequence diagram shows the Cognito flow.
- `pnpm lint` passes.
