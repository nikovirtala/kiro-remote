# 1.4 Turn the view on for clients that declare MCP Apps

## Goal
`kiro_show_sessions` and `kiro_view_activity` are listed for clients that declare MCP Apps, and the first opens the page. The page is embedded in the API bundle the way the skills are.

## Notes
SV-1 to SV-7, SV-50. Design sections 5.1 and 5.2. In `packages/mcp/src` (`tools.ts`, `server.ts`, `extensions.ts`) and `packages/cdk`. This changes what a person sees. The way back is a revert.

## Done when
- The wire tests show 21 tools for a client that declares MCP Apps on 2026-07-28 and over stdio, and the fixture of 19 byte for byte for every other client
- `resources/list` doesn't name the page, and `resources/read` serves it
- basic-host opens the view against the real server with a fake backend, and shows a session. The list comes with 1.3
- A test builds the API bundle as the deploy does and runs it with a signed-in caller: both lists are right and the page is served. The smoke checks of a deploy can't show this, because they have no login and `/mcp` answers 401 without one
- The live e2e harness checks both lists and the page against a deployed service
- `docs/mcp.md` says who gets the tools, and no longer that both eras get the same
