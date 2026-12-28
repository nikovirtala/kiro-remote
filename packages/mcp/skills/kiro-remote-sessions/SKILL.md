---
name: kiro-remote-sessions
description: Hand coding work on a GitHub repository to a Kiro cloud session through the kiro_* tools of this server. Use when asked to start a Kiro session, delegate a coding task to Kiro, check on, follow up with or read the result of a Kiro session, link or wait for its pull requests, or delete it. Covers the launch, wait and transcript loop, cloud-session limits, safe retries and pull request linking.
---

# Handing coding work to a Kiro cloud session

A Kiro cloud session is an agent working in its own sandbox on one or more GitHub
repositories. It works on its own time: you launch it, wait for it and read what
it wrote. Without the Tasks extension nothing is pushed to you, so you poll its event
log; with it, your client waits on a task (see "Clients that support Tasks").

## The loop

1. **Launch.** `kiro_launch_session { prompt, repos: ["owner/name"], title?, idempotencyKey }`.
   Write the prompt as a complete task: the agent has no other context. The answer
   is `{ sessionId, turnId }`: `turnId` is the id the first turn will run under.
   The session's status is `provisioning` while the sandbox starts. Keep both.
2. **Wait.** `kiro_wait_for_events { sessionId, after: 0 }`. The server holds the
   request until at least one event newer than `after` exists, or about 20 seconds
   pass and it returns an empty page. Pass the answer's `nextCursor` as the next
   `after` and call again. Never reuse an old cursor: you would read events twice.
3. **Read.** `kiro_get_transcript { sessionId }` returns the agent's text, one entry
   per turn. Use it for the answer; use the events to know when it is ready. An answer
   with `held: true` was read while some events were still being stored, so its text may
   be partial: read it again after a few seconds.

Repeat step 2 until the work has finished (below), then read the transcript.

### What `turnStatus` says

Every wait answer carries `turnStatus`:

| `turnStatus`          | Meaning                                                         | You do                        |
| --------------------- | --------------------------------------------------------------- | ----------------------------- |
| `provisioning`        | The sandbox is starting; no turn has run yet.                   | Keep waiting.                 |
| `running`             | A turn is running.                                              | Keep waiting.                 |
| `idle`                | No turn is running; the session accepts a prompt.               | Read, then decide.            |
| `awaiting_permission` | Cloud turns never ask for permission, so you should not see it. | Treat as `running`.           |
| `null`                | The session has `failed` or was `deleted`.                      | Stop; see `kiro_get_session`. |

The work is finished when `turnStatus` is `idle` **and** you have seen a
`turn.completed` event (the agent finished) or a `turn.failed` event (the turn
failed). `idle` alone is not enough: right after you send a prompt the session can still
read `idle` until the bridge has picked the prompt up. A `turn.failed` event whose `rawType` is `operation_rejected` or
`queued_prompt_failed` refuses one command and does not end the running turn.

To wait without reading the agent's text, filter:
`kiro_wait_for_events { sessionId, after, types: ["turn.completed", "turn.failed"] }`.
The cursor then jumps to the last matching event, which is what you want. The wait finds a
matching event however long the log is. A wait that has looked through a very long log without
finding one answers at once with no events and a `nextCursor` ahead of `after`: pass it on and
call again.

### Limits of one wait

- At most **20 seconds** per call. An empty answer is normal: call again.
- At most **30 events** and **8000 characters** of `text` per answer, with
  `eventsTruncated` / `textTruncated` and the dropped counts.
- `nextCursor` follows the **events** returned. Text cut by the 8000 character cap
  is not offered again by the next wait. When `textTruncated` is true, read the
  full text with `kiro_get_transcript`.
- `kiro_get_transcript` also lists a turn that is still running, with the text so
  far. Do not treat it as final until the turn has ended.

See [the turn loop](references/turn-loop.md) for the event types and a worked poll.

## Follow-ups

`kiro_send_prompt { sessionId, prompt, whenBusy: "queue", idempotencyKey }`.

Always set `whenBusy: "queue"`. The default, `steer`, fails in the call on a busy
cloud session (`steer_unsupported`), because a running cloud turn takes no extra
prompt. With `queue` the prompt runs as its own turn after the one in front of it,
and the answer holds that turn's id. A session is busy while a turn runs and while
prompts are queued. `reject` refuses a busy session; use it only when you would
rather drop the prompt than wait. A queued prompt ends as a turn or as a visible
`turn.failed` event, and `kiro_get_session` lists the queue with each prompt's
status and failure reason.

### Clients that support Tasks

If your client supports the MCP Tasks extension, `kiro_launch_session` answers with
a task for the session's first turn instead of `{ sessionId, turnId }`, and
`kiro_send_prompt` with a task for the turn instead of `{ turn }`, whatever its
`whenBusy`. `kiro_delete_session` answers with a task ("The session is being
deleted.") that completes once the session is deleted (or unconfirmed, with `unconfirmed: true`), so you know when you can launch again.
`kiro_wait_for_pull_request` answers with a task that completes when the pull
request merged or closed and the wake turn it caused has finished, with the
outcome and that turn's text: wait on one session's merge to start the next. The client
polls the task on its own, and the tool result you receive is the turn's final text
plus `structuredContent { sessionId, turnId, status, text, incomplete? }` (the text is in both):
the same text `kiro_get_transcript` gives for that turn. When the turn's last event was not
found, `incomplete` is `true` and the text ends with a line that says it may be incomplete:
treat it as partial and read `kiro_get_transcript` again later. You then skip `kiro_wait_for_events` and
`kiro_get_transcript` for it. A turn that fails is a failed task whose error names
the reason. A launch's task says the sandbox is starting until the first turn
runs; its `sessionId` is in the result. The wait and transcript loop is for
clients without Tasks. A call refused outright (a `steer` or `reject` to a busy
session, a launch over the session limit or outside the allowed repos) is a tool
error, with no task.

## Retrying safely

Every tool that changes something takes `idempotencyKey` (1 to 128 characters from
`A-Z a-z 0-9 . _ ~ : -`). Make one key per logical call and send the **same** key on
every retry of it: the call then runs at most once in 24 hours and a retry returns
the first result. A new key for the same intent runs the call again, which launches
a second session or sends a second prompt. The same key with different arguments is
refused. A call that failed is not stored, so a retry with its key runs again.
Read-only tools take no key.

A retry may reach the server while the first call is still running (a dropped
connection is the usual reason to retry). The server then waits a few seconds for the
first call and returns its result. If the first call is still running after that, the
retry fails with `idempotency-key-in-progress` (REST: 409 with that `type` and `reason`;
over MCP the error text starts with it). That is not a failure of the call: **send the
same key again**, after a few seconds, until you get a result. Do not use a new key,
which would run the call a second time. A call whose first run died halfway is
finished by the retry with the same key, without a second effect, once the first run's
hold on the key has run out (about half a minute); the retry gets the result the first
call would have given, without a second effect: a link or a wait the first run made is
still answered as made, an unlink or a stop waiting it carried out is still answered as
done, and a command it sent is not sent twice, even if someone changed the link or the
wait in between. Two answers cannot be rebuilt: a link or a wait that already existed
when the first call came is answered from its state at the retry, and
`kiro_set_config`, `kiro_cancel_turn` and `kiro_answer_permission` answer "session not
found" when the session was deleted in between.

## Pull requests

The agent opens pull requests itself. Usually the session is linked to its PR
without your help; check `links` in `kiro_get_session`. To link one by hand use
`kiro_link_pull_request { sessionId, pr: "owner/repo#12" }`, and to wake a session
when a PR it depends on merges or closes use `kiro_wait_for_pull_request`. Both
need the server's GitHub feature; without it they fail with a capability-unavailable
error (HTTP 501 behind the tool).
See [pull requests](references/pull-requests.md).

## Cloud sessions: what does nothing

These tools exist but have no effect on a cloud session. Do not rely on them:
`kiro_set_config` (a logged no-op), `kiro_list_permissions` (always empty) and
`kiro_answer_permission` (nothing to answer: cloud turns never ask), `kiro_cancel_turn`
(refused while a turn runs; the turn finishes), `kiro_adopt_session` (rejected) and
`kiro_list_models` (returns no models). Their calls can still answer success; the
refusal shows up later as a `turn.failed` event with `rawType: "operation_rejected"`.
See [cloud sessions](references/cloud-sessions.md).

## Cleaning up

`kiro_delete_session { sessionId, idempotencyKey }` answers `status: "deleting"` at once. It
does not wait for a turn: a turn that is running is ended within about a minute and fails with
`session_deleted`, so its work in progress is lost, and work under way may still have reached GitHub
(a push or a pull request): look at the repository before you rely on it. From the answer on, the
session reads `deleting: true` in `kiro_get_session`, `kiro_list_sessions` and
`kiro_wait_for_events`, and it refuses a prompt, a link, a wait or any other change with the reason
`session_deleting`: stop, do not retry. Deleting it again, unlinking and stopping a wait still
work. The session counts toward your limit until it is `deleted`, which takes about a minute when
Kiro answers. When Kiro does not confirm the delete, the server tries again for up to 24 hours, and
the session reads `deleting: true` all that time. If Kiro never confirms, the session reads `deleted`
with `deletedReason: "unconfirmed"` (`kiro_get_session` says "not found ... look for the session in
Kiro Web"): it may still exist and run in Kiro, so tell the person to delete it in Kiro Web. A user can have at
most 10 active sessions (`provisioning`, `running` or `idle`), and a launch beyond
that fails, so free slots you no longer need. Queued prompts of a deleted session
fail with reason `session_deleted`. Delete only sessions you launched for this task, and not while
a turn you still want is running.

**A merge may already clean the session up.** When `kiro_capabilities` reports
`server.github.autoCloseOnMerge: "after_turn"`, the server deletes a session after
its post-merge turn completes. `kiro_get_session` says it for one session:
`closesOnMerge: true` means the setting is on and a linked PR is open or unknown.
Don't delete such a session and don't offer to: the merge cleans it up, and the
session's `not found` after the merge is expected (see
[pull requests](references/pull-requests.md#what-wakes-the-session)).
`closesOnMerge` is an expectation, not a promise: the session stays when the
post-merge turn fails, when prompts are still queued (the close waits for the
queue), when a turn is running (a prompt you send after the merge is never cut off
by the close: the close waits for that turn and is decided again after it), or when
a PR is still open after the merge, also one that a later turn opened. If `autoCloseOnMerge` is `off`
or `server.github.enabled` is `false`, nothing deletes sessions for you.

Delete a session yourself only when:

- it has no linked PR and you have read its result,
- its PR was closed without merging (the server never closes on that),
- its PR merged and `autoCloseOnMerge` is `off` or `server.github.enabled` is `false`
  (nothing else deletes it; read the post-merge turn first, if there is one), or
- the work is abandoned.

Decide that yourself; it is not a question for the user.
