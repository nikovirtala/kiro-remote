# Finish a retry after a death for link, unlink, wait, stop waiting, set config, cancel, answer permission and steer

## Goal
A retry with the same idempotency key after the function died halfway has one effect, also for the calls that reserve no ids yet.

## Notes
?21 (s2e11hq8) reserves the key before a call runs and keeps the ids of launch, adopt, prompt and delete on the reservation, so their retry after a death finishes under the same ids. The other keyed calls only gain the overlap protection:

- **Link, unlink, wait, stop waiting:** a retry after a death whose write went through answers an error for a call that worked (the link exists and the retry gets 200 instead of 201; unlink answers "not linked"; stop waiting answers "not waiting"). The effect is not doubled, but the answer is wrong. The retry has to tell its own earlier write (for example by recording the key on the row, or reading a recovered run as done when the row is gone).
- **Set config, cancel, answer permission, steer:** each mints a new command id per run, so a retry after a death can put a second command on the queue. The ids belong on the reservation, as for the delete command (`IdempotentRun`, ADR in the log: "Reserve an idempotency key before the call runs").

## Done when
- A test per call ends the first run before its write, after it and after the command, and the retry has one effect and answers as the first call would have
- docs/mcp.md ("Retrying safely") no longer needs to name calls that are excluded
