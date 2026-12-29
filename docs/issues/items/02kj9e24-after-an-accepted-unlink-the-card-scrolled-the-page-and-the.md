# After an accepted Unlink the card scrolled the page, and the next click unlinked another pull request

## Goal
A second click after a press on pull requests never writes for another pull request than the first named.

## Notes
Live since #106 (bwxxm5dg). 450 ms after an accepted Unlink the card scrolled its place into view (follow-place.ts, main.ts). The rows moved under a pointer that stood still, another row's Unlink, which was on, came to stand under it, and the next click unlinked another pull request. It failed every-button.test.ts on main at 4781337 ('a button that was off wrote'). PR #110 first took it for a race in the test and made the test green by waiting PRESS_MS + 400 ms after the state's click, which stepped over the scroll; a fresh reviewer of #110 at 0dfb306 found the fault: with the pull request logged for each press, on a computer without load, the first click (#52001, off) at +333 ms, the page scrolled from 0 to 51 px, the second click (#52002, on) at +515 ms, and it was written; at 900 px with a mouse and answers 300 ms late, a second click after 500, 700, 1000 or 2000 ms unlinked the wrong pull request 8 of 8 times.

## Done when
The card never scrolls the page by itself after a press (SV-61); every-button.test.ts fails a write for another pull request than the first press named, presses twice 600 ms and 2 s apart on a list longer than the screen, and is red with follow-place.ts put back
