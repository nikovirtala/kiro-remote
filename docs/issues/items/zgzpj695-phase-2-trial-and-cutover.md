# Phase 2: Trial and cutover

## Goal
Point the protected-resource metadata at Cognito, run every supported client through it, decide the open questions from what happened and update the docs. The one phase that changes what users see; rollback is reverting task 2.1.

## Notes
Part of plan native-cognito-oauth. Design: [docs/design/native-cognito-oauth.md](docs/design/native-cognito-oauth.md).

## Done when
Gate 2: every supported client (claude.ai, Claude Code, Kiro CLI, IDE and Web, `kiro-remote login`) signs in, calls `/mcp` and refreshes its token through Cognito (the 2.2 table is all pass); `pnpm e2e` passes; Q-1, Q-2 and Q-3 are closed with an accepted ADR; the docs describe the new flow.
