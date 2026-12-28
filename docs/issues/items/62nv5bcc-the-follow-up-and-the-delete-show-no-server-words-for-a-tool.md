# The follow-up and the delete show no server words for a tool error that no rule knows

## Goal
A tool error that the card has no rule for shows the server's words in the follow-up and in the delete, as it does on pull requests.

## Notes
Left by PR #106 (bwxxm5dg), which did this for the pull request part. Since then the rules keep the server's words for code unknown-error (packages/mcp/src/view/actions/rules.ts, onFailed). followUpWords (actions/words.ts) now says 'The server answered with an error that the card does not know.' but does not show c.detail, and deleteClickWords (actions/delete-words.ts) still says 'No answer came'.

## Done when
Both parts show the server's words as text for unknown-error, say it as an answer with an error, and keep Try again with the same key; tests for both.
