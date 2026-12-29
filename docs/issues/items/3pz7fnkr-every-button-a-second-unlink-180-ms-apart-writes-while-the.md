# every-button: a second Unlink 180 ms apart writes while the button is off

## Goal
Find out whether the card writes for a press of an Unlink that is off, or whether the test's reading races, and fix that one.

## Notes
`packages/mcp/test/browser/every-button.test.ts` > "presses each button once for one press, in every way, at 900 pixels with a mouse and at 390 with a finger" fails in basic-host with: `an Unlink that was accepted while the record still lists the pull request › #pulls [data-act=unlink] (Unlink) › two-180 at 900 pixels with a mouse: a button that was off wrote`. Seen on main at 4781337 (run 52477604270, browser tests 3/4) and on pull request #109 at 05c9ad8, which does not touch that file or the card. Another session is changing every-button.test.ts now.

## Done when
- The cause is named: the card or the test.
- That test passes in five runs in a row of browser tests on CI.
