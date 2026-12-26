# Close the small faults of the session view's page

## Goal
The list says when a running session last did something, and the four small faults that the review of pull request 77 left are gone.

## Notes
Seen in Claude on the day the view went live, and in the last review round of pull request 77. All are in `packages/mcp/src/view`, except the first, which also needs a time that the server gives.

1. **"Running, updated 20 minutes ago"** for a session that works all the time. `updatedAt` moves when the session's record is written, which happens at the start and the end of a turn, not with each event. The list needs the time of the last event, or words that don't sound like the session is stuck, such as how long the turn has run.
2. `followList` (render-list.ts): with 101 to about 199 sessions, a new one that arrives while "Load more" runs is counted among the loaded ones, and the focus goes to it at the top. The refresh itself reads the last page then, so the branch for this is never reached. The tests use 12 rows; it needs pages of 100.
3. `quietFrom` (fresh.ts): when the server's clock is ahead of the page's, a silent turn still pulses, because its start lies in the future. The moment the card first saw the turn running is on the page's own clock and is enough.
4. `followUp` (render-list.ts): two refreshes in a row that each bring one session announce it only once, because the text is the same.
5. Design 5.4, "Long turns lag", lists three moments that the quiet time counts from. The code has a fourth: the moment the card first saw the turn running.

## Done when
- A running session's row never says a time that makes it look stuck, with a test and a screenshot
- A test for each of 2, 3 and 4 that fails on today's page
- Section 5.4 names what the code counts from
