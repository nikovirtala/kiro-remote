# Using the MCP server

kiro-remote exposes an MCP server two ways, both backed by the same REST API and
the same `KiroRemoteClient` interface:

- **stdio** — the `kiro-remote mcp` command, which speaks MCP over stdio and calls
  the REST API with _your_ OAuth token (refreshing it silently).
- **Streamable HTTP** — mounted at `<host>/mcp`, a protected resource that
  requires the same Cognito bearer.

Both surfaces expose the same **19 tools**, and two more to a client that declares
[MCP Apps](#the-session-view-two-more-tools-for-clients-with-mcp-apps).

## The `kiro-remote` CLI

The CLI lives in `packages/mcp` (private workspace package `@nikovirtala/kiro-remote-mcp`, bin
name `kiro-remote`, entry
[`packages/mcp/src/cli.ts`](../packages/mcp/src/cli.ts)). Commands:

| Command              | What it does                                                                                                                                                                                                         |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kiro-remote login`  | OAuth authorization-code + PKCE against the facade (CIMD `client_id` `https://<host>/oauth/clients/cli.json`, loopback redirect on an ephemeral port). Stores tokens in the OS keychain with a `0600` file fallback. |
| `kiro-remote logout` | Revoke the refresh token and clear stored tokens.                                                                                                                                                                    |
| `kiro-remote whoami` | Print the caller's `sub` and scopes.                                                                                                                                                                                 |
| `kiro-remote mcp`    | Run the stdio MCP transport over the REST API, refreshing tokens silently.                                                                                                                                           |

### Required environment variable

The CLI needs exactly one variable:

- **`KIRO_REMOTE_URL`** — the facade / REST API public base URL (the same value as
  the stack's `publicBaseUrl`). If it is unset, the CLI exits with code **2**.

No secret is ever passed on the command line.

### Running the CLI from the workspace

The package is a private workspace package, so run its bin through pnpm:

```bash
export KIRO_REMOTE_URL=https://<host>

# Log in once (opens managed login in your browser, sign in with your passkey,
# or with an emailed code the first time).
mise exec -- pnpm --filter @nikovirtala/kiro-remote-mcp exec kiro-remote login

# Confirm who you are.
mise exec -- pnpm --filter @nikovirtala/kiro-remote-mcp exec kiro-remote whoami
```

(If you manage Node/pnpm yourself, drop the `mise exec --` prefix.)

## Wiring stdio into an MCP client

After `kiro-remote login` has stored your tokens, register `kiro-remote mcp` as a
**stdio** MCP server in your client, with `KIRO_REMOTE_URL` set in its environment.
The exact file differs per client; the shape is the same. For example, a
Claude Desktop-style `mcpServers` entry:

```json
{
  "mcpServers": {
    "kiro-remote": {
      "command": "mise",
      "args": [
        "exec",
        "--",
        "pnpm",
        "--filter",
        "@nikovirtala/kiro-remote-mcp",
        "exec",
        "kiro-remote",
        "mcp"
      ],
      "env": {
        "KIRO_REMOTE_URL": "https://<host>"
      }
    }
  }
}
```

Set `command`/`args` to whatever invokes `kiro-remote mcp` in your environment (the
pnpm form above works from the workspace; a globally linked `kiro-remote` binary
would simply be `"command": "kiro-remote", "args": ["mcp"]`). The server reads your
stored tokens and refreshes them silently, so you do not pass any secret in the
config.

## Using Streamable HTTP directly

If your MCP client speaks Streamable HTTP, point it at `<host>/mcp`. That endpoint
is a protected resource: it requires `Authorization: Bearer <token>` (the same
Cognito access token as the REST API) and advertises its OAuth requirements via the
`/.well-known/oauth-protected-resource/mcp` document.

### Authenticating a remote MCP client

A remote MCP client (for example a Claude custom connector) authenticates through
the facade's OAuth before it can call `<host>/mcp`. It can obtain a `client_id`
three ways:

- **Dynamic Client Registration (RFC 7591)** — an unauthenticated
  `POST /oauth/register` that returns an opaque public `client_id` (prefix `mcp_`,
  no client secret, `token_endpoint_auth_method: "none"`). This is what a client's
  "Register automatically" option uses; the RFC 8414 authorization-server metadata
  advertises it as the `registration_endpoint` (`<host>/oauth/register`).
  A registration lasts 180 days and is extended (at most once a day) each time the
  client signs in at `/oauth/authorize` or refreshes with its `client_id`. A client
  whose registration has expired is unknown: `/oauth/authorize` shows an
  `invalid_client` error page (it cannot redirect to an unverified `redirect_uri`),
  and a refresh that presents its `client_id` returns `invalid_client`, which MCP
  clients take as the signal to register again. Registrations made before this
  limit existed have no expiry.
- **A CIMD URL `client_id`** — a client-id-metadata-document URL whose host is
  allow-listed via the construct's `cimdAllowedHosts` (`KiroRemoteStack` allows
  `kiro.dev` and `antigravity.google` in addition to `claude.ai` and the facade
  host). The metadata advertises `client_id_metadata_document_supported: true`.
- **The pre-registered CLI client** — the CIMD document at
  `<host>/oauth/clients/cli.json` that `kiro-remote login` uses.

Regardless of which `client_id` is used, and regardless of what scope the client
requests, the token the client receives always carries the MCP resource scopes
(`openid` plus `sessions:read` / `sessions:write` / `sessions:delete`), because the
facade forwards the resource scopes to Cognito.

### The sign-in flow

A remote client that registers itself goes through these requests. The facade
runs its own PKCE exchange with Cognito, so the client never talks to Cognito
directly, and it returns Cognito's tokens unchanged (Cognito is the only
issuer). Between the sign-in and the client there is one page, the **connect page**:
it shows which application is about to be connected as which login, and asks for the
login's Kiro API key when there is none
([users.md](./users.md#4-connect-an-assistant-and-enter-the-kiro-key)).

```mermaid
sequenceDiagram
    autonumber
    participant Cl as MCP client
    participant B as Browser
    participant A as API Lambda (facade)
    participant Co as Cognito managed login
    participant CB as Callback Lambda
    participant T as Token Lambda
    Cl->>A: POST /mcp without a token
    A-->>Cl: 401 with resource_metadata
    Cl->>A: GET /.well-known/oauth-protected-resource/mcp
    Cl->>A: GET /.well-known/oauth-authorization-server
    Cl->>A: POST /oauth/register
    A-->>Cl: public client_id mcp_...
    Cl->>B: open /oauth/authorize (PKCE S256, state)
    B->>A: GET /oauth/authorize
    A->>A: check client and redirect_uri, store the transaction
    A-->>B: redirect to Cognito with the facade's own PKCE, and a cookie for this sign-in
    B->>Co: sign in with a passkey or an email code
    Co-->>B: redirect to /oauth/callback with a Cognito code
    B->>CB: GET /oauth/callback
    CB->>Co: exchange the Cognito code, to know who it is
    CB-->>B: redirect to the connect page
    B->>CB: Connect, with a Kiro API key if one was entered
    CB->>CB: store the key
    CB-->>B: redirect to Cognito once more
    Co-->>B: back to /oauth/callback, without a question
    CB->>Co: exchange the Cognito code for fresh tokens
    CB->>CB: KMS-encrypt the tokens into a one-time code (60 s)
    CB-->>B: redirect to the client's redirect_uri with that code
    B-->>Cl: code and state
    Cl->>T: POST /oauth/token with code_verifier
    T-->>Cl: Cognito access and refresh tokens
    Cl->>A: POST /mcp with Authorization Bearer
```

`kiro-remote login` runs the same flow with two differences: its `client_id` is
the CIMD URL `<host>/oauth/clients/cli.json` (no registration step), and its
`redirect_uri` is a loopback address on an ephemeral port. A refresh
(`grant_type=refresh_token`) goes from the client to `/oauth/token`, which
passes it to Cognito (after checking that a registered `client_id`, if one is
sent, is still registered). The `state` of a sign-in is single-use: a second
`/oauth/callback` with the same `state`, one more than 10 minutes after
`/oauth/authorize`, or one from another browser is refused like an unknown state.
`kiro-remote login` waits 15 minutes for the browser.

### Trying it in the MCP Inspector

The [MCP Inspector](https://modelcontextprotocol.io/docs/2026-07-28/tools/inspector#remote-http-server)
web UI is a quick way to browse the tools and call them by hand against the
deployed endpoint:

```bash
npx @modelcontextprotocol/inspector --server-url https://<host>/mcp --transport http
```

When `/mcp` answers 401, the Inspector runs the OAuth discovery, registers an
`mcp_` client through Dynamic Client Registration and opens the Cognito sign-in
and the connect page, the same way Claude does. By default it stores the resulting tokens in the OS
keychain, or unencrypted in `~/.mcp-inspector/secrets.json` on a machine
without one; see the Inspector's
[secret storage notes](https://modelcontextprotocol.io/docs/2026-07-28/tools/inspector/configuration.md#where-secrets-are-stored).
The live e2e harness uses the Inspector's CLI mode instead, with an in-memory
store (see [`docs/testing.md`](testing.md#the-live-end-to-end-harness)).

## The 19 tools

Stable order, with annotations `RO` = `readOnlyHint`, `DESTRUCTIVE` =
`destructiveHint` (from [`packages/mcp/src/tools.ts`](../packages/mcp/src/tools.ts)):

| #   | Tool                                 | Annotation  | What it does                                                                                                                                |
| --- | ------------------------------------ | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `kiro_capabilities`                  | RO          | Advertised capabilities, `kiro-cli` version (`null` until the caps publisher has run), your active session count, and `server` (see below). |
| 2   | `kiro_list_models`                   | RO          | Model ids the agent advertises.                                                                                                             |
| 3   | `kiro_launch_session`                | —           | Launch a session against one or more repos with an initial prompt.                                                                          |
| 4   | `kiro_list_sessions`                 | RO          | List your sessions, newest first, with status filter + cursor.                                                                              |
| 5   | `kiro_adopt_session`                 | —           | Adopt an existing Kiro cloud session.                                                                                                       |
| 6   | `kiro_get_session`                   | RO          | Fetch one session you own, with its linked PRs (`links`), the PRs it waits for (`waits`), its prompt `queue` and `closesOnMerge`.           |
| 7   | `kiro_send_prompt`                   | —           | Send a prompt; steer/queue/reject when busy ([the queue](#the-prompt-queue-kiro_send_prompt-with-whenbusy)).                                |
| 8   | `kiro_wait_for_events`               | RO          | Long-poll the event log (see limits below).                                                                                                 |
| 9   | `kiro_get_transcript`                | RO          | The assistant's final text per completed turn.                                                                                              |
| 10  | `kiro_list_permissions`              | RO          | List permission requests (optionally by status).                                                                                            |
| 11  | `kiro_answer_permission`             | —           | Answer a pending request with an offered `optionId` (+ optional consent).                                                                   |
| 12  | `kiro_set_config`                    | —           | Change a session's `model` / `effort` / `mode`.                                                                                             |
| 13  | `kiro_link_pull_request`             | —           | Link a PR (`owner/repo#n` or URL) to a session so GitHub activity wakes it ([GitHub wake](./github.md)).                                    |
| 14  | `kiro_unlink_pull_request`           | —           | Remove a PR link from a session.                                                                                                            |
| 15  | `kiro_wait_for_pull_request`         | —           | Wake the session once when a PR it depends on but does not own merges or closes ([waits for](./github.md#waiting-for-a-pull-request)).      |
| 16  | `kiro_stop_waiting_for_pull_request` | —           | Remove a wait.                                                                                                                              |
| 17  | `kiro_list_events`                   | RO          | The change feed: link and wait changes and every wake with its cause, after a cursor ([change feed](./github.md#the-change-feed)).          |
| 18  | `kiro_cancel_turn`                   | DESTRUCTIVE | Cancel the active turn.                                                                                                                     |
| 19  | `kiro_delete_session`                | DESTRUCTIVE | Permanently delete a session and its cloud sandbox. Answers at once and ends the running turn: [what a delete does](#deleting-a-session).   |

`kiro_wait_for_pull_request` and `kiro_stop_waiting_for_pull_request` take
`{ sessionId, pr }` and need `sessions:write`, like the link tools. A session can
wait for any number of pull requests, and a pull request can be waited for by
any number of sessions; see [waiting for a pull
request](./github.md#waiting-for-a-pull-request). `kiro_get_session` returns the
session's `waits`.

`kiro_list_events { after, limit }` reads the account's [change
feed](./github.md#the-change-feed) (`after` is the `nextCursor` of the last page,
`0` to start; `limit` defaults to 50, at most 200) and needs `sessions:read`.

### Retrying safely: `idempotencyKey`

Every tool that changes something (`kiro_launch_session`, `kiro_adopt_session`,
`kiro_send_prompt`, `kiro_answer_permission`, `kiro_set_config`,
`kiro_link_pull_request`, `kiro_unlink_pull_request`,
`kiro_wait_for_pull_request`, `kiro_stop_waiting_for_pull_request`, `kiro_cancel_turn`,
`kiro_delete_session`) takes an optional `idempotencyKey`: 1 to 128 characters
from `A-Z a-z 0-9 . _ ~ : -`. Send the same key on every retry of one call and
it runs at most once in 24 hours (also after a function died halfway, see below). A replay returns the first call's result and
enqueues nothing. The key is scoped to your sub, and read-only tools have none.

- **Same key, same input:** the stored result of the first call.
- **Same key, different input** (another tool, session or argument): a tool
  error, `this idempotency key was already used for a different request`. Use a
  new key for a new request.
- **A failed call is not stored**, so retrying it with the same key runs it again.
- **The first call is still running** (a retry after a dropped connection can arrive
  while it runs): the retry waits up to 5 seconds and returns the first call's
  result. If the first call is still running after that, the tool fails with a tool
  error whose text starts with `idempotency-key-in-progress:` and says the first call
  is still running (REST: 409, `type` and `reason` `idempotency-key-in-progress`,
  `Retry-After`). It is not a failure of the call. **Send the same key again** after
  a few seconds. A different key would run the call a second time.
- **The first call died** (the function ended halfway): once its hold on the key has
  run out (35 seconds, longer than the API function lives), the retry takes the key
  over, at any time within the 24 hours, and finishes what the first began. That holds
  for every tool that takes a key: one effect, and the retry returns what the first
  call would have returned.
  - `kiro_launch_session`, `kiro_adopt_session`, `kiro_send_prompt`,
    `kiro_delete_session`, `kiro_set_config`, `kiro_cancel_turn` and
    `kiro_answer_permission` keep their session, turn and command ids on the key, so
    the retry sends the same command again and never a second one.
  - `kiro_link_pull_request`, `kiro_unlink_pull_request`,
    `kiro_wait_for_pull_request` and `kiro_stop_waiting_for_pull_request` write the
    row, its change-feed event and a record of the call's answer in one transaction.
    A retry that finds the record answers as the first call did, however the row
    changed since (a webhook updated the link's state, someone unlinked the pull
    request or linked it to another session, the wait fired). It does not write the
    row or the event again. A retry that finds no record means the first call wrote
    nothing: it runs, and answers what the call answers now (another caller's change
    is then what the call meets, such as "not linked").
  - Two answers cannot be rebuilt. A link or a wait that existed when the first call
    came (the first call wrote nothing and answered "already there", 200 over REST)
    is answered by the retry from the row as it is now. A retry after the session was
    deleted meanwhile is answered "session not found" by `kiro_set_config`,
    `kiro_cancel_turn` and `kiro_answer_permission`, where the first call answered
    that the command was accepted, and `session_deleting` while the session is being
    deleted ([why](#deleting-a-session)).
  - `kiro_wait_for_pull_request` asks again for the check of the pull request, which
    the first call may not have got as far as asking for. A check of a wait that is
    gone does nothing. A message the queue refuses neither removes the wait nor fails
    the call (the wait may not be this call's: it may have fired, and another call
    may have registered a new one): the call answers as made, and the scheduled sweep
    reads the stored wait within its next run (every 15 minutes).
- **Calls that answer with a task** (`kiro_launch_session`, `kiro_send_prompt`, ...):
  two overlapping calls with one key follow the same turn, so their tasks are for
  the same turn.
- **No key:** nothing changes. The stdio CLI still sends a fresh
  `Idempotency-Key` header on writes that always had one, so only a key you
  choose makes a retry safe.

Both transports share one implementation with the REST API
([`withIdempotency`](../packages/api/src/idempotency.ts)): the stdio CLI sends the
key as the `Idempotency-Key` header, and `/mcp` wraps its direct service call.
A key stored over one transport is not meant to be replayed over the other: the
stored result has that transport's shape, so the fingerprint differs and the
replay is refused.

**On cloud sessions.** Every session the bridge launches is a Kiro cloud
session, and some tools have no effect there:

- `kiro_list_models` returning no models is expected for cloud and autonomous
  sessions.
- `kiro_adopt_session` is rejected.
- `kiro_set_config` is a logged no-op.
- `kiro_list_permissions` always returns an empty list, so
  `kiro_answer_permission` never has a pending request to answer: cloud turns
  never ask for permission.
- `kiro_cancel_turn` is rejected while a turn is running and is a no-op when
  the session is idle.
- `kiro_send_prompt` with `whenBusy: "steer"` (the default) fails in the call
  while a turn is running (`steer_unsupported`). Use `"queue"` to run the prompt
  after the turn, or `"reject"` and send it once the turn settles.

A rejected cancel shows up in `kiro_wait_for_events` as a `turn.failed` event with
`rawType: "operation_rejected"`. See
[Operations cloud sessions do not support](./deploy.md#operations-cloud-sessions-do-not-support).

### The prompt queue: `kiro_send_prompt` with `whenBusy`

A cloud turn cannot be interleaved with, so a session is **busy** while a turn
runs and while prompts are queued. `whenBusy` says what a busy session does with
a new prompt (it defaults to `steer`):

Every prompt the call accepts is on the session's queue from the moment the call
returns, under the `turn.id` it answers with: a `queue` prompt waits there, and a
`steer` or `reject` prompt to an idle session is kept there, already on its way,
until its turn starts. So the session is busy from that moment, and a prompt sent
right after it is refused or queued behind it.

| `whenBusy` | Busy session                                                                                                                                                        | Idle session, nothing queued |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `queue`    | The prompt waits on the session's queue and runs as **its own turn**, after the turn in front of it. The answer is `{ turn: { id, status: "queued" } }`.            | Runs now as a turn.          |
| `reject`   | Refused in the call: a tool error (REST: 409). Nothing is stored.                                                                                                   | Runs now as a turn.          |
| `steer`    | Refused in the call, like `reject`: a tool error (REST: 409) with `reason: steer_unsupported` and a hint to use `queue`. Nothing is stored, the queue is untouched. | Runs now as a turn.          |

`steer` is the default, so a call without `whenBusy` on a busy cloud session fails
the same way. Send the prompt with `whenBusy: "queue"` to have it run after the turn.

**What `queue` guarantees.** `turn.id` in the answer is the id the prompt runs
under, and the prompt ends in one of two ways, never silently:

- **It runs**, as a turn with that id, **once** and **in order**: prompts run
  oldest first, one at a time, each after the turn in front of it has ended
  (including a turn that ran longer than one Lambda invocation). A GitHub wake
  waits for the queue: the wake runs after the last queued prompt.
- **It fails**, with a reason, where you can see it:
  - `kiro_wait_for_events` shows a `turn.failed` event with `turnId` set to the
    prompt's id and `rawType: "queued_prompt_failed"`; its payload has
    `reason` (and never the prompt's text);
  - `kiro_get_session` lists the queue (below), the prompt with
    `status: "failed"` and `reason`;
  - the [change feed](./github.md#the-change-feed) has a `prompt.failed`
    annotation `{ turnId, whenBusy, reason }` (`{ turnId, launch: true, reason }`
    for a launch's first turn).

| `reason`          | Why                                                                                                                                                                                                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `session_deleted` | The session was deleted while the prompt waited (by you, or found deleted).                                                                                                                                                                                        |
| `session_failed`  | The session never provisioned, so nothing can run.                                                                                                                                                                                                                 |
| `not_sent`        | The prompt did not reach Kiro. It could not be sent to the bridge (the call returned an error), or the bridge took it and a write failed or a worker stopped before it sent the prompt (the turn reads `failed` with this reason). It will not run: send it again. |
| `session_busy`    | A `reject` prompt found the session busy when its turn was about to start (another prompt got in first).                                                                                                                                                           |

**`kiro_get_session` shows the queue.** `queue` lists, oldest first, every prompt
still to run and the latest that started or failed (a `steer` or `reject` prompt
and a launch's first turn too, from `delivered`), each as
`{ turnId, status, queuedAt, reason }`. `status` is `queued` (waiting for the
turn in front of it), `delivered` (handed to the bridge, its turn is about to
start), `started` (its turn exists: follow `turnId` on the event log) or
`failed` (`reason` says why). Records are kept for 7 days.

**How `steer` and `queue` combine.** A steer is a prompt for the turn that is
running, and a cloud turn takes none. A session is busy while a turn runs and
while prompts are queued, and a steer for a busy session fails in the call
(`steer_unsupported`, 409 over REST, a tool error over MCP): it is not stored, it
does not start a turn ahead of the queue and it removes nothing from it, so every
queued prompt still runs, in order. A steer to an idle session with nothing queued
is an ordinary prompt. In the one case the call cannot see, a session that looked
idle when you called and was busy when the bridge read the command (another prompt
got in first), the bridge keeps the steer on the queue behind what is in front of
it instead of rejecting it, so it runs after them and shows in `queue` as `queued`;
the answer you got was `running` because the session was idle then. A `reject`
prompt in the same case fails with `session_busy`. Neither ends as a silent
rejection.

**Deleting and closing.** `kiro_delete_session` fails each queued prompt (`session_deleted`, visible
at once in `kiro_get_session`) as one of its three steps ([below](#deleting-a-session)). An automatic
close is not a delete of the caller's: a session with queued prompts is never closed automatically.
When `GITHUB_AUTO_CLOSE_ON_MERGE` is on and a post-merge turn finishes while prompts
are queued, the close waits and is decided again after the last queued prompt
has run (it is still skipped if a linked PR is open). An automatic close never ends a
running turn either: it is carried out only for the turn it was decided after, put off while
a turn runs, and decided again after a later turn has ended
([how](./github.md#a-close-is-carried-out-for-the-turn-it-was-decided-after)).

**A delete ends the turn that is running, and nothing undoes it.** When a session is deleted
while a turn is running (a turn that detached and is followed by its catch-up, say), the turn
ends as `failed` with `stopReason: "session_deleted"` and a `turn.failed` event
(`rawType: "session_deleted"`). A turn that is found running when Kiro no longer has the
session ends the same way with `session_deleted_externally` (below). The first ending of a turn
stands: a worker that finishes the turn later does not turn the session back to `idle`, does not
change the turn's status, reason or end time, and adds no `turn.completed` or `turn.failed` of
its own, so a deleted session is never listed or counted again.
The delete writes `deleted` and, in the same write, the id of the turn it interrupted
(`deletedTurnId`, never shown to clients: a deleted session's `activeTurnId` is null). Whoever finds
the session deleted afterwards ends that turn if the delete did not: a redelivered delete, a
catch-up round, the worker that finishes late. A failure while ending the turn fails the delete
command, so it is delivered again. The turn's row is ended before its `turn.failed` event is
written; a worker that dies between the two leaves the row `failed` with no event, and a client
then reads the turn as `failed` (`session_deleted`) from `GET /v1/sessions/{id}/turns/{turnId}` or
its task, and gets `session not found` from the event poll, the answer it already ends on.

**What the server deletes on its own.** `kiro_capabilities` answers with a
`server` section next to the capabilities `kiro-cli` publishes (it is the server's
own, not part of `CONFIG#CAPS`):

```json
{ "server": { "github": { "enabled": true, "autoCloseOnMerge": "after_turn" } } }
```

`autoCloseOnMerge` is `after_turn` when the deployment deletes a session after its
post-merge turn completes ([`GITHUB_AUTO_CLOSE_ON_MERGE`](./github.md#what-wakes-a-session)).
It is `off`, with `enabled: false`, when the GitHub feature is not deployed.
`kiro_get_session` adds `closesOnMerge`: `true` when the setting is `after_turn`
and a linked PR is `open` or `unknown`. Read it as "expect deletion after the
merge", not as a promise: a PR closed without merging never closes the session, a
failed post-merge turn does not, queued prompts defer the close, and a PR still
open after the merge keeps the session. After the close, `kiro_get_session`
answers not found, which is expected.

A client therefore leaves such a session alone and does not offer the user to
delete it. It deletes a session itself, without asking the user, only when the
session has no linked PR and its result was read, when its PR was closed without
merging, when its PR merged and `autoCloseOnMerge` is `off` (or GitHub is not
deployed; nothing else deletes it, so read the post-merge turn first), or when the
work is abandoned.

### Deleting a session

`kiro_delete_session { sessionId, idempotencyKey? }` answers at once, `{ sessionId, status: "deleting" }`.
It does not wait for a turn. The call does three things, in this order, so that a death between two
of them leaves what the bridge or a retry with the same key finishes:

1. It puts the delete command on the session's queue. From here the delete happens.
2. It writes the mark, a time on the session (`deleteRequestedAt`, written once, never changed and
   never shown to clients). A second delete leaves the first time and answers the same; a delete
   whose command the bridge has carried out already is accepted too.
3. It fails each queued prompt (`session_deleted`).

**After an error, the delete may or may not be under way: send it again.** An error in step 1 can
also mean that the queue took the command and only its answer was lost, and an error in step 2
comes after the command was sent. An error in step 3 is not reported (the bridge fails whatever is
still open when it carries the command out). A call that answered an error gives its key up, so the
call sent again, with the same key or another, sends a second delete command, which harms nothing:
a delete that finds the mark or the session deleted only finishes what is left. When the delete
has been carried out by then, the call answers `session not found`, and that means that the delete
is done, unless the message says `its delete was not confirmed by Kiro`: then the session may still
exist in Kiro ("When Kiro does not confirm the delete", below).

**What a delete ends.** The worker that follows a turn looks for the mark every 2 seconds and stops
when it finds it, so the turn ends as `failed` with `session_deleted` and the session is `deleted`
within about a minute: a few seconds when a worker is free and Kiro answers, longer while a sandbox
starts or a session loads (each call to Kiro can take up to 60 seconds), and up to 15 minutes when
a worker was killed. **Work in progress is lost.** A command that was running is stopped in the
middle. What the turn pushed or opened before that stays (a branch, a commit, a pull request), and
a push that was under way when the delete landed may still have reached GitHub. Check the
repository afterwards instead of assuming that the work stopped where the last event says.

**What everyone reads while it happens.** The session answers `deleting: true` in
`kiro_get_session`, `kiro_list_sessions` and `kiro_wait_for_events`, and in the activity read behind
the session view (`kiro_view_activity`, where the field is always there, `false` otherwise). The
field is left out for a session that is not being deleted, as `deletedReason` is, and for a
`deleted` one. `status` goes on saying what the session does (`running`, say). A
`kiro_wait_for_events` that was waiting when the mark landed answers at once, with what it had and
`deleting: true`; one that starts after it waits as usual and says `deleting: true` in its answer.
The session counts toward the limit of 10 active sessions until it is `deleted`, and the message
of the limit counts it.

**What is refused.** Every call that changes a session answers an error with the reason
`session_deleting` (409 over REST): `kiro_send_prompt`, `kiro_link_pull_request`,
`kiro_wait_for_pull_request`, `kiro_set_config`, `kiro_cancel_turn` and `kiro_answer_permission`.
Three are accepted: another `kiro_delete_session`, `kiro_unlink_pull_request` and
`kiro_stop_waiting_for_pull_request`, so that a pull request is never stuck with a session that
is on its way out. A client that cancels the task of a running turn is acknowledged as before and
nothing is sent. A retry with the key of a prompt that was accepted before the delete is not
refused: the prompt is failed with `session_deleted` and the answer says so.

**When Kiro does not confirm the delete.** A session is `deleted` when Kiro has said so. When Kiro
does not answer, the bridge tries again without a call by the client, for 24 hours: after about 30
seconds at first, then after 1, 2, 4 and 8 minutes, then every 15 minutes. All that time the session
reads `deleting: true` and keeps its slot, the turn has ended and the queued prompts have failed (at
the first attempt), and every change is refused with `session_deleting`. If Kiro does not confirm in
24 hours, or the login has no usable key to ask with, the record is closed as `unconfirmed`: the
session reads `deleted` with `deletedReason: "unconfirmed"` in `kiro_list_sessions`, and
`kiro_get_session` answers `session not found: <id> (its delete was not confirmed by Kiro: look for
the session in Kiro Web, it may still be there)` to its owner. **The session may still exist in
Kiro**, hold a slot there and go on working: delete it there by hand. A retry of the delete with its
key answers success for such a session, as for any session that this server deleted. A session whose
delete command was lost altogether is found by the 6-hourly reconcile once its mark is 25 hours old,
and its delete gets one attempt.

**The delete task.** With Tasks, the task of `kiro_delete_session` is `working` with the message
"The session is being deleted." until the session is `deleted`, then `completed`
([Tasks](#tasks-the-turns-answer-as-the-tool-result)). It says the same words all the time Kiro
does not confirm, up to about 24 hours and 15 minutes, and then it completes. It completes with
`unconfirmed: true` in its result and the message "The session is deleted here, but Kiro did not
confirm it. It may still exist: look for it in Kiro Web." when the record was closed as
`unconfirmed`, and with neither otherwise. The task stays readable for 32 hours (24 hours of
attempts, the last attempt, and the reconcile's 25 hours and next run for a command that was lost);
after that it is `Task not found`.

Sources: [the design](./design/delete-during-a-turn.md), sections 5.1, 5.2, 5.3, 5.5 and 5.6, and ADRs
[`tdqj4fjt`](./adr/decisions/tdqj4fjt-mark-an-accepted-delete-beside-the-status-and-send-its.md),
[`25z69sk5`](./adr/decisions/25z69sk5-close-a-sessions-record-only-when-kiro-has-confirmed-the.md) and
[`sfnv3ncg`](./adr/decisions/sfnv3ncg-make-deleted-final-in-the-repositorys-write.md).

### A session deleted outside kiro-remote

A Kiro cloud session can be deleted without kiro-remote, in the Kiro Web console for
instance. kiro-remote finds out in three ways, and each closes its own record the way a
delete does (the session reads `deleted`) with the reason `external`:

1. **A call for the session.** Every turn starts with a Kiro `session/load`. When Kiro
   answers that the session does not exist (JSON-RPC `-32000`, `Session '<id>' not
   found`), the turn fails and the record is closed. A timeout, a throttled or failed
   call and any other error are not an answer: the record stays and the next call or
   reconcile asks again. A detached turn found gone by its catch-up is closed the same way.
2. **A GitHub wake** (a merge, a review, failing checks) starts a turn like any prompt, so
   it is the first case.
3. **The scheduled reconcile**, for a session nothing calls. Every 6 hours an EventBridge
   rule puts one `reconcileAll` command on the command queue. The consumer lists the idle
   sessions that have a Kiro session (one paged Scan of the table, at most 200, least
   recently updated first) and sends each a `reconcile` command, grouped by session id. The
   consumer's reserved concurrency bounds how many ask Kiro at once, and each asks with one
   `session/load`. Running sessions are not asked: a turn's own call, or its catch-up,
   finds the session gone.

What a client sees:

- The turn that was starting or running fails with a `turn.failed` event (`rawType:
  "session_deleted_externally"`) and keeps that ending when its worker finishes later, a `session.info` event says why (`rawType:
  "session_deleted_externally"`, payload `{ detectedBy: "turn" | "catch_up" | "reconcile" }`),
  and each prompt still queued fails with reason `session_deleted_externally` (a
  `turn.failed` event with `rawType: "queued_prompt_failed"`, a `prompt.failed` event on the
  [change feed](./github.md#the-change-feed), and `kiro_get_session`'s `queue` until it
  answers not found). A client that is long-polling `kiro_wait_for_events` when it
  happens gets these events; one that reads later gets `session not found`.
- `kiro_get_session` answers `session not found: <id> (deleted outside kiro-remote)` to the
  session's owner. `kiro_list_sessions` lists it with `status: "deleted"` and
  `deletedReason: "external"`.
- The session no longer counts toward the 10-session cap or `activeSessionCount`.
- Its waits are removed (`wait.removed`, reason `session_deleted`) and its pending wakes
  are dropped (`wake.dropped`, reason `session_deleted_externally`). Its links stay, as
  they do for any deleted session ([why](./github.md#waiting-for-a-pull-request)), and a
  later webhook for them is dropped.
- A queued prompt that a task is waiting on ends as a failed task: "The session was deleted
  outside kiro-remote (in Kiro) before the prompt ran."

Kiro's answer is the only thing that closes the record: kiro-remote does not guess from
silence, so a session Kiro could not be asked about (an outage) stays as it was.

`external` means that Kiro said the session is gone and the delete was not ours. A delete that this
server asked for, and Kiro did not confirm, is a different case with its own reason, `unconfirmed`
([Deleting a session](#deleting-a-session)): its "not found" says to look in Kiro Web.

### `kiro_wait_for_events` limits

The poller is tuned so an agent can poll cheaply: it waits at most **20 seconds**,
returns at most **30 events** and **8000 characters** of text (reporting any
truncation), and includes `nextCursor`, `turnStatus`, and the pending-permission
count.

A client that passes each `nextCursor` on as the next `after` gets every event once. An event
that took its number before a later one but is stored after it (two writers) is waited for, not
skipped: the answer stops before it, and the events after it come with it as soon as it is stored,
or when the event after it is 20 seconds old and it is given up. While only events behind such
a gap are stored, the wait answers like a wait with nothing new: empty, `nextCursor` unchanged,
after the 20 seconds, and the next call reads on. `turnStatus` is read as before, so an `idle`
status can arrive without the `turn.completed` that is held behind a gap: keep waiting until you
have seen it, as the skill says. The REST answer says `held: true`
([the events log and gaps](./rest-api.md#the-events-log-and-gaps)).

With `types`, the wait looks at the log one page of 1 MB at a time and gives the matches of the first
page that has any, so a turn's end is found however long the log is. Each page gives its matches and
no more, so call again with `nextCursor` for the next ones. The wait counts every read it makes,
including the one a second while it waits, toward 16; when 16 are made and a page has no match and
more behind it, it answers at once with no events and a `nextCursor` ahead of the `after` you sent:
pass it on as usual. Any other empty answer leaves the cursor where it was. The REST page has the details
([the events log and gaps](./rest-api.md#the-events-log-and-gaps)).

### `kiro_get_transcript`

Returns the assistant's **final** text for each completed turn (not the raw event
stream), which is usually what you want to read back. Each turn has a `trigger`:
`{ source: "user", deliveryIds: [] }` for a turn you started, or
`{ source: "github", deliveryIds: [...] }` for a turn a GitHub event woke (see
[GitHub wake](./github.md)).

When an event is stored after a later one, the transcript waits for it: in all at most
**10 seconds** per call, spent only while a gap is open (no gap, no wait), and shared by every read
of the call, so the call stays inside the API function's 29 seconds. If a gap is still open when
the 10 seconds are spent, the answer holds the text read so far and says `held: true` for the
whole answer: read it again in a few seconds. The text of such an answer may be partial.

A task never goes back from `completed` (a terminal status in the Tasks specification, SEP-2663,
which the extension here follows). The task of a turn (a prompt or launch, or the wake turn of
`kiro_wait_for_pull_request`) is held, as `working` with the status message "The turn has ended;
some of its events are still being stored. Poll again in a few seconds.", while the transcript
has not read the event that ends that turn (`turn.completed`, or a `turn.failed` that does not
refuse a command: the `turn.failed` of a refused cancel names a turn that goes on) and the turn's
record ended less than 20 seconds ago (the same 20 seconds as a gap). The answer that creates the
task and every poll use this one rule, which depends on the ending event and on time alone, so the
rule never sends a task that was answered `completed` back to `working`, whatever opens in the log
after it. (Two older paths can still change a completed task's answer: a wait's task follows a newer
wake of the same session and pull request, and a turn's task reads `failed` once its session is
deleted. Issue a0xz46mq.) A gap does not hold the task: a gap that can hide the turn's text lies before its
ending event, and the events of the turn were all stored before the record ended, so such a gap
has run out 20 seconds after the end. A turn whose ending event is missing (it expired, or the
turn was settled as completed without a `turn_completion` from Kiro, so no `turn.completed` was
written: a live turn is settled when Kiro answers the prompt, and a catch-up when Kiro's replay
reaches `turn_end`, whether or not a `turn_completion` came) completes 20 seconds after its record ended, with the status message "The turn
has ended, but its last event was not found, so the text may be incomplete.", `incomplete: true`
in `structuredContent`, and a last line in the text that says the same, so a reader of either
part is told: a finished task never holds cut text without saying so.

The 20 seconds compare the turn's end, on the bridge's clock, with the clock of the server that
answers the task. Over `/mcp` that is the API function's, on AWS's clock beside the bridge's. The
stdio CLI uses the API's clock as the `Date` headers of its answers say it, not the computer's (it
uses the computer's only before the first answer, and does not keep that time), and an event read
that was written after the turn ended also moves the clock up to its time. A
computer whose clock is wrong therefore holds a task no longer than 20 seconds (and up to a second
more, the resolution of `Date`) once the API has answered.

## The session view: two more tools for clients with MCP Apps

For how to open and use the card in a conversation, see
[How to follow and steer Kiro sessions from the conversation](./session-view.md). This section is
the reference for the two tools, who is offered them, and how the card behaves.

A client that declares [MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview)
(the extension `io.modelcontextprotocol/ui` with the type `text/html;profile=mcp-app`) is listed
**21 tools**: the 19 above, then these two. Every other client is listed the 19 and is answered
four methods with the same bytes as before: `initialize`, `server/discover`, `tools/list` and
`resources/list`, over both transports (`packages/mcp/test/fixtures/off-reference.json`). Two
more requests are answered to such a client now, as below: `tools/call` of `kiro_view_activity`
(or `kiro_show_sessions`) by name, and `resources/read` of the page.
The design is [`docs/design/session-views.md`](design/session-views.md).

The card can send a follow-up. A text box below the log of a session calls `kiro_send_prompt` with
`whenBusy: "queue"`, the text exactly as typed and an `idempotencyKey` of its own for each click.
It needs the `sessions:write` scope, and the card shows a refusal in words. The card does not offer
a follow-up on a session that failed, is deleted, is being deleted or is not found.

The card can also tie a session to pull requests, below its footer. A closed line, **Link or wait
for a pull request**, opens a field that takes `owner/repo#7` or a `https://github.com/…/pull/7`
address, and says in one line, before a click, how it reads the text or that it cannot. **Link
pull request** calls `kiro_link_pull_request`: the session's work is in it, and its reviews,
checks and merge wake the session. **Wait for pull request** calls `kiro_wait_for_pull_request`:
the session is woken once when it merges or closes. Each linked or awaited pull request is a row
from `kiro_get_session`'s `links` and `waits`, with a link's `prState`, and **Unlink**
(`kiro_unlink_pull_request`) or **Stop waiting** (`kiro_stop_waiting_for_pull_request`). A row
whose pull request leaves the record stays where it was, grey, until Refresh or until the session
is left.

One click on pull requests at a time: while one is out or not confirmed, the other buttons of this
part wait. The follow-up box doesn't wait for it. Each click has an `idempotencyKey` of its own and
needs `sessions:write`, and what became of it is said in one place at the end of the part: under
way, refused in plain words (with the server's text only when the card has no words of its own
for it), or not confirmed, with **Try again** (the same key, so it is done once at most) and
**Discard**. Only the record says that a link or a wait is there. A record read sent after the
click was accepted decides it. When it shows the opposite, the card reads once more before it
believes it, since a read may not see a write yet. A retried unlink that answers "not linked"
stays not confirmed until the record decides. A wait for a pull request that has merged or closed
already wakes the session at once and is never listed, and the card says that this would explain
it. Where the record says `closesOnMerge`, the card says once that the session is expected to be
deleted when its last open linked pull request merges.

The card reads `kiro_capabilities` once, while it is on screen, when it opens a session, and
offers none of this unless `server.github.enabled` is `true`. When that read fails or does not
say, it offers none, and **Refresh** asks again. One line under the rows says when nothing on
GitHub wakes the session: the feature is off, the card could not find out, the session failed, is
being deleted or is not found. It offers nothing, Try again included, on a session that is
deleted, being deleted or not found. On a failed session, whose GitHub wakes are dropped, it
offers no link or wait and keeps Unlink and Stop waiting.

**Discuss in chat.** On each ended turn that has text, in a session that still exists, a button
asks the host (`ui/message`) to add this user message, with the two ids filled in and nothing else:
``Read the result of turn `<turn id>` in Kiro session `<session id>`.`` The model then reads the turn
with `kiro_get_transcript`. One click sends one message and never happens without a click. The
button is inert and says "Passed to Claude", not "sent", for about 3 seconds after a press, because the host
answers before the person has approved the message; it then says "Ask again", which sends one more.
A refused message is said on the same button, and a press tries again. A host that does not declare the
`message` capability gets no button.

**The note for the model.** After each accepted action (follow-up, link, unlink, wait, stop) the
card sends `ui/update-model-context`, which starts no turn: "In the Kiro sessions view, the person:
sent a follow-up to session `…` (turn `…`); linked pull request `owner/repo#7` to session `…`."
It lists the last ten actions since the card was opened, with ids and pull requests taken from the
server's record and none of the text a person typed or a session wrote. After the host refuses one
note the card sends no more, and a host without the `updateModelContext` capability gets none. The
description of `kiro_show_sessions` tells the model to read the view's saved state or the session
(`kiro_get_session`) before it acts on a session that was shown.

The card can delete the session. The last line of the page, below the pull requests, is a quiet
**Delete this session**, on every session that still exists, a failed one too. Opened, it says what
is lost and only what is there: "Kiro stops at once." while a turn runs, then "The transcript, one
waiting prompt and one wait for a pull request are lost.", and in smaller type "What Kiro has
pushed to GitHub stays there." Its two buttons are **Delete now** and **Keep it**. Opening it
changes nothing on the server: it reads the activity and the record at once, and says "Reading
what would be lost…" with Keep it alone until both have answered, or that they could not be read,
so Delete now never stands beside facts from before the box opened. After that the card learns
only what its ordinary reads bring, and a wait or a turn made elsewhere meanwhile may not be among
it. Delete now takes a pointer press only when the press began on it and the card's height has not
changed for 700 ms; a click from the keyboard passes. Closing it, leaving the session, or a change of what would be lost
(a turn starts, a prompt is queued, a wait is made or removed) closes it, and the card says so
under the line. **Delete now** makes one `kiro_delete_session` call with an `idempotencyKey` of its
own and needs `sessions:delete`. The status then says "Being deleted", every action goes, and the
card says that the session is deleted once it is, and then shows no click of the delete. A refusal is said in words, and a call whose
answer is lost is not confirmed, with **Try again** (the same key) and **Discard**: the next read
says what is so. The card offers no delete on a server whose `kiro_view_activity` has no
`session.deleting`. A call refused with `session_deleting` is said as that, for a follow-up and a
pull request too.

| Tool                 | Scope           | Annotation | Who calls it | What it answers                                                                                                                                                                         |
| -------------------- | --------------- | ---------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kiro_show_sessions` | `sessions:read` | RO         | the model    | Opens the page in the conversation. `{ sessionId? }`; the result is what `kiro_get_session` (with an id) or the first page of `kiro_list_sessions` (without) returns. Names the page.   |
| `kiro_view_activity` | `sessions:read` | RO         | the page     | What happens in a session, for the page: `{ sessionId, after?, turns? }`. Hidden from the model (`_meta.ui.visibility: ["app"]`) and names no page. Never a task, and it does not wait. |

`kiro_view_activity` answers, as `structuredContent` and as the text, the session's `status` and
whether it is being deleted, the `rows` (steps and texts) after the cursor, the `turns` with who
started them and what they were asked, the prompts in the `queue`, a `nextCursor`, `more` and
`earlier`. One answer covers at most 200 events, 50 turns and 120,000 characters, counted as it is
sent. A session that is not yours and one that does not exist are both `session not found: <id>`,
for both tools. The owner of a deleted session is told that it is `deleted`, with its `deletedReason`
when it has one. For `unconfirmed` the card says that the session may still exist in Kiro Web; a
server from before the field has none, and the card says only that the session was deleted.

The page is read at `ui://kiro-remote/sessions.html` with `resources/read` and is **not** in
`resources/list`. Only `kiro_show_sessions` names it. The same address always serves the current page.

Besides `ui.resourceUri` (and the older `ui/resourceUri`), the `_meta` of `kiro_show_sessions` has
`com.google.antigravity/ui` with two entry points, `{ type: "aux_pane", title: "Kiro sessions",
hideFloatingComposer: true }` and `{ type: "global", title: "Kiro sessions" }`, so that Antigravity
can open the card in its side pane and as a sidebar view; hosts that do not know the key ignore it.
The page's content item in `resources/read` has `_meta: { ui: { prefersBorder: false } }`: the card
asks for no host border, and draws its own hairline inline. Both are proposed in ADR `c0zam4ng`.

Who is listed what depends on whether the server can see the client's declaration:

| Client                        | Transport | Tools |
| ----------------------------- | --------- | ----- |
| 2026-07-28, declares MCP Apps | `/mcp`    | 21    |
| 2026-07-28, declares MCP Apps | stdio     | 21    |
| 2026-07-28, does not declare  | both      | 19    |
| 2025 era, declares MCP Apps   | `/mcp`    | 19    |
| 2025 era, declares MCP Apps   | stdio     | 21    |
| 2025 era, does not declare    | both      | 19    |

A 2026-07-28 request carries the client's capabilities, so `/mcp` sees them on each request. A
2025-era client declares in `initialize`, and `/mcp` answers each request from a new server that
never saw it: **a 2025-era client over `/mcp` is listed no view, whatever it declared**. Over stdio
one server lives as long as the connection and sees it. A client that declares another page type
is listed the 19. The server declares the extension in `initialize` and `server/discover` to a
client that declared it, and to no other. A tool is also callable by name by a client that was not
listed it, with the same scope and the same answers.

**When no card is shown.** Claude's desktop app keeps the list of tools it has read. After a deploy
that adds the view, it can call `kiro_show_sessions` by its new name and still show only a row with
the raw result. Quit the app completely (⌘Q on macOS), open it and start a new chat. The page was
not read in the chats where this was seen, on 2026-12-26 with version 20.5529.0; the same server
showed the card on iOS.

Where the page comes from: the API's bundle holds the finished page as a string (built when the
bundle is built, with no esbuild in it); `kiro-remote mcp` builds it from `packages/mcp/src/view`
with esbuild the first time `resources/read` asks for it, about 150 ms once per process.

## The skill and the protocol eras

### The `kiro-remote-sessions` skill

Both surfaces serve a skill that teaches a model to hand coding work to a Kiro
cloud session with these tools: the launch, wait and transcript loop, what
`turnStatus` says, the limits of one wait, `whenBusy: "queue"` for follow-ups,
what does nothing on a cloud session, one `idempotencyKey` per logical call,
linking and waiting for pull requests, and what a delete does (it answers at once and ends the running turn). It uses the
[Skills extension](https://modelcontextprotocol.io/extensions/skills/overview)
(`io.modelcontextprotocol/skills`, SEP-2640): a client that supports it finds
the skill with `skills/list` and loads `skill://kiro-remote-sessions/SKILL.md`
and the files under `references/` when it needs them. Claude and Claude Code
load served skills (a public beta, [announced on 24 November
2026](https://claude.com/resources/articles/skills-over-mcp-tasks-and-more); the
[ext-skills host list](https://github.com/modelcontextprotocol/ext-skills/blob/main/docs/implementations.md)
tracks other clients). Clients without the extension, Kiro among them, get a
short `instructions` text instead (in `initialize` and `server/discover`, at
most 680 characters, a limit `skills.test.ts` holds) that names the loop,
`whenBusy: "queue"`, idempotency keys and the skill URI.

- **Where it lives.** One folder per skill under
  [`packages/mcp/skills`](../packages/mcp/skills), each with a `SKILL.md`
  (frontmatter `name`, which must be the folder name, and `description`) and
  optional `references/` (Biome does not format `SKILL.md`: it would put a blank
  line inside the frontmatter). Adding a skill is adding a folder: the catalog serves
  every folder, and the API bundle embeds them at build time
  ([`embed-skills.ts`](../packages/cdk/src/embed-skills.ts)), because the Lambda
  has no folder to read at run time.
- **Who may read it.** Any authenticated caller, whatever its scopes: the content
  is the same for every user and holds no data. An unauthenticated request still
  gets the 401 challenge, in both eras. Answers carry `ttlMs: 300000` and
  `cacheScope: "public"` (`SKILLS_CACHE_HINT` in
  [`skills.ts`](../packages/mcp/src/skills.ts)).
- **What is checked.** `packages/mcp/test/skills-content.test.ts` holds the rule
  that a skill only names what exists, over every folder: each `kiro_*` tool is
  in `tools.ts`, each `whenBusy` value and tool argument is in that tool's schema,
  each link resolves, and nothing deployment-specific is in the text. The Inspector
  checks the served manifest ([testing](testing.md#the-mcp-servers-against-the-inspector-offline)).
- **Trying it.** `npx @modelcontextprotocol/inspector@2.21.0 --cli <url>/mcp
  --transport http --method skills/list --verify` (after signing in),
  `--method skills/get --uri skill://kiro-remote-sessions/SKILL.md`, or
  `--method initialize` for the instructions.

### Protocol eras

`/mcp` and the stdio server speak two eras from one server factory
([`createMcpServerFactory`](../packages/mcp/src/server.ts), on
`@modelcontextprotocol/server` 2.x):

| Era        | A request is                                                                                                                      | Served by                                                |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| 2026-07-28 | self-contained: `MCP-Protocol-Version` and `Mcp-Method` headers and a `_meta` envelope; `server/discover` instead of `initialize` | a fresh server per request                               |
| 2025       | `initialize` (2025-06-18 and 2025-11-25), then `tools/list`, `tools/call`                                                         | the SDK's stateless fallback, a fresh server per request |

Both eras return the same 19 tools, byte for byte
(`packages/mcp/test/fixtures/tools-list.json`), to a client that does not declare
MCP Apps, and to every 2025-era client over `/mcp`, which gets no more than
these (see [the session view](#the-session-view-two-more-tools-for-clients-with-mcp-apps)).
Both eras give the same `insufficient_scope`
JSON-RPC error for a missing scope and `isError: true` for a tool that fails.
The API authenticates a request before it reaches either era. The legacy handling
is one constant (`LEGACY` in [`http-transport.ts`](../packages/mcp/src/http-transport.ts));
changing it to `"reject"` retires the 2025 era.

The `/mcp` seam is request and response, so it serves no streams:
`subscriptions/listen` is refused (`-32601`), `GET` answers 405, and the server
advertises `listChanged: false`. Extensions attach in one place
([`extensions.ts`](../packages/mcp/src/extensions.ts)).

## Tasks: the turn's answer as the tool result

A client that supports the
[Tasks extension](https://modelcontextprotocol.io/extensions/tasks/overview)
(`io.modelcontextprotocol/tasks`, SEP-2663) does not have to drive
`kiro_wait_for_events` and `kiro_get_transcript` itself. It calls
`kiro_send_prompt`, the server answers with a **task handle** for the Kiro turn,
the client polls `tasks/get` on its own, and the model receives the turn's final
text as the tool result. Claude (web) and Claude Code support the extension.

Everything here is 2026-07-28 only. A 2025-era client gets the tool results it
always got, and `tasks/get`, `tasks/update` and `tasks/cancel` answer `-32601`
on that era. The module is
[`packages/mcp/src/tasks/`](../packages/mcp/src/tasks). The wire is the SDK's
`TasksExtension` (`@modelcontextprotocol/server/ext/tasks`): the capability, the
`-32021` check, `tasks/get`, `tasks/update` and `tasks/cancel`. The module adds
what is this server's: the `tools/call` middleware that turns a tool's result into
a task handle, the retention and polling hint of each kind of task, and the stores
that read a task from the turn records, because the SDK's own store keeps tasks in
the process and the API function keeps none. The extension is installed through
the server's `extensions` option, and `tasks/update` takes `inputResponses` as the
specification requires.

**Which calls return a task.** Two tools, when the request declares the extension
in its `_meta` client capabilities:

- `kiro_send_prompt`, with any `whenBusy`: every prompt the call accepts is on the
  session's queue under its turn id before the call answers
  ([the prompt queue](#the-prompt-queue-kiro_send_prompt-with-whenbusy)).
- `kiro_launch_session`: the task follows the session's first turn, from while
  the sandbox starts to the turn's end. Without Tasks, the answer is
  `{ sessionId, turnId }` with the first turn's id.
- `kiro_delete_session`: the task is `working` with the message "The session is being
  deleted." (the mark is written when the tool answers), and `completed` with
  `{ sessionId, status: "deleted" }` once the session is deleted, so the caller knows its
  cloud-session slot is free.
  `tasks/cancel` is acknowledged and changes nothing: a delete cannot be taken
  back. Without Tasks, the answer is `{ sessionId, status: "deleting" }`.
- `kiro_wait_for_pull_request`: the task follows the wait to the end of the wake
  turn it causes ([waiting for a pull request](./github.md#waiting-for-a-pull-request)).
  It is `working` while the PR is open, while the wake waits for the session to
  be idle, while a wake whose turn ended with `not_sent` waits to be sent again
  ("the wake could not be sent to the session (try 2 of 6) and is sent again after
  <time>"), and while the wake turn runs, and `completed` with
  `{ sessionId, pr, outcome, turnId, text }` (outcome `merged`, `closed` or
  `gone`; text, the wake turn's final text). A dropped wake or a failed wake turn
  fails the task with the reason; a wake dropped after six turns that ended with `not_sent`
  fails it with `not_sent`, and says that the session stays open (a wake with
  `autoClose` closes nothing then), and so does a wake whose turn ended with `not_sent`
  in a session that was deleted, since nothing tries it again; a wait removed before the PR merged reads
  `cancelled`, and a session deleted before it reads `failed` with
  `session_deleted`. `tasks/cancel` removes the wait while it still waits, as
  `kiro_stop_waiting_for_pull_request` does; once the wait fired it changes
  nothing. Without Tasks, the answer is `{ sessionId, wait }`.

A call refused outright (`steer_unsupported`, `reject` on a busy session, a launch
over the session limit or outside `allowedRepos`, a delete of a session that is
not found) is a tool error, with no task. A
GitHub wake turn has no task, since no tool call starts it. The other 15 tools, and
every tool schema, are unchanged.

**The task id** is opaque: it encodes the kind of work the task follows, the
records it reads, the creation time and the TTL, so `tasks/get` needs no lookup
table (the API Lambda keeps no state between requests). A turn task's id names
the session and the turn; a delete task's, the session (it reads
`GET /v1/sessions/{id}/state`, which still answers for the owner's deleted
session); a wait task's, the session, the PR and when the wait was registered (it
reads `GET /v1/sessions/{id}/waits/{owner}/{repo}/{n}/state`, and the time tells
this wait's wake from an earlier wait's for the same PR). Each kind has its own
TTL and poll interval ([`constants.ts`](../packages/mcp/src/tasks/constants.ts)):
a turn 24 hours and 5 s, a delete 32 hours and 5 s (it is tried again for 24 hours when Kiro does not confirm it), a wait 7 days and 60 s. A
malformed id is `-32602 Task not found`.

**Status.** A task reads the same records as `GET /sessions/{id}/turns/{turnId}`
(the turn row, or the queued prompt while it waits):

| Turn                 | Task        | Detail                                                                                                                                                                                        |
| -------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `queued`, `running`  | `working`   | `statusMessage` says which (for a launch's first turn on the queue: the sandbox is starting).                                                                                                 |
| `completed`          | `completed` | `result` is a tool result: the turn's final text (what `kiro_get_transcript` gives for that turn) as a text block and as `structuredContent { sessionId, turnId, status, text }`.             |
| `failed`, `refused`  | `failed`    | `error` is `-32603` with `data { sessionId, turnId, status, reason }`. A prompt that failed on the queue gives `session_deleted`, `session_failed`, `not_sent` or `session_busy` as `reason`. |
| `cancelled`          | `cancelled` |                                                                                                                                                                                               |
| any, session deleted | `failed`    | `reason: session_deleted`, as long as the session's records exist, with one of three messages (below). A turn that had already failed or been cancelled keeps its own status.                 |

**A turn of a deleted session.** Its task is `failed` with `reason: session_deleted`, whatever
the turn did before, and its message says what became of the turn, from the stored records
([design](./design/delete-during-a-turn.md#56-what-the-records-say)):

| Stored record                                                                                           | Message                                           |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| A turn record that the delete ended (it was queued or running), including one recorded after the delete | The session was deleted while the turn ran.       |
| A turn record that had completed before the delete                                                      | The session was deleted after the turn had ended. |
| A prompt with a queue row and no turn record                                                            | The session was deleted before the prompt ran.    |

A turn record has no expiry. A prompt that never ran has its queue row for 7 days; when that is
gone the task is not found, as for any turn that does not exist. The server says which of the first
two it was in `endedBeforeDelete` ([REST API](./rest-api.md#a-deleted-sessions-turns)). Against a
server that does not send the field, a turn with its own record reads "The session was deleted."
A session that Kiro says is gone keeps its own message, "The session was deleted outside
kiro-remote (in Kiro) before the prompt ran.", for a turn that the delete ended
([above](#a-session-deleted-outside-kiro-remote)). A wait's task whose wake turn was deleted with its
session says the same words after the pull request's outcome.

`input_required` is never used: a cloud turn does not ask for input. `tasks/update`
acknowledges any `inputResponses`, since every key is one the task never issued,
and ignores them.

The text is in `structuredContent.text` as well as in the text block because
hosts such as claude.ai show the model only `structuredContent` and drop the
text block, which the spec treats as a copy of `structuredContent` for older
clients. Both read one string, so they are always equal.

A failed task's error carries the reason (`message`, and `data.reason`), not the
turn's text: a failed turn did not finish its answer, and whatever the agent said
before it failed stays readable with `kiro_get_transcript`.

The same rule holds for every result this server builds: when a result has both
`structuredContent` and a text block, `structuredContent` holds everything the
text block says (`packages/mcp/test/result-parity.test.ts`). A tool result's text
block is the JSON of its `structuredContent`; a tool error has a text block only.

The text is not cut: it is exactly what `kiro_get_transcript` returns for the
turn, which has no bound of its own (only the event pages it reads).

**Who may read a task.** Only the session's owner. Another user's task id, a
task of a deleted session whose records are gone, an expired task and a task id
that never existed all answer `-32602 Task not found`, so a task id does not
reveal whether it exists. `tasks/*` do not check the scope of the tool that
created the task; they read as the caller, so `sessions:read` is needed
(`insufficient_scope` otherwise), and cancelling needs `sessions:write`, as
`kiro_cancel_turn` does. A request that does not declare the extension is
refused with `-32021` (HTTP 400) and `data.requiredCapabilities`, whether or not
the task exists.

**Cancelling.** `tasks/cancel` is cooperative and answers with an empty result.
For a running turn it makes the same call as `kiro_cancel_turn`; a cloud session
refuses a cancel while its turn runs, so the task then reaches `completed` or
`failed` by itself. Nothing is sent for a turn that has settled, nor for a
prompt still waiting on the queue (a cancel acts on the session's running turn,
which is another turn).

**Polling and retention.** Each task carries `pollIntervalMs: 5000` and
`ttlMs: 86400000` (24 hours), both in
[`constants.ts`](../packages/mcp/src/tasks/constants.ts). A follow-up turn takes
about 9 seconds, so polling faster only costs requests. Turn rows have no TTL of
their own, so the 24 hours is the task handle's: after it the id is `Task not
found`, and the answer stays readable with `kiro_get_transcript`.
`notifications/tasks` is not sent (the `/mcp` seam has no stream): clients poll.

**Both transports.** `/mcp` and `kiro-remote mcp` (stdio) serve the extension
from the same server factory, and per-request client capabilities travel in each
2026-07-28 request on both. The stdio server reads a deleted session's turn through the REST API,
which answers for the session's owner (the [turn route](./rest-api.md#a-deleted-sessions-turns)),
so a task of a deleted session is `failed` on both. A stdio client older than that route reads
the same answer with its old words: "The session was deleted before the prompt ran." for a turn
that ran or had ended (a turn that failed or was cancelled by itself keeps its own words), until it
is upgraded. Before the route changed, the stdio server said `Task not found` at once.

**Trying it.** `packages/mcp/test/tasks-interop.test.ts` drives both transports
with the extension's own requester (`@modelcontextprotocol/ext-tasks/client`),
and the live e2e harness does the same against the deployed `/mcp`
([testing](testing.md)).

## Scopes and secrets

MCP calls use your Cognito OAuth token and are gated by the same scopes as the REST
API (`sessions:read` / `sessions:write` / `sessions:delete`). A `ksk_` Kiro API key
is never used here, and no tool takes one: each login enters its own on the connect
page, and only the bridge reads it. The sessions of a login run on that login's Kiro
account, so the connection you use decides the account.
