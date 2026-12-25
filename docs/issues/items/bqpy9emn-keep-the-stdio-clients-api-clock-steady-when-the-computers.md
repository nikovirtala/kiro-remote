# Keep the stdio client's API clock steady when the computer's clock is corrected

## Goal
`HttpClient.serverNow` (`packages/mcp/src/http-client.ts`) gives the API's time while the stdio program runs, also after the computer's clock is set right.

## Notes
Found in the review of pull request 76 (issue afpkng09), which left it out of scope.

`serverNow` adds the offset of the last answer's `Date` header to `Date.now()`, and never goes back from a time it gave. When the computer's clock is corrected while the program runs, `Date.now()` jumps, and the value it gave after the jump is held on to.

To reproduce: a computer whose clock is two hours behind runs `kiro-remote mcp`; one answer is read, so the offset is +2 h and `serverNow` is right. Then the computer's clock is set right: `Date.now()` moves two hours ahead, `serverNow` with it, and it stays two hours ahead after the next answer (which sets the offset to 0, but the held value is higher), until real time catches up or the program restarts.

Effect: a task whose turn has ended and whose last event is not read yet completes at once and is marked incomplete (the 20 seconds of `TRANSCRIPT_ENDING_WAIT_MS` are over by the wrong clock), and a task's 24 hours end two hours early.

A way to fix it: keep the server time of the last answer together with `performance.now()` at that moment, and count the time since that answer with `performance.now()`, which a correction of the computer's clock does not move.

## Done when
- `serverNow` is the API's time, within the second of `Date`'s resolution, after the computer's clock is set forward or back while the program runs, from the next answer on at the latest
- `serverNow` still never goes back
- A test moves the computer's clock (both directions) between two answers and fails without the fix
