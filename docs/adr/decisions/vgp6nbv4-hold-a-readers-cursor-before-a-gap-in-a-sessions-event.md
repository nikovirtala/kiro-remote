# Hold a reader's cursor before a gap in a session's event numbers

## Context
`Repository.appendEvent` takes the next number on the session's META and writes the event afterwards, with an S3 write in between for a payload over 64 KB. The bridge, and the API or the GitHub consumer, write events of one session at the same time, so event n+1 can be stored before event n. A reader that moves on with "the last seq I got" never reads n. The session view's read held its cursor before such a gap (issue 1n45r0b1), and the events long poll (`readEvents`, behind GET /v1/sessions/{id}/events and `kiro_wait_for_events`) did not (issue gmpedctx).

## Decision
Every reader that passes a cursor on to its next read stops before a gap in the event numbers until the event after the gap is `EVENT_GAP_WAIT_MS` (20 seconds) old by its `ts`, by one rule: `untilGap` in `packages/core/src/service/event-gap.ts`. The rule looks at all events of the range, before a type filter applies. A long poll treats events behind a gap as nothing new: it waits at its usual pace and answers at its deadline with an empty page and an unchanged cursor. An answer that stops before a gap says `held: true`, and `finalTranscript` waits for a gap instead of ending before it. A new reader of the event log that keeps a cursor uses `untilGap`, or reads in a way that does not move past a number it has not seen (a reader that scans a whole turn after the turn has ended, and writes of the same turn are sequential, does not need it).

## Scope
`readEvents`, `readActivity`, `finalTranscript`, `untilGap` and the events route and tools that return their answers.

## Consequences
No event is skipped by a poller that passes `nextCursor` on, at the price of a delay of up to 20 seconds for the events behind a gap whose missing event never comes (its writer died between the two writes). One DynamoDB Query per look, as before: a type filter reads the whole range as it did, and a projection would not lower the read capacity. A client sees `held: true` and empty answers with the cursor unchanged. A writer that takes longer than 20 seconds loses its event to readers that have moved on; the number is a guess over a DynamoDB put and an S3 put with retries. Open question: whether the numbers should instead be made gapless in the write (for example one transaction for the number and the event), which would remove the wait at the cost of a write path change and a payload put to S3 before the number is taken.
