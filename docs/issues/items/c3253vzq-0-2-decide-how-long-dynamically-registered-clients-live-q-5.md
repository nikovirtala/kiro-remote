# 0.2 Decide how long dynamically registered clients live (Q-5)

## Goal
Choose the age at which the cleanup Lambda deletes a DCR client.

## Notes
Design Q-5 and section 5.5. Cognito records no last-used time, so the age counts from creation. The design recommends 180 days, as the facade does today.

## Done when
- The age is in a comment on this issue.
