# 1.9 Alarm on the number of dynamically registered clients

## Goal
The cleanup Lambda publishes the DCR client count as a metric, and an alarm fires when it passes a threshold, so a registration flood is noticed before it fills the quota.

## Notes
NCO-13 (SHOULD); design example D. Pick the alarm action from what the stack already has, and ask Niko in a comment if there is none. Threshold: 500, a tenth of the 10,000-client quota.

## Done when
- A construct test asserts the metric, the alarm and the threshold.
- `pnpm check` passes.
