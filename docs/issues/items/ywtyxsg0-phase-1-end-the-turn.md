# Phase 1: End the turn

## Goal
A caller's delete is visible at once and ends the running turn, and nothing new starts after it.

## Notes
Tasks 1.1 to 1.3 change nothing that anyone sees. 1.4 is the one that turns it on.

## Done when
- On the deployed stack, a session is deleted in the first minutes of a running turn: `deleting: true` in the next read, `deleted` within a minute of the call, the turn `failed` with `session_deleted`, and no `turn.completed`
