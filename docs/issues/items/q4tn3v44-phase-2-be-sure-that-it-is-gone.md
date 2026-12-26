# Phase 2: Be sure that it is gone

## Goal
A session is `deleted` only when Kiro has confirmed it, and a delete that Kiro does not confirm is tried again.

## Notes
2.1 needs nothing from phase 1 and can start at once.

## Done when
- A test plays the hour in which Kiro is down (design section 7) and gets its attempts at the times the design gives, with one `deleted` at the end and no second call
- After the deploy, a real delete is confirmed, and the metrics for `unconfirmed` and for deletes sent again by the reconcile exist and stand at zero
