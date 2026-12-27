# A cut connection in basic-host is said as 'No usable answer came'

## Goal
When the connection drops during an action, the card says that the connection was lost, in every host the view is tested in.

## Notes
Found in task 2.4 (m8wwpgp1). In basic-host, ext-apps 2.2.0, a tools/call whose HTTP connection the server cuts reaches the page as a rejection with a numeric `code` and a `message`. `failureOf` in `packages/mcp/src/view/actions/errors.ts` reads every such rejection as a JSON-RPC error from the server (`protocol-error`), and `classifyFailure` then finds no rule and gives `unrecognised`. The click is still "not confirmed", which is right and safe, but the card says "No usable answer came." where "The connection was lost before an answer came." is meant. It is the same for a follow-up and for the four pull request actions. Seen in the `not-confirmed-*.png` screenshots of 2.4. The fix needs the code that basic-host gives a transport failure told apart from a code that the server sent.

## Done when
- A cut connection in basic-host says "The connection was lost before an answer came." for a follow-up and for a pull request action
- A JSON-RPC error that the server sent (insufficient_scope) is still a refusal
- A test in packages/mcp/test/browser holds both
