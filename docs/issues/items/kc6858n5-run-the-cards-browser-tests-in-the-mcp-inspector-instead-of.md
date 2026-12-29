# Run the card's browser tests in the MCP Inspector instead of basic-host

## Goal
The browser tests of the session card run in the web client of the MCP Inspector (`@modelcontextprotocol/inspector`, a pinned dev dependency of mcp) instead of a basic-host that is cloned, patched and built. The Inspector is kept alive by others, speaks 2026-07-28 and says when an app is ready.

## Notes
Two steps. Step 1 proves it on discuss-note.test.ts, the file that asks most of a host, and builds the host module that the others will use (`packages/mcp/test/browser/card-host.ts`). A script that the page runs first stands between the card and the host, so the Inspector is not patched. Step 2 moves the other files and removes basic-host.

## Done when
- Step 1: discuss-note.test.ts runs in the Inspector with every assertion it had, a test opens the real server's card in the 2026-07-28 protocol and follows a turn to its end, each switch of the host (lacks, refuses, never answers) was shown once to turn a test red when it has no effect, and the browser and CLI tests use one pinned Inspector version.
- Step 2: session-page, delete, every-button, follow-up, pull-requests and session-view run in the Inspector; prepare-basic-host.sh, patch-basic-host.mjs, basic-host.ts, the basic-host build and its cache in ci.yml, the 2025 front in real-server.ts and the 2025 workarounds of fixture-server.ts that no file needs are gone, and docs/testing.md and scripts/suites-note.mjs no longer name basic-host.
- `ci` is green on the last commit of each step's pull request.
