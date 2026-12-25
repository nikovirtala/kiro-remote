# A filtered events poll stops at the first 1 MB of events after its cursor

## Goal
`readEvents` with `types` gives the matching events that lie beyond the first DynamoDB page (1 MB) after the cursor, instead of answering empty with the cursor unchanged.

## Notes
`readEvents` reads one Query of the range after the cursor (at most 1 MB, `queryEventsPage` without a limit) and applies `types` to it. When that page holds no matching event the answer is empty and `nextCursor` stays at `after`, so the next poll reads the same page and a client that filters (for example `turn.completed`) never sees a matching event further on. Found while fixing gmpedctx; the answer of `queryEventsPage` has `more` (DynamoDB's `LastEvaluatedKey`). The cursor of a filtered answer has to stay where it was when nothing matches (the skill's "the cursor jumps to the last matching event"), so the fix reads the next page inside the poll, up to a bound, before answering.

## Done when
A test with more than 1 MB of events that do not match, then one that does, shows a filtered poll giving the matching one; the cost in reads of a poll with nothing new is unchanged for a log under 1 MB.
