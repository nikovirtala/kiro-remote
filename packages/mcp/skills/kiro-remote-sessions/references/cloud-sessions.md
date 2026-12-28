# What a cloud session does not do

Every session this server launches is a Kiro cloud session. All the tools exist, but
some have nothing to act on there. A refused command is not reported in the call:
read the event log to see it.

| Tool                     | On a cloud session                                                                                                                                                                           |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kiro_set_config`        | Logged and ignored. The call answers `status: "configuring"`. Pick `model`, `effort` and `mode` at launch instead.                                                                           |
| `kiro_list_permissions`  | Always an empty list.                                                                                                                                                                        |
| `kiro_answer_permission` | Nothing to answer. Cloud turns never ask for permission.                                                                                                                                     |
| `kiro_cancel_turn`       | Answers `status: "cancelling"`, but a running turn is not stopped: a `turn.failed` event with `rawType: "operation_rejected"` follows and the turn runs to its end. Idle session: no effect. |
| `kiro_adopt_session`     | Rejected by the bridge (an `operation_rejected` event). Do not use it.                                                                                                                       |
| `kiro_list_models`       | Returns no models. That is expected; do not retry.                                                                                                                                           |
| `kiro_send_prompt`       | Default `whenBusy: "steer"` fails on a busy session with `steer_unsupported`. Use `"queue"`.                                                                                                 |

Because a cloud session takes no prompt while a turn runs, the way to stop a
runaway turn is not `kiro_cancel_turn`. Let it end, or delete the session: a delete ends the
running turn within about a minute (see below).

## A session that is being deleted

`kiro_delete_session` answers at once and does not wait for the turn. From then on the session
says `deleting: true` (in `kiro_get_session`, `kiro_list_sessions` and `kiro_wait_for_events`; the
field is left out otherwise), and `status` still says what it does. Every call that changes it is
refused with `session_deleting`: `kiro_send_prompt`, `kiro_link_pull_request`,
`kiro_wait_for_pull_request`, `kiro_set_config`, `kiro_cancel_turn` and
`kiro_answer_permission`. Do not retry them. Deleting again, `kiro_unlink_pull_request` and
`kiro_stop_waiting_for_pull_request` are accepted. The turn that was running ends as `failed` with
`session_deleted` within about a minute, the prompts still queued fail with `session_deleted`, and
the session then reads `deleted` and answers `session not found`. What the turn did not finish is
lost; what it pushed or opened before stays, and a push under way when the delete landed may have
arrived, so read the repository before you rely on it.

If Kiro does not confirm the delete, the server tries again without a call from you, for up to 24
hours, and the session reads `deleting: true` all that time. After that the session reads `deleted`
with `deletedReason: "unconfirmed"`, and `kiro_get_session` answers `session not found` with "its
delete was not confirmed by Kiro". It may still exist in Kiro and go on working: ask the person to
delete it in Kiro Web.

## A session deleted in Kiro

A session can be deleted outside this server, in the Kiro Web console. The server notices
by itself, when a call for the session fails because Kiro says it does not exist and
otherwise within about 6 hours. You then see `session not found` from `kiro_get_session`
(with "deleted outside kiro-remote" in the message), the session listed by
`kiro_list_sessions` as `deleted` with `deletedReason: "external"`, and any prompt you had
queued fail with reason `session_deleted_externally` (a `turn.failed` event). The slot is
free again. Do not retry the prompt on that session and do not try to delete it: launch a
new session if the work is still needed.

## No Kiro key

Your sessions run on the Kiro account of the login you are connected with. If the event
log says "no Kiro key could be read for this login",
the session or turn did not run and retrying does not help. Tell the person to connect the
assistant to kiro-remote again: the page after the sign-in asks for the key. Then send the
prompt again, or launch again if the session `failed`. Never ask for the key in the chat.

## Failures a tool call reports

A tool that fails returns an error result (`isError: true`) with a short message:

- The repository is not on the server's allow list: the launch is refused.
- You already have 10 active sessions (`provisioning`, `running`, `idle`): the launch
  is refused. Delete sessions you are done with and launch again.
- `session_deleting`: the session is being deleted (`deleting: true`). It takes no more prompts,
  links or waits. Launch a new session if the work is still needed.
- `session not found`: the id is wrong, belongs to someone else, or the session was deleted
  (by you, by an automatic close after a merge, or in Kiro: see above).
- `steer_unsupported` or `whenBusy=reject`: the session is busy. Send with `"queue"`.
- This idempotency key was already used for a different request: use a new key.
- `idempotency-key-in-progress`: the first call with this key is still running. Send the
  same key again; do not change it.

A token that lacks a tool's scope gets a protocol error with `insufficient_scope`
instead, naming the scope. That is not retryable by you: report which scope is missing.
