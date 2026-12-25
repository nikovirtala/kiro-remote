# The events long poll can skip an event that is stored after a later one

## Goal
readEvents (GET /v1/sessions/{id}/events and kiro_wait_for_events) gives every event once: a page stops before a gap in the numbers that may still close, as readActivity does since 1n45r0b1.

## Notes
Repository.appendEvent takes the next number on the session's META and puts the event afterwards, with an S3 put in between for a payload over 64 KB. The bridge and the API or the GitHub consumer write events of one session at the same time (a session.info, a failed prompt's turn.failed), so event n+1 can be stored before event n. readEvents and queryEvents answer with what is stored, nextCursor is the last seq returned, and event n is never read by a poller that moves on. To show it: hold the DynamoDB PutCommand of the first of two appendEvent calls (a send wrapper that awaits a promise for the first EVT# put), let the second finish, call readEvents with after 0 and wait 0: it answers event 2 with nextCursor 2; release the first, and readEvents after 2 never gives event 1. The same holds for finalTranscript in packages/mcp/src/events.ts, which pages with that cursor. readActivity's untilGap and EVENT_GAP_WAIT_MS (packages/core/src/service/activity.ts) are a way to fix it; the long poll must then not return at once for events it cannot give yet.

## Done when
A test that holds the first of two event puts shows readEvents giving both events once, over the in-process client and REST; a gap that never closes holds the cursor for at most the chosen wait.
