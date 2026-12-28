# Trying the REST API

The REST API is served by API Gateway + Lambda at base path `/v1`, with an
unauthenticated OAuth facade and discovery endpoints at the host root. The full,
authoritative contract is the OpenAPI 3.1 document at `<host>/openapi.json`.

The routes below come directly from the router
([`packages/api/src/router.ts`](../packages/api/src/router.ts)) and the facade
([`packages/api/src/facade.ts`](../packages/api/src/facade.ts)).

## Authentication

Every `/v1/*` route requires a **Cognito OAuth access token** as
`Authorization: Bearer <token>`. This is the token you get from
`kiro-remote login` (see [users.md](./users.md)); it is **not** a `ksk_`
Kiro API key (each login enters its own on the page after the sign-in, and only the bridge
reads it).

Your sessions run with your login's Kiro API key. When it cannot be read, a launch ends
`failed` and a turn `failed`, and the event log says "no Kiro key could be read for this
login" (`rawType: "kiro_key_unavailable"`).

Scopes gate access: reads need `sessions:read`, writes need `sessions:write`,
delete needs `sessions:delete`. A session is visible only to its creator's sub.

## Authenticated routes (under `/v1`)

| Method | Path                                                      | Notes                                                                                                                                                                                                                                                                                                                                                                                            |
| ------ | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| GET    | `/v1/capabilities`                                        | Advertised capabilities, `kiro-cli` version (`kiroCliVersion`, `null` until the caps publisher has run; see below), active session count, and `server`: `{ github: { enabled, autoCloseOnMerge } }`, what the server does on its own (`autoCloseOnMerge` is `after_turn` when it deletes a session after the post-merge turn; always `off` when GitHub is not deployed).                         |
| GET    | `/v1/models`                                              | Model ids the agent advertises.                                                                                                                                                                                                                                                                                                                                                                  |
| GET    | `/v1/sessions`                                            | List your sessions. Query: `status`, `limit` (default 20, max 100), `cursor`.                                                                                                                                                                                                                                                                                                                    |
| POST   | `/v1/sessions`                                            | Launch a session. Returns **202** `{ sessionId, turnId }`; `turnId` is the id the first turn runs under.                                                                                                                                                                                                                                                                                         |
| POST   | `/v1/sessions/adopt`                                      | Adopt an existing Kiro session. Body `{ kiroSessionId }`.                                                                                                                                                                                                                                                                                                                                        |
| GET    | `/v1/sessions/{id}`                                       | Fetch one session, with `links`, `waits`, its prompt `queue` and `closesOnMerge` (expect the server to delete it after a merge; see below).                                                                                                                                                                                                                                                      |
| DELETE | `/v1/sessions/{id}`                                       | Delete a session (needs `sessions:delete`). **202** at once, whatever the turn is doing; the running turn ends within about a minute ([what a delete does](#deleting-a-session)).                                                                                                                                                                                                                |
| POST   | `/v1/sessions/{id}/turns`                                 | Send a prompt. Returns **202**.                                                                                                                                                                                                                                                                                                                                                                  |
| GET    | `/v1/sessions/{id}/turns/{turnId}`                        | Fetch a turn. Also of your own deleted session: [see below](#a-deleted-sessions-turns).                                                                                                                                                                                                                                                                                                          |
| GET    | `/v1/sessions/{id}/state`                                 | The session's `{ id, status, updatedAt }`, a deleted session included: what a delete task reads. **404** for a missing session and for another user's alike.                                                                                                                                                                                                                                     |
| GET    | `/v1/sessions/{id}/waits/{owner}/{repo}/{n}/state?since=` | Where the session's wait for the PR stands, a deleted session included: `{ sessionId, pr, sessionStatus, waiting, wake }`, the wake created at or after `since` (ISO-8601, the wait's `createdAt`). What a wait task reads. **404** for a missing session and for another user's alike.                                                                                                          |
| GET    | `/v1/sessions/{id}/events`                                | Long-poll the event log. Query: `after=<seq>`, `wait=<0..20s>`, `types`. Returns `{ events, nextCursor, turnStatus }`, `held: true` when later events are stored but held back (see [the events log and gaps](#the-events-log-and-gaps)), and `deleting: true` while the session is being deleted.                                                                                               |
| GET    | `/v1/sessions/{id}/activity`                              | What the session view reads: steps, texts, turns, queue, status and a cursor, in one bounded read that does not wait. Query: `after=<seq>`, `turns` (repeat it). The owner's deleted session included. See [the session view's read](#the-session-views-read).                                                                                                                                   |
| POST   | `/v1/sessions/{id}/cancel`                                | Cancel the active turn.                                                                                                                                                                                                                                                                                                                                                                          |
| GET    | `/v1/sessions/{id}/permissions`                           | List permission requests. Query: `status=pending`.                                                                                                                                                                                                                                                                                                                                               |
| POST   | `/v1/sessions/{id}/permissions/{requestId}`               | Answer a permission. Body `{ optionId, consent? }`. 422 if `optionId` was not offered.                                                                                                                                                                                                                                                                                                           |
| PATCH  | `/v1/sessions/{id}/config`                                | Change `model` / `effort` / `mode`.                                                                                                                                                                                                                                                                                                                                                              |
| POST   | `/v1/sessions/{id}/links`                                 | Link a pull request by hand. Body `{ pr: "owner/repo#n" \| "<PR URL>" }`. **201** new, **200** already linked to this session, **409** linked to another session, **403** repo not in the session. `sessions:write`.                                                                                                                                                                             |
| DELETE | `/v1/sessions/{id}/links/{owner}/{repo}/{n}`              | Remove a PR link (**204**). `sessions:write`.                                                                                                                                                                                                                                                                                                                                                    |
| POST   | `/v1/sessions/{id}/waits`                                 | Wake the session once when a pull request it depends on, but does not own, merges or closes. Body `{ pr: "owner/repo#n" \| "<PR URL>" }`. **201** new, **200** already waiting, **403** repo not in `ALLOWED_REPOS`, **501** GitHub wake not deployed. The repo may differ from the session's repos. `sessions:write`. See [waiting for a pull request](./github.md#waiting-for-a-pull-request). |
| DELETE | `/v1/sessions/{id}/waits/{owner}/{repo}/{n}`              | Stop waiting for a pull request (**204**, **409** when it was not waited for). `sessions:write`.                                                                                                                                                                                                                                                                                                 |
| GET    | `/v1/events`                                              | The account's change feed: link and wait changes and every wake with its cause, in order. Query: `after=<cursor>` (default 0), `limit` (default 50, max 200). Returns `{ events, nextCursor, hasMore }`. `sessions:read`, your own events only. See [the change feed](./github.md#the-change-feed).                                                                                              |
| GET    | `/v1/github/unmatched`                                    | Recent GitHub deliveries for allowed repos that matched no session link. Query: `limit` (default 20, max 100). `sessions:read`.                                                                                                                                                                                                                                                                  |

**On cloud sessions.** Every session the bridge launches is a Kiro cloud
session, and some routes have no effect there:

- `GET /v1/models` returning no models is expected for cloud and autonomous
  sessions.
- `POST /v1/sessions/adopt` is accepted, but the bridge rejects the adopt.
- `PATCH /v1/sessions/{id}/config` is a logged no-op.
- `GET /v1/sessions/{id}/permissions` always returns an empty list, so there
  is never a pending request to answer: cloud turns never ask for permission.
- `POST /v1/sessions/{id}/cancel` is rejected while a turn is running and is a
  no-op when the session is idle.
- `POST /v1/sessions/{id}/turns` with `whenBusy: "steer"` (the default) is
  refused with **409** while a turn is running (`reason: "steer_unsupported"`).
  Use `"queue"` to run the prompt after the turn, or `"reject"` and send it once
  the turn settles.

A rejected cancel appears in `GET /v1/sessions/{id}/events` as a `turn.failed` event
with `rawType: "operation_rejected"`. See
[Operations cloud sessions do not support](./deploy.md#operations-cloud-sessions-do-not-support).

### The prompt queue (`whenBusy` on `POST /v1/sessions/{id}/turns`)

A session is **busy** while a turn runs and while prompts are queued. Every
prompt the call accepts is on the session's queue under the `id` it answers with
before the call returns, whatever its `whenBusy`, and so is a new session's first
turn: `GET /v1/sessions/{id}/turns/{turnId}` can read it at once, and the session
is busy from that moment.

- **`queue`**: **202** `{ id, status: "queued" }` for a busy session. The prompt
  is stored on the session's queue under `id` before the call returns, and runs as
  its own turn with that id, after the turn in front of it. The prompts of a
  session run oldest first, one at a time, each **once**. A prompt ends as a turn
  or as a visible failure, never silently.
- **`reject`**: **409** for a busy session (a running turn, or prompts queued).
  Nothing is stored.
- **`steer`** (the default): **409** with `reason: "steer_unsupported"` for a busy
  session, and a `detail` that says to use `queue`. A running cloud turn takes no
  prompt, so it is refused in the call like `reject`: nothing is stored, no turn is
  started ahead of the queue, and the queue is untouched. On an idle session with
  nothing queued it is an ordinary prompt (**202**), kept on the queue as
  `delivered` until its turn starts. If the session was idle at the call and busy
  when the bridge read the command (another prompt got in first), the bridge keeps
  the prompt on the queue behind what is in front of it (`queue[]` shows it as
  `queued`), so it still runs; a `reject` prompt in that case fails with
  `session_busy`. Neither ends as a silent rejection.

`GET /v1/sessions/{id}` returns `queue[]`, oldest first: every prompt still to
run and the latest that started or failed, each
`{ turnId, status, queuedAt, reason }`:

| `status`    | Meaning                                                                                         |
| ----------- | ----------------------------------------------------------------------------------------------- |
| `queued`    | Waiting for the turn in front of it.                                                            |
| `delivered` | Handed to the bridge; its turn is about to start.                                               |
| `started`   | Its turn exists under `turnId` (`GET /v1/sessions/{id}/turns/{turnId}`, the event log).         |
| `failed`    | It will not run; `reason` is `session_deleted`, `session_failed`, `not_sent` or `session_busy`. |

`GET /v1/sessions/{id}/turns/{turnId}` answers for a prompt that has no turn yet:
`status: "queued"`, or `"failed"` with the reason in `stopReason`, and `sentAs`
says how it was sent (`queue`, `steer`, `reject`, or `launch` for a session's first
turn). A turn that has started has no `sentAs`. A turn that started, and whose prompt the bridge
did not get to Kiro (a write failed, or the worker stopped before it sent the prompt), reads
`status: "failed"` with `stopReason: "not_sent"`; its session is `idle` again, and a launch's
session is `failed`. A failed prompt
is also a `turn.failed` event on the session's event log (`turnId` = the prompt's
id, `rawType: "queued_prompt_failed"`, payload `{ source, whenBusy, reason }`, or
`{ source, launch: true, reason }` for a session's first turn) and a
`prompt.failed` annotation on [the change feed](./github.md#the-change-feed). None
of them carries the prompt's text. Records are kept for 7 days.

#### A deleted session's turns

`GET /v1/sessions/{id}/turns/{turnId}` answers for **your own deleted session**, as `/state` and
`/activity` do (a missing session and another user's are the same **404**, and so is a turn that
does not exist). It was **404** for a deleted session before. A turn that was queued, running or
completed reads `status: "failed"`, `stopReason: "session_deleted"`, because its answer is gone with
the session. One that had failed, been refused or been cancelled keeps what it says.

`endedBeforeDelete` (boolean, optional) tells the reported turns apart. It is sent only with
`status: "failed"` and `stopReason: "session_deleted"` on a turn that has its own record:

| `endedBeforeDelete` | Meaning                                                                                                                                                                                            |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `true`              | The turn had completed before the session was deleted.                                                                                                                                             |
| `false`             | The delete ended the turn: it was queued or running. A turn recorded after the delete, whose prompt never reached Kiro, counts as this.                                                            |
| absent              | A prompt that failed on the queue, which never ran (`sentAs` is set), a turn that itself ended with `session_deleted_externally` (a session that Kiro says is gone), or a server that predates it. |

A turn that had completed before its session was found gone in Kiro is `true` as well. A turn
record that says `session_deleted` is `false` even when the session still reads live: the delete
landed between the two reads, and only the delete writes that reason.

`prompt` is left out of the answer for a deleted session. The route answers so that a task can say
what became of the turn, and the prompt of a session that is gone is not part of that.

Which ending came first is read from the record: a turn ends once, and the first ending stands,
so a delete and the turn's own end in the same second leave `completed` (`true`) or `failed`
(`false`) as the first of them wrote it. Design:
[section 5.6](./design/delete-during-a-turn.md#56-what-the-records-say).

A session with queued prompts is never closed automatically: an automatic close
(`GITHUB_AUTO_CLOSE_ON_MERGE`) waits until the queue is empty and is then decided again. It also
waits while a turn runs, and is decided again when a later turn has ended
([how](./github.md#a-close-is-carried-out-for-the-turn-it-was-decided-after)). A delete by the
caller is another call, described next.

#### Deleting a session

`DELETE /v1/sessions/{id}` answers **202** `{ sessionId, status: "deleting" }` at once and does not wait
for a turn. It sends the delete command, then writes the mark (`deleteRequestedAt`, a time on the
session, written once and never shown), then fails each queued prompt (`session_deleted`). A second
`DELETE` answers the same and leaves the first time. A session that is deleted already answers
**404**, as any deleted session does. After an error (a **5xx**, or no answer at all) the delete may
or may not be under way: the queue may have taken the command and lost only its answer, or the
error came from the write of the mark, after the command. Send the call again. A call that answered
an error gives its key up, so the call sent again sends a second command, which harms nothing. A
**404** to it means that the delete has been carried out. An error while the prompts are failed is
not reported: the delete is accepted, and the bridge fails what is still open.

- **The running turn ends** as `failed` with `stopReason: "session_deleted"` within about a minute,
  and the session reads `deleted`. Work in progress is lost, and a command that was running is stopped
  in the middle. What the turn pushed or opened before stays, and a push that was under way when the
  delete landed may still have reached GitHub.
- **Every reader says `deleting: true`**, only while it is being deleted: `GET /v1/sessions/{id}`,
  each session of `GET /v1/sessions` and `GET /v1/sessions/{id}/events`. The field is left out
  otherwise, as `deletedReason` is, and for a `deleted` session. `status` goes on saying what the
  session does. `GET /v1/sessions/{id}/activity` has had the field from the start, always there:
  `true` while the session is being deleted, `false` otherwise. For a `deleted` session it also
  carries `deletedReason` (`external` or `unconfirmed`), when the session has one.
- **An events poll that was waiting** when the delete was accepted answers at once, with what it had
  (`events: []` and `nextCursor` as sent when nothing was new) and `deleting: true`: the mark moves
  neither the session's version nor its event log. A poll that starts after it waits as usual.
- **Every call that changes the session is refused** with **409**, `type: invalid-state` and
  `reason: "session_deleting"`: `POST /v1/sessions/{id}/turns`, `POST` of a link or of a wait,
  `PATCH` of the config, `POST` of a cancel and of a permission answer. Accepted: another `DELETE`,
  `DELETE` of a link and `DELETE` of a wait, so that a pull request is never stuck with a session
  that is on its way out. A retry with the key of a prompt that was accepted before the delete gets
  its answer, the prompt failed with `session_deleted`, and is not refused.
- **The session counts toward the limit** of 10 active sessions until it is `deleted`, and the
  **429** message counts it (`cloud session limit reached (10/10)`).
- **It is `deleted` when Kiro has said so.** When Kiro does not answer, the bridge tries again for 24
  hours, and the session stays as above, with `deleting: true`. Then the record is closed as
  `unconfirmed`: `GET /v1/sessions` lists it with `status: "deleted"` and
  `deletedReason: "unconfirmed"`, `GET /v1/sessions/{id}/state` carries the same field, and
  `GET /v1/sessions/{id}` answers **404** with the detail `session not found: <id> (its delete was not
  confirmed by Kiro: look for the session in Kiro Web, it may still be there)` to its owner. The
  Kiro session may live on and hold a slot there. A retry of the `DELETE` with its `Idempotency-Key`
  answers success for such a session ([the MCP guide](./mcp.md#deleting-a-session)).

```text
DELETE /v1/sessions/01JABC          Idempotency-Key: k-1
202 {"sessionId":"01JABC","status":"deleting"}

POST /v1/sessions/01JABC/turns      {"prompt":"go on","whenBusy":"queue"}
409 application/problem+json
{"type":"https://kiro-remote.nikovirtala.dev/problems/invalid-state","title":"Conflict","status":409,"detail":"session_deleting: session 01JABC is being deleted, so nothing else can change it","reason":"session_deleting"}
```

Sources: [design](./design/delete-during-a-turn.md) sections 5.1, 5.3 and 5.6, and ADR
[`tdqj4fjt`](./adr/decisions/tdqj4fjt-mark-an-accepted-delete-beside-the-status-and-send-its.md).

`GET /v1/capabilities` answers `server` next to `capabilities`, the server's own
facts (not part of `CONFIG#CAPS`): `{ github: { enabled, autoCloseOnMerge } }`.
`autoCloseOnMerge` is `after_turn` when the deployment deletes a session after its
post-merge turn completes (`GITHUB_AUTO_CLOSE_ON_MERGE`), and `off` with
`enabled: false` when the GitHub feature is not deployed. `GET /v1/sessions/{id}`
adds `closesOnMerge`: `true` when the setting is `after_turn` and a linked PR is
`open` or `unknown`. It is an expectation, not a promise: a PR closed without
merging never closes the session, a failed post-merge turn does not, queued
prompts defer the close, and a PR still open after the merge keeps the session.
After the close the session answers **404**, which is expected. Do not delete a
session that closes on merge; see [the MCP guide](./mcp.md#what-the-server-deletes-on-its-own).

A session that Kiro no longer has (deleted outside kiro-remote, in the Kiro Web console for
instance) is closed by kiro-remote when a turn, a GitHub wake or the 6-hourly reconcile finds
out ([how](./mcp.md#a-session-deleted-outside-kiro-remote)). `GET /v1/sessions/{id}` then answers
**404** with the detail `session not found: <id> (deleted outside kiro-remote)` to its owner,
and `GET /v1/sessions` lists it with `status: "deleted"` and `deletedReason: "external"`. Its
queued prompts failed with `session_deleted_externally`; it no longer counts toward the
10-session cap or `activeSessionCount`.

`kiroCliVersion` comes from `agentInfo.version` in the ACP `initialize` result
the bridge persists as `CONFIG#CAPS` (the same value backs the MCP
`kiro_capabilities` tool). On the Lambda bridge, the engine's own `initialize`
result has no `agentInfo`, so the caps publisher records the kiro-cli version
the image was built from (its `KIRO_CLI_VERSION` build arg, the line of `packages/bridge/kiro-cli.version`) instead. It is
`null` — never a guessed value — until the caps publisher has run at least once,
or if neither the agent nor the image reports a version.

`GET /v1/sessions/{id}` also returns `links[]` (the PRs linked to the session,
each with `linkedBy`: `harvest`, `trailer` or `manual`), `waits[]` (the pull
requests the session waits for, each with `pr`, `repo`, `number`, `source`:
`mcp`, `rest` or `trailer`, and `createdAt`), and
`GET /v1/sessions/{id}/turns/{turnId}` returns `trigger`
(`{ source: "user" | "github", deliveryIds }`) and `prompt`, the prompt the
turn ran with: what you sent, or for a GitHub wake the prompt kiro-remote
rendered (so you can see which text was quoted and which was withheld). The links and the GitHub-woken
turns exist only when the optional [GitHub wake](./github.md) is deployed.

### Request-body shapes

- **POST `/v1/sessions`**: `{ prompt, repos[], title?, mode?, model?, effort? }`.
  `prompt` is required and non-empty; `repos` is a non-empty array of `owner/name`
  strings (and must match the stack's `allowedRepos` glob or the launch is
  rejected with 403).
- **POST `/v1/sessions/{id}/turns`**:
  `{ prompt, whenBusy: "steer" | "queue" | "reject" }` (`whenBusy` defaults to
  `steer`; see [the prompt queue](#the-prompt-queue-whenbusy-on-post-v1sessionsidturns)).
- **POST `/v1/sessions/adopt`**: `{ kiroSessionId }`.
- **PATCH `/v1/sessions/{id}/config`**: `{ model?, effort?, mode? }`.
- **POST `/v1/sessions/{id}/permissions/{requestId}`**: `{ optionId, consent? }`.
- **POST `/v1/sessions/{id}/links`**, **POST `/v1/sessions/{id}/waits`**:
  `{ pr }`, `owner/repo#n` or a github.com pull request URL.

### Conventions

- Every `POST` takes an **`Idempotency-Key`** header (1 to 128 characters from
  `A-Z a-z 0-9 . _ ~ : -`, else 400 `invalid-idempotency-key`), stored for 24h and
  scoped to your sub, so a retried write is not applied twice. `DELETE
  /v1/sessions/{id}` requires it too. `PATCH /v1/sessions/{id}/config`,
  `DELETE /v1/sessions/{id}/links/{owner}/{repo}/{n}` and
  `DELETE /v1/sessions/{id}/waits/{owner}/{repo}/{n}` accept it optionally.
- The stored entry carries a fingerprint of the request (method, path and
  validated body). Replaying a key with the same request returns the stored
  response; with a different request it returns **422**
  (`type: idempotency-key-reused`). Errors are not stored, so a failed request
  can be retried with the same key. Entries stored before fingerprints existed
  match any replay until they expire.
- **A call takes its key before it runs.** A second request with the same key and
  the same request that arrives while the first is still running waits up to 5
  seconds for it and returns its stored response. If the first is still running
  after that, the answer is **409** with `type: idempotency-key-in-progress`
  (`application/problem+json`, `reason: "idempotency-key-in-progress"`, a
  `Retry-After` header). It does not mean the call failed: send the **same** key
  again. A different request on a key that is taken is 422 `idempotency-key-reused`,
  whether the first call is running or not.
- **A call that died.** The API function ends after 29 seconds, so a key taken more
  than 35 seconds ago belongs to a call that is dead. A retry then takes the key
  over and finishes what the first call began under the same session, turn and
  command ids, so a launch, a prompt, a delete, a config change, a cancel or a
  permission answer that died after it wrote its rows, or after it sent its command,
  still has one effect: the command is sent again under the same id, which the
  command queue drops for five minutes and the bridge drops after that. A link, an
  unlink, a wait and a stop-waiting write their row, event and a record of the
  answer in one transaction, so the retry of one that died after the write answers
  what the first call answered (`201` for a link or wait made, `204` for a removal)
  and writes nothing more, whatever a webhook, the sweep or another caller did to the
  row since. A link or wait that existed when the first call came (answered `200`) is
  answered from the row as it is at the retry. A call that fails (an error,
  or an answer outside 2xx) gives the key up at once, and its retry runs again with
  new ids.
- Writes enqueue a command and return **202**; reads are served from DynamoDB.
- Errors are **RFC 9457** `application/problem+json`.
- A route whose extension the server does not advertise returns **501**
  (`type: capability-unavailable`).

### Session status

A session's `status` (also the `GET /v1/sessions?status=` filter) moves like
this on the cloud bridge:

```mermaid
stateDiagram-v2
    [*] --> provisioning: launch accepted
    provisioning --> running: cloud session created, first turn sent
    provisioning --> failed: session/new failed
    idle --> running: prompt sent
    running --> idle: turn settles
    running --> running: detached, catch-up follows the turn
    provisioning --> deleted: delete
    idle --> deleted: delete
    running --> deleted: delete
    failed --> deleted: delete
    deleted --> [*]
```

- A launch creates the cloud session and starts its first turn in the same
  command, so a new session goes from `provisioning` straight to `running`.
- A turn settles as `completed`, `failed`, `refused` or `cancelled`; the
  session returns to `idle` in every case. A catch-up that sees no `turn_end`
  within 6 h fails the turn (`catch_up_expired`), and the session is `idle`
  again.
- `failed` means the cloud session could not be created, so there is nothing to
  prompt; delete the session and launch a new one.
- `DELETE /v1/sessions/{id}` answers `status: "deleting"` at once. The session goes on saying
  what it does and adds `deleting: true`; the row reads `deleted` once the bridge has deleted
  the cloud session, within about a minute ([how](#deleting-a-session)).
- `deleted` is final: nothing a worker writes later changes it, not a turn that finishes
  after the delete nor a launch that was still starting its sandbox. A turn that was running
  when the delete landed ends as `failed` with `stopReason: "session_deleted"` (or
  `session_deleted_externally`, see [the MCP guide](./mcp.md#a-session-deleted-outside-kiro-remote))
  and keeps that status, reason and end time.
- `awaiting_permission` is part of the schema, but cloud turns never ask for
  permission, so a cloud session never enters it.

## The session view's read

`GET /v1/sessions/{id}/activity` serves the session view, the card an MCP Apps host shows for a
Kiro session ([design](./design/session-views.md), section 5.3). The stdio MCP client reads it
through this route, and the API's own `/mcp` reads the same function in process. It answers
`{ session, rows, turns, queue, nextCursor, more, earlier }`:

- `session`: `{ status, deleting }`. `deleting` is `true` while the session is being deleted (a
  delete was accepted and the session is not `deleted` yet), and `false` otherwise.
- `rows`: what happened, in order. A `step` (from `tool.call` and `tool.update`) has the tool
  call's `id`, `title`, Kiro's `status` and the first 200 characters of its `command`; a step that
  changes is sent again with the same `id`, and an empty `title` or `status` means that the events
  of this answer did not say it. A `said` row is the text of one `message.chunk`. Thoughts and all
  other events are left out.
- `turns`: each turn that an event of this answer names, the active turn, and those given in
  `turns`, with `status` and `reason` from the turn's record (or the queue while it has none),
  `startedBy` (`person` or `github`) and the first 200 characters of what it was `asked`. A
  `turn.failed` event never ends a turn here: a refused cancel writes one while the turn goes on.
- `queue`: the prompts still waiting and those that failed in the queue, oldest first, with
  `omitted`, how many were left out.
- `nextCursor`, `more` (there are later events: read again at once) and `earlier` (without
  `after` the answer starts 200 events before the session's last one, and events came before).
  The cursor can wait for a missing event: an event that took its number before a later one but
  is stored after it holds `nextCursor` before it, with `more` false, until it is there or the
  later event is 20 seconds old.

One answer covers at most 200 events, 50 turns, 50 queued prompts and 120,000 characters,
counted as an MCP result sends it (as `structuredContent` and again as JSON text). It ends before
the first event that does not fit, and says `more`. A single text over the limit by itself is cut
and marked `cut: true`.

Like `/state`, the wait state and [the turn route](#a-deleted-sessions-turns), this one answers for **your own deleted session**: `status` is
`deleted`, `rows` is empty and the turns asked for say how the deletion left them, so the view
can tell you the session was deleted. A missing session and another user's, deleted or not, are
the same **404**.

## Unauthenticated discovery / facade endpoints (host root, not under `/v1`)

| Method | Path                                        | Purpose                                                                                            |
| ------ | ------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| GET    | `/.well-known/oauth-protected-resource/mcp` | RFC 9728 Protected Resource Metadata.                                                              |
| GET    | `/.well-known/oauth-authorization-server`   | RFC 8414 Authorization Server metadata.                                                            |
| GET    | `/oauth/authorize`                          | Start the authorization-code flow.                                                                 |
| GET    | `/oauth/callback`                           | OAuth redirect callback.                                                                           |
| POST   | `/oauth/register`                           | RFC 7591 Dynamic Client Registration (public PKCE client; returns an `mcp_` client_id, no secret). |
| POST   | `/oauth/token`                              | Exchange a code (or refresh) for tokens.                                                           |
| POST   | `/oauth/revoke`                             | Revoke a refresh token.                                                                            |
| GET    | `/oauth/clients/cli.json`                   | The CLI's CIMD client metadata document.                                                           |
| GET    | `/openapi.json`                             | The OpenAPI 3.1 contract (OAuth2 authorizationCode scheme).                                        |

The Streamable HTTP **MCP server** is mounted at `/mcp` and is a protected
resource (it requires the same bearer). See [mcp.md](./mcp.md).

> The MCP tool input schemas, the REST request validation, and the `/openapi.json`
> document are all generated from the **same** core zod objects
> ([`packages/core/src/schemas`](../packages/core/src/schemas)), so the contract
> you read in `/openapi.json` is exactly what the API enforces.

## A `curl` walkthrough

First, get a token. The easiest way is the CLI:

```bash
export KIRO_REMOTE_URL=https://<host>
mise exec -- pnpm --filter @nikovirtala/kiro-remote-mcp exec kiro-remote login
```

Alternatively, drive the discovery → authorize → token chain yourself using the
`/.well-known/*` and `/oauth/*` endpoints above; the order of the requests is
in [the sign-in flow](./mcp.md#the-sign-in-flow).

Once you have an access token, set it and call the API. (Replace `<token>` with
the Cognito access token, not your `ksk_` key.)

```bash
HOST=https://<host>
TOKEN=<token>

# 1. Confirm the token works and see capabilities.
curl -sS -H "Authorization: Bearer $TOKEN" "$HOST/v1/capabilities"

# 2. Launch a session (202 with { sessionId, turnId }). Idempotency-Key is optional.
curl -sS -X POST "$HOST/v1/sessions" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: $(uuidgen)" \
  -d '{"prompt":"Summarize the README.","repos":["owner/repo"]}'

# 3. Long-poll the event log. Start at after=0, then pass the returned
#    nextCursor as the next "after". wait is 0..20 seconds.
curl -sS -H "Authorization: Bearer $TOKEN" \
  "$HOST/v1/sessions/<sessionId>/events?after=0&wait=20"
```

Repeat step 3 with the `nextCursor` value to keep long-polling. Check
`turnStatus` in the response to know when the turn has completed. Cloud turns
never ask for permission, so there is no pending request to answer.

### The events log and gaps

`GET /v1/sessions/{id}/events` gives every event once to a client that passes each `nextCursor`
on as the next `after`. Two writers add events to one session at the same time (the bridge, and
the API or the GitHub consumer), and each takes its event number before it stores the event, so
event 5 can be stored while event 4 is not yet. The poll never moves the cursor past such a gap
while the missing event may still arrive:

- It answers with the events before the gap, and `held: true` when later events are stored but
  held back. `nextCursor` is the last event given. With `wait=0` this is the whole answer.
- Events behind a gap count as nothing new. A long poll that has only those waits as it does for
  an empty log, and at its deadline answers `events: []` with `nextCursor` as it was (and
  `held: true`). When the missing event is stored, or the event after it is 20 seconds old (its
  writer died before it stored the event, or it was over 20 seconds late and is given up), the
  poll answers with the events then, within a second.
- A log whose oldest events have expired is read from `after=0` without waiting: the first event
  that is there is old, so the 20 seconds have passed.
- `types` does not change this: the gap is looked for in all events of the session, so an event
  of another type that is still missing holds back a later one that matches. `nextCursor` is the
  last matching event given.
- A read with `types` looks at the log one page (at most 1 MB) at a time. When a page has no
  matching event and more events are stored behind it, the poll reads the next page, and stops at
  the first page that has a match, at the end of the log, or at a gap that still waits. It gives
  the matches of that page only: when the first page and the second each hold one, this answer has
  the first, and the next poll (with its `nextCursor`) the second. A read without `types` is one
  page and gives what is in it.
- Every Query of a poll counts toward a bound of 16, the quiet ones once a second as well as the
  pages of a long read. From its 16th Query on, the poll answers at the first page that has no match
  and has more stored behind it, at once, with `events: []` and a `nextCursor` that is **ahead of
  `after`**: the last event it looked at that may be passed. A poll that has waited a while has
  therefore used its Queries, and a burst of pages with no match that arrives late is read on by
  the next poll, which starts with all 16. Poll again with it; the next poll goes on from there. This is
  the only answer without events whose cursor moves. Every other empty answer, at the deadline or
  behind a gap, leaves it where it was.

A client that already treats an empty answer as "poll again" needs no change. A client that stops
at an answer with `turnStatus: "idle"` should stop only after it has seen the turn's
`turn.completed` or `turn.failed` event; behind a gap that event may come one poll later.

The rule for gaps is [vgp6nbv4](./adr/decisions/vgp6nbv4-hold-a-readers-cursor-before-a-gap-in-a-sessions-event.md);
the paging of a read with `types` and its bound are
[kyhhmrsv](./adr/decisions/kyhhmrsv-page-a-filtered-events-poll-through-the-log-up-to-a-bound.md)
and issue [n76qs6m8](./issues/items/n76qs6m8-a-filtered-events-poll-stops-at-the-first-1-mb-of-events.md).

Keep real secrets out of commands and notes: use placeholders like `owner/repo`
and `ksk_xxxxxxxx`.
