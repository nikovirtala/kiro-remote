# On a long list, what came of a press on pull requests can be below the edge of the screen

## Goal
A person sees what came of a press on pull requests without anything scrolling, also on a phone with a long list.

## Notes
The card no longer scrolls the page by itself (SV-61): follow-place.ts, which brought the place into view 450 ms after a press, moved the rows under a pointer that stood still, and the next click unlinked another pull request (PR #110). The cost is what bwxxm5dg had repaired: on a long list the place at the end of the pull request part is below the screen's edge again, as before #106. An idea, to be decided here: the result stands directly under the row or the button that was pressed, so that nothing scrolls and nothing at or above the pointer moves.

## Done when
Decided how what came of a press is shown where the person is, with nothing at or above the pointer moving; a browser test on a list longer than the screen at 390 and 900 pixels that it is in view and that every-button.test.ts passes
