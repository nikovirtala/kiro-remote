# 2.2 Try a delete again until Kiro confirms it

## Goal
A session is `deleted` when Kiro says so, a delete that fails is tried again for 24 hours, and then the record is closed as `unconfirmed`.

## Notes
DL-17, DL-18, DL-19, DL-20, DL-25 and DL-27. Design sections 5.5 and 5.6. The bridge's delete, `deletedReason` in the types, the schemas and its readers, and the metrics for a call that Kiro did not confirm and for `unconfirmed`. **Find out first** whether the Lambda event source keeps a visibility timeout that the function sets for its own message on a FIFO queue, from AWS's documentation and on the emulator. If it does not, the waits of the design don't hold, and the task stops there with what it found.

## Done when
- The worked example of the hour in which Kiro is down is a test with a clock, with the attempts at the times it gives
- Confirmed by `session/load` after a failed call; closed at once without a Kiro id or a usable key; `unconfirmed` for an attempt that fails after 24 hours and not before
- A failed read of the key is tried again
- A retry of a delete with its key answers success for `unconfirmed`, and the "not found" text says to look in Kiro Web
- The visibility timeout is set on the emulator, and a failing call to set it leaves the 15 minutes
