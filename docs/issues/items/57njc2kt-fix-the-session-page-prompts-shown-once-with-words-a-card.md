# Fix the session page: prompts shown once with words, a card that says when it is behind

## Goal
A card shows each prompt once, in its place, with words that say where it stands. It never looks live when it is behind, and a deleted session keeps its title.

## Notes
Faults a review found: (1) a delivered prompt is dropped until its turn starts, isBusy is false and the next read is 30 s away; the first prompt of a launch shows no text; a prompt that failed in the queue shows twice (turn and queue item); an entry without a start time sorts after every later turn. (2) Reasons show as codes (not_sent, session_failed, session_deleted, ...). (3) The footer counts from the last answer, so a quiet turn past 13.5 minutes says 'Updated just now' beside a pulsing 'Running'. (4) A session opened from the list shows 'Kiro session' when it is deleted later. (5) Focus is lost after 'Load more'; a click on it during a read is dropped; the log re-announces a growing text; PullRef drops 'pr'; isNotFound matches 'ENOTFOUND' and 'Tool x not found'. (6) No test runs core's readActivity through the page's state.

## Done when
Each fault above is fixed and has a test by name; a test that drives core's readActivity through the page state passes and fails on main; pnpm check and the browser tests pass; the design text matches the page.
