# 1.12 Let the e2e harness sign in through either authorization server

## Goal
The live e2e harness reads the authorization server from the protected-resource metadata, so it works against the facade and against Cognito.

## Notes
NCO-15; files in `e2e/src/` (`auth.ts`, `inspector.ts`, `config.ts`). The harness drives the MCP Inspector CLI, which registers through DCR. The live run is part of 2.2.

## Done when
- The harness's unit tests pass for both discovery shapes.
- `docs/testing.md` says nothing that is wrong for either mode.
- `pnpm check` passes.
