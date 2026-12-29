# Run the card's browser tests in the MCP Inspector instead of basic-host

## Goal
The browser tests of the session card run in the web client of the MCP Inspector (`@modelcontextprotocol/inspector`, a pinned dev dependency of mcp) instead of a basic-host that is cloned, patched and built. The Inspector is kept alive by others, speaks 2026-07-28 and says when an app is ready.

## Notes
Two steps. Step 1 (#109) proves it on discuss-note.test.ts, the file that asks most of a host, and builds the host module that the others use (`packages/mcp/test/browser/card-host.ts`). A script that the page runs first stands between the card and the host, so the Inspector is not patched. Step 2 moves the other files and removes basic-host.

**The frame.** The Inspector keeps the card in a frame of fixed size, while Claude and basic-host let the frame grow with the card and scroll the page around it. A second script in the host page fixes that in about 30 lines, without the Inspector knowing: on each `ui/notifications/size-changed` from the card it sets the frame height to the card height and lets every box above the frame grow (`height: auto`, `max-height: none`, `overflow: visible`). This was tried in the sandbox, at 390 by 844 with 14 links: the frame took 1447 px in a page of 1665 px that scrolls. Four bwxxm5dg tests of pull-requests.test.ts, ported as they are, passed: the place brought into view (scrollY 0 to 813), the page not moved after a script, a wheel, or an answer later than 5 s. The tests have teeth. With every guard of `follow-place.ts` against the person off, the script and wheel tests turned red: the card scrolled the page from 0 to 813 and from 463 to 813. With `FOLLOW_MS` at 60 s, the late answer test turned red (763 to 813). The same mutation turns the same tests red in basic-host. A spacer of 4000 px prepended to the body of the host page took the card out of view: it read nothing for 10 s and read again back on screen. That also worked without the growing frame, in full screen at 1600 by 800 (frame at y 4165), so the spacer is not the obstacle that was feared.

**With it, every file moves and basic-host goes.** What I would do in step 2:
1. Make the growing frame the behaviour of `card-host.ts`, the default (a host as Claude and basic-host are), with the size options setting the width only.
2. `settled()` waits for the height of the frame to match the height of the card document as well as for the frame to stop moving, as the `settled()` of basic-host does.
3. Move the files: session-view, delete and every-button as they are; pull-requests with its page scroll checks (which then prove what they did); session-page and follow-up with their spacer and clock tests.
4. Remove basic-host: the two scripts, `basic-host.ts`, its build and cache in CI, the 2025 front of real-server.ts, the 2025 workarounds of fixture-server.ts, and the lines of docs and suites-note that name it.

**Without it**, pull-requests (page scroll), and follow-up and session-page wherever they rely on the frame growing, would stay on basic-host. Then basic-host and its build would stay too, and the move would not be worth it beyond step 1: two hosts to keep instead of one.

## Done when
- Step 1: discuss-note.test.ts runs in the Inspector with every assertion it had, a test opens the real server card in the 2026-07-28 protocol and follows a turn to its end, each switch of the host (lacks, refuses, never answers) was shown once to turn a test red when it has no effect, and the browser and CLI tests use one pinned Inspector version.
- Step 2: the card host gives the card a frame that follows its height in a page that scrolls around it, and `settled()` waits for the frame to match the height of the card. session-page, delete, every-button, follow-up, pull-requests and session-view run in it. prepare-basic-host.sh, patch-basic-host.mjs, basic-host.ts, the basic-host build and its cache in ci.yml, the 2025 front in real-server.ts and the 2025 workarounds of fixture-server.ts that no file needs are gone, and docs/testing.md and scripts/suites-note.mjs no longer name basic-host.
- `ci` is green on the last commit of each step's pull request.
