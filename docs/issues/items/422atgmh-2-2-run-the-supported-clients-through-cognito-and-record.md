# 2.2 Run the supported clients through Cognito and record what happens

## Goal
Sign in and call `/mcp` from claude.ai, Claude Code, Kiro CLI, Kiro IDE, Kiro Web and `kiro-remote login`, and run `pnpm e2e`.

## Notes
Design 5.7 step 2. Only Niko can do this. For each client record: registration path (CIMD or DCR), discovery document found, scope sent, `resource` sent, redirect and `iss` accepted, tokens exchanged, refresh works, a tool call succeeds. An agent never signs in as Niko.

## Done when
- A table with one row per client is in a comment, with pass or fail for each column.
- `pnpm e2e` result is in the comment.
- A failure names what the client did, so 2.3 can decide.
