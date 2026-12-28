# An accepted click on pull requests stays shown when a record read was already out

## Goal
When a call on pull requests (link, unlink, wait, stop) is accepted while a read of the record is already out, the card still reads the record once more after that read, so the click is decided and the rows show what the record says.

## Notes
**Tests that fail now and then because of this** (packages/mcp/test/browser/pull-requests.test.ts):

- `the pull requests in basic-host > link > is not confirmed when no answer comes: Try again sends the same key once, and Discard frees the others`, and the same test under `wait`, `unlink` and `stop`. The `link` and `wait` ones failed locally.
- `the pull requests in basic-host > moves no button of this part by a click, a read or an answer, at 390 pixels with text at 200%`. It failed once in 5 local runs under load: the row stayed listed after an unlink's Try again.

**Cause.** The card does ask for a record read when a call is accepted: `wake("accepted")` calls `acted()` in packages/mcp/src/view/state.ts, which sets `recordWanted` and `recordNow`. But if a record read is already out, its answer clears both in `recorded()`, although that read began before the request and cannot show the call's effect. After that, `schedule.ts` does not read the record again, because no call is unanswered (`actingSince`) and nothing wants the record. The browser trace shows this: Try again sent kiro_link_pull_request and a kiro_get_session 4 ms apart, and then only kiro_view_activity came, every 3 s.

**Reproduced with the real Follower and a FakeClock**, with activity reads answered in 100 ms and record reads in 200 ms, and a link answered after the given time. A reviewer found, and I confirmed, that calls of 150, 250 and 3,500 ms stay shown 20 s later (`pullShown` is not null), and calls of 50, 100, 350, 500 and 3,300 ms do not.

**Likely repair**, checked with a throwaway patch that is not committed: keep the request while a record read that began before it is out. Remember the order of the last request and of the start of the read that is out, and let `recorded()` clear `recordWanted` and `recordNow` only for a read that started after the request. With that patch, none of the eight call times stayed shown.

**What a person sees.** "Linked me/tool#7." (or "Unlinked…", "Waiting for…", "Stopped waiting…") stays at the end of the pull requests. The row is missing after a link or wait, or still listed after an unlink or stop, until a turn starts or ends, the person chooses Refresh, or another action makes the card read the record. The other buttons work.

## Done when
A unit test with the Follower and a FakeClock (activity 100 ms, record 200 ms) shows that a call answered after 150, 250 or 3,500 ms is decided by a record read sent after it. The browser tests named above pass 20 times in a row.
