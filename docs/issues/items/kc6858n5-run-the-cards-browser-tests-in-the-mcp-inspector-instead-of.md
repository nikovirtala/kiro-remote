# Run the card's browser tests in the MCP Inspector instead of basic-host

## Goal
The browser tests of the session card run in the web client of the MCP Inspector (`@modelcontextprotocol/inspector`, a pinned dev dependency of mcp) instead of a basic-host that is cloned, patched and built. The Inspector is kept alive by others, speaks 2026-07-28 and says when an app is ready.

## Notes
Two steps. Step 1 (#109) proves it on discuss-note.test.ts, the file that asks most of a host. It builds the host module that the others use (`packages/mcp/test/browser/card-host.ts`) and adds the tests of the card in the plain host (`plain-host.test.ts`). Step 2 moves the other files and removes basic-host.

**Why the Inspector, and why all files.** The MCP Apps protocol moves fast. The Inspector follows it release by release, where a host of our own would fall behind. And the card is not made for Claude alone: it has to work in a host that does less or does it differently. So the card is tested in the Inspector as it is published, with nothing of ours between them.

**The rule for step 2.** A test needs the script that stands between the card and the host only when it is about a host that behaves in a certain way: one that takes messages or notes, refuses, never answers, lacks a capability, or gives the card a frame of another size, such as a phone width. Every other test runs in the plain host (`newCard({ plain: true })`), inline (332 by 550) or full screen (1008 by 750). That keeps the script small, and the card is not tested against our own idea of a host. A test that names 900 pixels only as a desktop width runs full screen in the plain host. A test about a given width (320 or 390, a phone, text at 200% there) asks the script for that width.

**The plain host as it is** (step 1, `plain-host.test.ts`, real server, 2026-07-28). It declares neither `message` nor `updateModelContext` and keeps the frame at its own size. In it the card:
- shows the list, opens a session, follows a running turn to its end and goes back;
- sends a follow-up, links and unlinks a pull request and deletes the session, with the record as the proof;
- shows no Discuss in chat and nothing in its place;
- tries no note for the model;
- scrolls inside the frame, inline and full screen, with nothing wider than it, and every visible control reachable whole and uncovered (the delete box open too);
- moves nothing under the pointer after a press, and the person reaches the outcome of the press by scrolling the card.

At first no fault of the card turned up there. Then the card turned out to scroll by itself 450 ms after a press (follow-place.ts), so that a second click unlinks another pull request: that was 3pz7fnkr. #110 takes the scrolling out. The plain host test of a press turns red on main (the card scrolled itself from 459 to 1714) and green without it.

**A frame that follows the card: not needed.** #110 (merged) removed follow-place.ts. It kept the page-scroll tests of pull-requests.test.ts, reworded so that the page never moves after a press: "never scrolls the page after a press" (SV-61) and the five bwxxm5dg `pressThen` tests. Those tests check that the page around the card does not move by the card's doing, in a host whose frame grows. A second script of about 30 lines can make the frame follow the card's height (tried in #109). But the fault it would catch is the card scrolling by itself, and a fixed frame shows that already.

#109 tried both, on main's card that still scrolled after a press. In the plain host, full screen, with spacers so that the Inspector's page scrolls around its fixed frame, the page stayed where it was (640 to 640) and the card's own document scrolled (409 to 1250). In a growing frame the card's document did not scroll (0 to 0) and the page did (449 to 1185). It is the same scroll, seen from a different place. The plain host's check that nothing moves under the pointer after a press catches it, so the growing frame and a `grows` option are left out. `settled()` needs no wait for a frame height either. If a later test is about a page that scrolls around a growing frame, as in Claude, that test asks for it then.

**Each remaining file** (tests in it; what goes where):
- **session-view.test.ts** (9): plain host, all of it. It is about the real server. The 2025 front and `page.locator("select")` of basic-host go: read `server.listed`. Its follow-up, pull requests and login that may only read run as they are.
- **session-page.test.ts** (41): plain host for the states, the list, the keyboard, the 30-second pace, and the reads that stop while scrolled away (the spacer works there). The script with a width for the tests at 320 (a title of 400 letters) and at a phone size, and for the screenshots at 390. Its clock tests run in either, as nsd7ar15 does.
- **delete.test.ts** (31): plain host for the box, its words, the reads, the refusals, a second card and one opened again. The script with a width for the touch tests at 320, 390 and 900 and for nothing above the line moving at 390 and at 200% text. It also covers the note for the model that names the delete (a host that takes notes).
- **every-button.test.ts** (4): the script. Its table presses Discuss in chat (a host that takes messages) at 390 with a finger and at 900 with a mouse. After the other session changes it, and after 3pz7fnkr.
- **follow-up.test.ts** (35): plain host for the worked examples, one call for a double click, Return twice, a click while the call is out, text byte for byte, and typing slowly through reads. The script with a width for the keys on a phone and the screenshots at 390. After the other session changes it.
- **pull-requests.test.ts** (32): plain host for the closed line, the field, each action with its answers, one click at a time, a stale record, Refresh, focus and the server words. The six page-scroll tests (SV-61 and the five bwxxm5dg) run in the plain host too, with one change: in a fixed frame the scroll that could move is the card's own and not the page's, so each reads the card document's scroll and where the pressed button is, next to the page's. The script with a width for 390, 390 at 200% and long names.

**What goes at the end:** prepare-basic-host.sh, patch-basic-host.mjs and basic-host.ts; in ci.yml the ext-apps line of "Find the versions", "Cache basic-host" and "Build basic-host"; the 2025 front of real-server.ts; `legacy: "stateless"`, `unwrapSse` and CORS in fixture-server.ts; the basic-host lines of scripts/suites-note.mjs, core/src/testing/suites.ts, emulator-packages.test.ts, vitest.config.ts and docs/testing.md.

## Done when
- Step 1: discuss-note.test.ts runs in the Inspector with every assertion it had. A test opens the real server card in the 2026-07-28 protocol and follows a turn to its end. Each switch of the host (lacks, refuses, never answers) was shown once to turn a test red when it has no effect. The browser and CLI tests use one pinned Inspector version. The card is tested in the plain host as it is published: the list and a turn, a follow-up, a pull request and a delete with the record as proof, no Discuss in chat, no note tried, and everything reachable in the fixed frame inline and full screen.
- Step 2: every remaining file runs in the Inspector by the rule above: the plain host by default, the script only for a test about a host that behaves in a certain way. prepare-basic-host.sh, patch-basic-host.mjs, basic-host.ts, the basic-host build and its cache in ci.yml, the 2025 front in real-server.ts and the 2025 workarounds of fixture-server.ts that no file needs are gone, and docs/testing.md and scripts/suites-note.mjs no longer name basic-host.
- `ci` is green on the last commit of each step pull request.
