# Run the card's browser tests in the MCP Inspector instead of basic-host

## Goal
The browser tests of the session card run in the web client of the MCP Inspector (`@modelcontextprotocol/inspector`, a pinned dev dependency of mcp) instead of a basic-host that is cloned, patched and built. The Inspector is kept alive by others, speaks 2026-07-28 and says when an app is ready.

## Notes
Two steps. Step 1 (#109) proves it on discuss-note.test.ts, the file that asks most of a host. It builds the host module that the others use (`packages/mcp/test/browser/card-host.ts`) and adds the tests of the card in the plain host (`plain-host.test.ts`). Step 2 moves the other files and removes basic-host.

**Why the Inspector, and why all files.** The MCP Apps protocol moves fast. The Inspector follows it release by release, where a host of our own would fall behind. And the card is not made for Claude alone: it has to work in a host that does less or does it differently. So the card is tested in the Inspector as it is published, with nothing of ours between them.

**The rule for step 2.** A test needs the script that stands between the card and the host only when it is about a host that behaves in a certain way: one that takes messages or notes, refuses, never answers, lacks a capability, or gives the card a frame of another size. That last one covers a phone width, or a frame that grows with the card in a page that scrolls around it, as Claude and basic-host do. Every other test runs in the plain host (`newCard({ plain: true })`), inline (332 by 550) or full screen (1008 by 750). That keeps the script small, and the card is not tested against our own idea of a host. A test that names 900 pixels only as a desktop width runs full screen in the plain host. A test about a given width (320 or 390, a phone, text at 200% there) asks the script for that width.

**The plain host as it is** (step 1, `plain-host.test.ts`, real server, 2026-07-28). It declares neither `message` nor `updateModelContext` and keeps the frame at its own size. In it the card:
- shows the list, opens a session, follows a running turn to its end and goes back;
- sends a follow-up, links and unlinks a pull request and deletes the session, with the record as the proof;
- shows no Discuss in chat and nothing in its place;
- tries no note for the model;
- scrolls inside the frame, inline and full screen, with nothing wider than it, every visible control reachable whole and uncovered (the delete box open too), and the outcome of a press brought into view.

No fault of the card was found there.

**A frame that follows the card.** Tried in #109 in the sandbox. A second script in the host page sets the frame height on each `ui/notifications/size-changed` and lets every box above the frame grow, in about 30 lines, without the Inspector knowing. With it the bwxxm5dg page-scroll tests of pull-requests.test.ts pass, and turn red when the card scrolls the page against the person, as they do in basic-host. A spacer prepended to the host page takes the card out of view, with or without it. It becomes one of the script behaviours (`grows: true`, a host like Claude), and not the default. `settled()` then waits for the frame height to match the card document height as well as for the frame to stop moving.

**Each remaining file** (tests in it; what goes where):
- **session-view.test.ts** (9): plain host, all of it. It is about the real server. The 2025 front and `page.locator("select")` of basic-host go: read `server.listed`. Its follow-up, pull requests and login that may only read run as they are.
- **session-page.test.ts** (41): plain host for the states, the list, the keyboard, the 30-second pace, and the reads that stop while scrolled away (the spacer works there). The script with a width for the tests at 320 (a title of 400 letters) and at a phone size, and for the screenshots at 390. Its clock tests run in either, as nsd7ar15 does.
- **delete.test.ts** (31): plain host for the box, its words, the reads, the refusals, a second card and one opened again. The script with a width for the touch tests at 320, 390 and 900 and for nothing above the line moving at 390 and at 200% text. It also covers the note for the model that names the delete (a host that takes notes).
- **every-button.test.ts** (4): the script. Its table presses Discuss in chat (a host that takes messages) at 390 with a finger and at 900 with a mouse. After the other session changes it, and after 3pz7fnkr.
- **follow-up.test.ts** (35): plain host for the worked examples, one call for a double click, Return twice, a click while the call is out, text byte for byte, and typing slowly through reads. The script with a width for the keys on a phone and the screenshots at 390. After the other session changes it.
- **pull-requests.test.ts** (32): plain host for the closed line, the field, each action with its answers, one click at a time, a stale record, Refresh, focus and the server words. The script with `grows: true` for the bwxxm5dg tests of the page where the person left it, and with a width for 390, 390 at 200% and long names.

**What goes at the end:** prepare-basic-host.sh, patch-basic-host.mjs and basic-host.ts; in ci.yml the ext-apps line of "Find the versions", "Cache basic-host" and "Build basic-host"; the 2025 front of real-server.ts; `legacy: "stateless"`, `unwrapSse` and CORS in fixture-server.ts; the basic-host lines of scripts/suites-note.mjs, core/src/testing/suites.ts, emulator-packages.test.ts, vitest.config.ts and docs/testing.md.

## Done when
- Step 1: discuss-note.test.ts runs in the Inspector with every assertion it had. A test opens the real server card in the 2026-07-28 protocol and follows a turn to its end. Each switch of the host (lacks, refuses, never answers) was shown once to turn a test red when it has no effect. The browser and CLI tests use one pinned Inspector version. The card is tested in the plain host as it is published: the list and a turn, a follow-up, a pull request and a delete with the record as proof, no Discuss in chat, no note tried, and everything reachable in the fixed frame inline and full screen.
- Step 2: every remaining file runs in the Inspector by the rule above: the plain host by default, the script only for a test about a host that behaves in a certain way. The script can give the card a frame that follows its height in a page that scrolls (`grows`), and `settled()` then waits for the frame to match the card height. prepare-basic-host.sh, patch-basic-host.mjs, basic-host.ts, the basic-host build and its cache in ci.yml, the 2025 front in real-server.ts and the 2025 workarounds of fixture-server.ts that no file needs are gone, and docs/testing.md and scripts/suites-note.mjs no longer name basic-host.
- `ci` is green on the last commit of each step pull request.
