# Say on the session card and in the activity read that a delete was not confirmed

## Goal
The session card says that a session whose delete Kiro did not confirm may still exist in Kiro Web, in place of only "This session was deleted."

## Notes
Found in the review of pull request 97. A session closed as unconfirmed (ADR 25z69sk5) reads `deleted` with `deletedReason: "unconfirmed"` in the list and the state read, but the activity read (core readActivity, kiro_view_activity) does not carry the reason, so the card in packages/mcp/src/view cannot say it. Two other sessions change that directory: do it after they merge. Searched the issues: none covers it (tzdn7fh4 is about the skill and the tool description).

## Done when
- The activity read carries deletedReason for a deleted session
- The card says that the session may still exist in Kiro Web when it is unconfirmed, and keeps its words for the others
- A test for each
