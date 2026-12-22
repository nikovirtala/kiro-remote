# Make the invitation email lead to a connected assistant

## Goal
A person who is invited to kiro-remote can follow the invitation email from the first line to a connected assistant.

## Notes
The email says "Sign in at <host>/", but nothing there signs anyone in: `/` answered 404 and has redirected to the README since b5f3d00. A sign-in only starts when an assistant (an MCP client) is connected, or with `kiro-remote login`. The email also does not mention the Kiro API key, which the connect page asks for.

`/` stays as it is: no sign-in page, and the same redirect.

## Done when
- The email says, in this order: connect the assistant to `<host>/mcp`, sign in with an emailed code, enter the Kiro API key, add a passkey at `<host>/passkeys/add`.
- A test takes every address on our own host out of the synthesized invitation and fails when the API does not serve it or sends it to the README. It fails with the old text.
- Tests hold `{username}` and `{####}` in the email and the SMS, and the length limits of both.
- docs/users.md, the other guides and scripts/invite-user.sh say the same as the email.
- `pnpm check` passes.
