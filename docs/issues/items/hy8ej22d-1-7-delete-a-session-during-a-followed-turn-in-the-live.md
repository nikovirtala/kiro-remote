# 1.7 Delete a session during a followed turn in the live harness

## Goal
The live end-to-end harness deletes a session in the first minutes of a turn and checks what the design promises.

## Notes
DL-9 on the real stack. Design sections 7 and 9. In `e2e/src/steps.ts`, beside the steps that exist, and in `docs/testing.md`.

## Done when
- The step starts a turn with a long command, deletes the session, and checks `deleting`, the minute, the turn's end and that no `turn.completed` came
- It passes against the harness's fakes, and fails when the fake never deletes
