# Plan: native-cognito-oauth — Cognito as the only authorization server for MCP clients

## Goal
Replace the OAuth facade in `packages/auth` with Cognito's own dynamic client registration and client ID metadata documents, so Cognito is the only authorization server and the facade's endpoints, KMS key and two Lambdas are gone, with no loss for claude.ai, Claude Code, Kiro CLI, IDE and Web, and `kiro-remote login`.

## Notes
[design doc](docs/design/native-cognito-oauth.md). [plan document](docs/plan/native-cognito-oauth.md). Phases: 0 Decide, 1 Build beside, 2 Trial and cutover, 3 Retire the facade.

## Done when
Every gate is met.
