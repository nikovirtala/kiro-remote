# Put a wake back when the inbox claim fails halfway

## Goal
A drain that fails while it claims the due wakes leaves none of them recorded as `delivered` without a prompt: each wake is either sent or `pending` again for the next drain.

## Notes
`drainInbox` (packages/core/src/service/inbox.ts) claims the due items with `claimInbox`, one after the other, and enqueues one prompt for all of them. The `try` that gives the items back with `releaseInbox` starts at the enqueue. When the claim of the second item throws (the change feed's writer gives up after its last attempt, or DynamoDB fails), the first item is already `delivered`, no prompt is sent, and the next drain sees only the second. The first wake is lost, and its status and its feed event say that it was delivered. Shown in the review of pull request 75 with a temporary test on the in-memory table: after the failure the first item is `delivered`, the second `pending`, 0 prompts sent; the next drain sends only the second. Pull request 75 makes the feed's writer give up less often, so it's rarer after it, and still possible. A worker that dies between the claim and the enqueue leaves the same state; say whether the fix covers that too.

## Done when
A test in which the claim of the second of two due items throws shows both items in the prompt of the next drain, and the feed holds no delivered event for a wake that wasn't sent, or one that a later event corrects.
