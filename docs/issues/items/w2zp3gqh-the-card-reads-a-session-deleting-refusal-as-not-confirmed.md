# The card reads a session_deleting refusal as not confirmed

## Goal
A follow-up that is refused because the session is being deleted is shown as refused, and the person is not told that it may have been sent.

## Notes
Found in task 1.4 (`9gb0zaa7`), which makes every call that changes a session refuse it with the reason `session_deleting` while it is being deleted. Over MCP the tool error's text starts with `session_deleting:` (as `steer_unsupported` does), and `TOOL_RULES` in `packages/mcp/src/view/actions/errors.ts` has no rule for it, so `classifyFailure` answers `unconfirmed` with the code `unrecognised`: the card says that the follow-up may have been sent and that only the same call with the same key may be repeated. The card does not offer a follow-up on a session that is being deleted, so it needs a click that was made just before the refresh that showed it. Task 1.4 left `packages/mcp/src/view` alone on purpose, because another pull request changes it. The fix is one rule, `{ kind: "refused", code: "session-deleting", start: /^session_deleting\b/ }`, with its words in `words.ts`, and a case in `view-actions-*`.

## Done when
- A follow-up refused with `session_deleting` is classified as refused, with words that say the session is being deleted
- A test for it
