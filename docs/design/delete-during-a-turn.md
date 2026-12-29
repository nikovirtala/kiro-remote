# Design document: Deleting a session while a turn runs

Status: accepted on 2026-12-26, a mini design, built in #82 to #100 by the plan in [`docs/plan/delete-during-a-turn.md`](../plan/delete-during-a-turn.md), and live. Its decisions are recorded in ADRs `tdqj4fjt` and `25z69sk5`, and no question is open (section 10). It answers issue [`jntc4zjb`](../issues/items/jntc4zjb-say-what-a-delete-does-to-a-long-turn-or-make-it-wait.md) and is task 3.2 of the [session views plan](../plan/session-views.md).

## 1. Context and scope

A caller deletes a session and gets an answer at once. What happens next depends on how long the running turn has run. While the consumer Lambda follows the turn, for up to about 13.5 minutes, the delete waits behind it in the session's FIFO group. Later the turn is detached, the group is free, and the delete ends the turn within seconds. In both cases nothing shows that a delete was accepted, and other work can still start in the meantime.

This design makes both cases the same: the call answers at once, everyone can see that the session is being deleted, and the backend ends the turn and deletes the session within a minute.

**Measured on 2026-12-25** (times on `jntc4zjb`): Kiro stops the sandbox within seconds of a delete, also in the middle of a command. Two deletes of detached turns took 4 to 5 seconds from the call to `deleted`. The last commit was pushed 1 second after one of the calls and 29 seconds before the other. So a delete really ends the work, and there is no reason to let the caller wait for the turn.

**What exists and is used here.** ADR `sfnv3ncg`: `deleted` is final, a turn ends once, and `deletedTurnId` names the turn that a delete interrupted. ADR `j9je733j`: a retry of a delete with its key sends the same command again. ADR `j1mv4n4a`: every accepted prompt has a row that ends visibly. The activity read already has a field `deleting`, which is always `false` today.

**Scope.** A delete that a caller asks for (REST, MCP, the view), and the automatic close after a merge where it meets the same turn. Sessions deleted in Kiro Web stay as they are.

**Sources.** Code at `40889e0`: `packages/bridge/src/{lambda-consumer,settle,cloud-session,kas-engine}.ts`, `packages/core/src/{domain,config}.ts`, `packages/core/src/service/{index,queue,inbox}.ts`, `packages/core/src/repo/repository.ts`, `packages/github/src/wake.ts`, `packages/mcp/src/tasks/{delete,turn}-store.ts`, `packages/cdk/src/construct.ts`.

**Prior art.** Kubernetes stamps an object with a [`deletionTimestamp`](https://kubernetes.io/docs/concepts/overview/working-with-objects/finalizers/) when its deletion is accepted. The object keeps its status and stays readable, the stamp can't be taken back, and controllers that see it finish the work. This design takes the stamp, and not the list of finalizers: one component does the work here.

## 2. Why a design doc

The obvious way to show it, a new status, was allowed for in ADR `sfnv3ncg` and has costs that the ADR did not weigh. And a mark that says "being deleted" for ever, because something died at the wrong moment, would be worse than no mark.

## 3. Goals and non-goals

Goals:

- G1. A delete ends a running turn the same way however long the turn has run.
- G2. From the accepted call on, every reader sees that the session is being deleted, and nothing new starts in it.
- G3. No session stays "being deleted" without something that still works on it.
- G4. The records say what happened: the session was deleted while the turn ran.

Non-goals:

- N1. **Undoing a delete**, or a grace period before it. The view asks for a second click instead.
- N2. **Ending a turn without deleting the session.** Kiro has no cancel for a cloud turn.
- N3. **Saving the work of the interrupted turn.** What was pushed stays, and the rest is lost.

## 4. Overview

An accepted delete does two things, in this order: it puts the delete command on the session's queue, as today, and it writes `deleteRequestedAt` on the session. The time is a mark beside the status, which goes on telling what the session does.

The worker that follows a turn looks for the mark every 2 seconds. When it sees it, it stops following and returns. That frees the session's queue, and the delete command that waits there does the rest: it deletes the session in Kiro, ends the turn's record and closes the session. There is one path for a followed turn, a detached turn and an idle session.

The command is the work, and the mark makes it visible and quick. A session with a mark takes no new turn, because the repository refuses that write. A delete command that has begun is never put off, and it writes the mark itself if it is missing.

**The weakest part** is a delete that Kiro does not confirm. The command is tried again for up to 24 hours, soon at first and then every 15 minutes, and the session is then closed without knowing. If Kiro often fails to answer a delete, the metric in section 9 shows it, and the retry has to become faster or smarter.

## 5. Detailed design

### 5.1 The mark

`deleteRequestedAt` is a time on the session's META. It is written once: a second delete is accepted, answers the same, sends its command and leaves the first time. It is never cleared. A session that is deleted keeps it.

A status `deleting` would be stored the same way and `LOCKED_SESSION_STATUSES` could lock it. It is not chosen for three reasons:

- `status` is an input of `kiro_list_sessions`, so a new value changes that tool's schema for every client. It would have to be hidden under another name at every edge.
- It replaces what the session does. The view and the delete task want to say "deleting, a turn is running".
- The followed worker writes `idle` when its turn ends by itself in the same second. With a status that write must be refused and the turn ended in another way. With a mark both are true and nothing is lost.

This departs from the last sentence of the decision in `sfnv3ncg`, which expected a status. The rule of that ADR stays: the condition is in the repository's write.

**Command first, then mark.** The API sends the command, writes the mark and then fails the queued prompts.

| The API function dies or fails            | What is left         | What happens                                                                                                                                  |
| ----------------------------------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Before the command is sent                | Nothing              | The caller gets an error. The session is untouched                                                                                            |
| After the command, before the mark        | A command, no mark   | The delete happens, but waits for a followed turn as it does today. The bridge writes the mark when it takes the command, before it asks Kiro |
| After the mark, before the prompts failed | A command and a mark | The bridge fails the prompts, as it does today for prompts queued meanwhile                                                                   |

The other order would leave a mark without a command each time the function dies between the two. The delete command can also run before the API writes the mark. The session is then `deleted` and refuses it, which the API takes as success.

**A lost command.** The queue keeps a command for 4 days and has no dead-letter queue. If the consumer can't run for that long, the command is gone and the mark stays. The reconcile that already runs every 6 hours therefore sends the delete again for each session that is not `deleted` and whose mark is older than 25 hours, which is an hour more than a delete is tried (5.5). It takes them whatever their status, from the table scan it makes today, and outside the limit of 200 that holds for its check of idle sessions.

### 5.2 A turn that is being followed

`runTurn` races the prompt against the timer for detaching. A third contender reads the session every 2 seconds and wins when the mark is there. The worker then writes the events it holds, stops its engine and returns without a settle and without a catch-up. The session stays `running` with its `activeTurnId`, which the delete command reads a moment later and ends. A read that fails is ignored until the next one. An event that can't be written then is logged and dropped, because an error would keep the delete waiting for 15 minutes.

Before the race there is nothing to win, so the worker reads the mark at three points: before `session/new`, before `session/load`, and right before it sends the prompt to Kiro. It finds the mark there and returns the same way. A delete that lands after the last of these reads is seen by the race 2 seconds later. A read that fails here counts as "no mark" and the work goes on, because the race looks again. If the error stopped the worker instead, the turn would be recorded as running without ever having reached Kiro.

A turn of 13.5 minutes costs about 400 reads of one item, which is well under a cent per hundred turns.

A detached turn needs nothing new. A catch-up round that finds the mark stops, like one that finds the session deleted.

**How long it takes:** at most 2 seconds until the worker sees the mark, a few to stop it and start the next invocation, and 4 to 5 for the delete itself. Two cases take longer. While a sandbox starts or a session is loaded, each call to Kiro may take up to 60 seconds before the worker looks again. And when the worker was killed, SQS holds the session's queue until its message is visible again, up to 15 minutes.

### 5.3 Nothing starts after an accepted delete

The rule is one condition in the repository: a write that gives a session an `activeTurnId` is refused while the mark is there, and the caller is told `deleting`. It covers a launch's first turn, a queued prompt, a GitHub wake and any later path. Callers treat it as they treat `deleted` today. The later writes of a turn that runs already only clear that field, so they pass.

A launch is special, because the refused write also carries the id of the new Kiro session. The bridge then writes the id alone, starts no turn and returns, and the delete command behind it deletes that session. If that write fails too, the worker deletes the Kiro session itself, as it does today when a launch finds its session deleted.

Refusing early is politeness on top of that rule. The drains of the prompt queue and of the inbox treat a marked session as a deleted one, so prompts fail and wakes are dropped with the reasons they have today. In the API, every call that changes a marked session is refused with 409 and the reason `session_deleting`, with three exceptions. Another delete is accepted. Unlinking a pull request and stopping a wait work, as they do on a deleted session, so that a pull request is never stuck with a session that is on its way out. And a client that cancels the task of a running turn gets its acknowledgement as today, and nothing is sent.

### 5.4 Automatic closes

The close after a merge is decided when its turn is over, and carried out later by the same delete command. In between, a person may have sent a prompt. Today a detached turn is then cut off, and a short turn may have run, and opened a new pull request, before the close deletes its session. Only a caller's delete may end a turn, and a close is right only for the turn it was decided after.

So the close names that turn, and the session's record gets a new field, `lastTurnId`, which the repository writes together with `activeTurnId`. That covers a launch, a prompt and a wake. When the bridge takes a close, it writes the mark on three conditions: the session is `idle`, that turn is still the last one, and no prompt is queued. The first two are conditions of the write itself. If one does not hold, the close is not carried out:

- **A turn runs or a prompt is queued:** the close is put off with `closeAfterQueue`, as it is for queued prompts today. For a running turn that write has the condition that the session is still `running`. If the turn ended in that moment, the bridge looks again.
- **A later turn has run and ended:** the bridge asks for the decision again, for the last turn, with the message that the end of a post-merge turn sends today. A session that opened another pull request then stays.

A record from before this change has no `lastTurnId`, and a close that was on its way has no turn. Both count as matching, so that such a session can still be closed.

Pending wakes are dropped when the close is carried out and not when it is decided, so a session that stays keeps them. Their reason stays `auto_closed`. Once the mark is written, the close is a delete like any other. A redelivered close that finds the mark goes on and asks none of these questions, and a prompt that slipped in fails with `session_deleted`.

### 5.5 A delete that Kiro does not confirm

Today a failed call is logged and the record is closed, so a session may live on in Kiro, work on and hold a slot there. After this change the record is closed when Kiro has confirmed:

- The call succeeded, or
- a `session/load` after a failed call says that the session does not exist. That answer is known and used today. What `session/delete` answers for a session that is gone is not known.

A session that never got a Kiro id has nothing to confirm and is closed at once. A command that finds the session `deleted` already doesn't ask Kiro again and only finishes what is left to do.

Otherwise the command is tried again. The session shows as being deleted and keeps its slot, because Kiro probably still counts it.

**When it is tried again.** The next attempt comes after as long as the delete has waited already, at least 30 seconds and at most 15 minutes. The waits therefore double: about 30 seconds, 1, 2, 4 and 8 minutes, then every 15 minutes. A short fault is over within a minute or two when Kiro fails fast, and a long one costs about 100 attempts in 24 hours. The wait comes from the mark's age, so no counter is stored. A command that the reconcile sent again gets one attempt, and the record is closed if that fails. A delete that fails before its mark is known, because the session can't be read for instance, has no age to use and comes back after the queue's 15 minutes.

The longest wait stays at 15 minutes and does not grow to hours. An attempt takes seconds when Kiro fails fast. When Kiro hangs it takes up to 3 minutes, for three calls of up to 60 seconds each, and holds one of the bridge's workers (30 by default) for that time. That is a fair price every 15 minutes, while a longer wait would keep a slot taken for that much longer after Kiro is back.

SQS delivers a failed command again when its visibility timeout ends, which is 15 minutes for this queue. So the bridge sets the timeout of that one message to the wait before it reports the failure. If that call fails, the command comes back after 15 minutes, as every failed command does today. That the Lambda event source keeps the shorter timeout is checked first when this is built.

The retry ends in two ways without an answer from Kiro. A login whose key does not exist, is empty or is scheduled for deletion can't ask, so the record is closed at once. A key that can't be read for another reason counts as a failed attempt and is tried again: today one error stands for both, and it has to say which it is. And when an attempt fails later than 24 hours after the mark, the record is closed anyway. Every delivery tries to ask Kiro first, so a command that comes late, or that the reconcile sent again, still gets its chance. Both write `deletedReason: "unconfirmed"`, with a text for the client that says to look in Kiro Web.

Code that today reads any `deletedReason` as "deleted outside kiro-remote" has to tell the two apart: the "not found" text, and the retry of a delete with its key, which must answer success for `unconfirmed`.

### 5.6 What the records say

- **The turn** ends as `failed` with `session_deleted`, as today. A task that follows a turn of a deleted session gets one of three texts, from the stored record: "The session was deleted while the turn ran.", "… after the turn had ended.", or "… before the prompt ran." Today it always gets the last one. The read behind the task reports a turn that had ended as failed too, so it gets one more field that tells the difference. The status does not change. A turn that was recorded and whose prompt never reached Kiro counts as one that ran.
- **`external` only when it is true.** When Kiro answers that a session is gone and the mark is there, the delete was ours, and the reason is `session_deleted`.
- **The session** has `deleting: true` in the answers of `kiro_get_session`, `kiro_list_sessions`, `kiro_wait_for_events` and the REST routes behind them, only while it is being deleted. The activity read takes its existing field from the mark.
- **The delete task** is `working` with "The session is being deleted." It no longer mentions a queue.

## 6. Requirements

| Id    | Requirement                                                                                                                                                   |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DL-1  | A delete that a caller asks for MUST answer without waiting for a turn                                                                                        |
| DL-2  | The API MUST send the delete command before it writes the mark                                                                                                |
| DL-3  | The bridge MUST write a missing mark when it takes a caller's delete, before it calls Kiro                                                                    |
| DL-4  | The mark MUST NOT be changed or cleared once it is written                                                                                                    |
| DL-5  | A delete command that finds the mark MUST NOT be put off, whatever its source                                                                                 |
| DL-6  | A worker that follows a turn MUST stop following within 5 seconds of the mark when its reads succeed                                                          |
| DL-7  | A worker MUST read the mark before `session/new`, before `session/load` and right before it sends a prompt to Kiro                                            |
| DL-8  | A followed turn and a detached turn MUST both end as `failed` with `session_deleted` when they had not ended before                                           |
| DL-9  | A session whose prompt Kiro has taken MUST be `deleted` within a minute of the accepted call, with a worker free and Kiro answering                           |
| DL-10 | The repository MUST refuse a write that gives a marked session an active turn                                                                                 |
| DL-11 | A launch that finds the mark MUST NOT lose the id of its Kiro session: it is stored, or that session is deleted                                               |
| DL-12 | A prompt, a link, a wait and every other change of a marked session MUST be refused with `session_deleting`, except a delete, an unlink and the end of a wait |
| DL-13 | A marked session MUST count toward the session limit as it did before the mark, until it is `deleted`                                                         |
| DL-14 | An automatic close MUST NOT end a running turn                                                                                                                |
| DL-15 | An automatic close MUST NOT be carried out when a later turn has started than the one it was decided after                                                    |
| DL-16 | An automatic close that is not carried out MUST NOT drop a pending wake                                                                                       |
| DL-17 | A session with a Kiro id MUST NOT be `deleted` before Kiro has confirmed it, except as `unconfirmed`                                                          |
| DL-18 | A delete that Kiro has not confirmed MUST be tried again without a call by the client                                                                         |
| DL-19 | A delete MUST close the record as `unconfirmed` when the login has no usable key, or when an attempt fails later than 24 hours after the mark                 |
| DL-20 | A key that can't be read for another reason MUST NOT close the record before 24 hours have passed since the mark                                              |
| DL-21 | The reconcile MUST send a delete again for a marked session that is not `deleted` when its mark is older than 25 hours                                        |
| DL-22 | The reason `external` MUST NOT be given for a session with the mark                                                                                           |
| DL-23 | `kiro_get_session`, `kiro_list_sessions`, `kiro_wait_for_events` and the activity read MUST say that a marked session is being deleted                        |
| DL-24 | The names and input schemas in `tools/list` MUST stay the same. Only the description of `kiro_delete_session` changes                                         |
| DL-25 | A delete command MUST try to ask Kiro before it closes a record as `unconfirmed`, unless the login has no usable key                                          |
| DL-26 | A worker MUST go on when one of the reads of DL-7 fails                                                                                                       |
| DL-27 | The wait before the next attempt of a delete whose mark is known MUST be the age of the mark, held between 30 seconds and 15 minutes                          |

## 7. Worked examples

**A delete two minutes into a turn.** A turn `T1` began at 12:00:00 and is followed. A prompt `P2` waits in the queue.

| Time     | What happens                                                       | What a reader sees                            |
| -------- | ------------------------------------------------------------------ | --------------------------------------------- |
| 12:02:00 | The API sends the command, writes the mark, fails `P2` and answers | `running`, `deleting: true`, `P2` failed      |
| 12:02:02 | The worker sees the mark, writes its last events and returns       | The same                                      |
| 12:02:04 | The delete command is delivered. Kiro confirms at 12:02:07         | The same                                      |
| 12:02:07 | The record is closed                                               | `deleted`, `T1` failed with `session_deleted` |

Expected: one `turn.failed` for `T1`, one `prompt.failed` for `P2`, and no `turn.completed`. Commits stop within seconds of 12:02:07.

**A delete while the sandbox starts.** The call comes while `session/new` is under way. Kiro answers with the id `k1`. The write with `activeTurnId` is refused, `k1` is written alone, and the launch returns. The delete command deletes `k1`. Expected: the first turn has no turn record, its prompt failed with `session_deleted`, and Kiro has no `k1`.

**A delete while the session is loaded.** A queued prompt has written its turn, and `session/load` takes 20 seconds. The delete is accepted at second 5. The load answers, the worker reads the mark and returns. Expected: Kiro never gets the prompt, and the turn is `failed` with `session_deleted`.

**The turn ends by itself in the same second.** The worker writes `idle` and `completed` after the mark. The settle starts nothing. Expected: the stored turn stays `completed`, the session is `deleted`, and a task on the turn says that the session was deleted after the turn had ended.

**Kiro is down for an hour**, until 13:02. The mark is from 12:02:00, and each attempt fails after 3 seconds. The first fails at 12:02:07, and the next ones at about 12:02:40, 12:03:20, 12:04:50, 12:07:40, 12:13 and 12:25, then every 15 minutes, at 12:40 and 12:55. The one at about 13:10 succeeds. Expected: `deleting: true` until then, a prompt sent at 12:30 is refused with `session_deleting`, `deleted` at about 13:10, no second call by the client.

**A close meets a person's turn.** The close was decided after turn `T5`, and a person's prompt reaches the queue just before it. `T6` runs for 5 minutes, opens a pull request and ends. The bridge takes the close: the session is `idle`, but its last turn is `T6`. Expected: no delete, the decision is made again after `T6`, and the session stays because a pull request is open. If `T6` was detached and still runs, `closeAfterQueue` is written instead and the decision comes when it ends.

## 8. Alternatives considered

- **A1. Do nothing.** Document that a delete may wait up to 13.5 minutes. No code, but the view can't offer an honest delete button (SV-53), and a stuck turn can't be ended for those minutes.
- **A2. A status `deleting`.** One field fewer to read, and the lock for it exists. It changes the tools of every client, hides what the session does, and makes a turn that ends in the same second lose its result (5.1).
- **A3. The API deletes the session in Kiro itself.** The fastest way, and no worker has to look for a mark. But the API has neither the Kiro engine nor the right to read a login's key, and both are kept out of it on purpose. The worker would see its session vanish and still need the mark to know why.
- **A4. The worker that sees the mark deletes the session itself.** It saves one invocation, about 2 seconds. It is a second path beside the command, which is needed anyway for idle and detached turns.
- **A5. Mark first, and a sweep that finishes marked sessions.** One write makes a delete final, as in Kubernetes. But every death between the two steps would wait for the sweep, and a sweep every few minutes scans the whole table. The 6-hourly reconcile does this job here only for a command that was lost for days (5.1).

## 9. Cross-cutting concerns

- **Security.** Who may delete does not change. The mark is on the caller's own session. The delete uses the key of the session's login only.
- **Rollback.** An older version ignores the mark: a marked session is deleted as today, late behind a followed turn, and accepts prompts until then. An older version calls a session closed as `unconfirmed` "deleted outside kiro-remote", which is wrong but harmless.
- **Observability.** A metric for the time from the mark to `deleted`, one for each call that Kiro did not confirm, one for a session closed as `unconfirmed` and one for a delete that the reconcile sent again, with ids in the log. The last two should stay at zero.
- **Agents.** An agent that deletes a session no longer has to wait for a turn, and the skill says so. An agent that works in a session is stopped in the middle of a command. The skill, the tool's description and the docs say that a delete ends the running turn.
- **Tests.** Each requirement can be shown with the fake engine and the emulator, except that Kiro stops the sandbox, which was measured. The live harness gets a delete during a followed turn.
- **Decisions.** Two are recorded as ADRs: `tdqj4fjt`, the mark beside the status with the command sent first, which relates to `sfnv3ncg`, and `25z69sk5`, when a delete counts as done, with `unconfirmed`.

## 10. Open questions

None. The one that was open, and its answer on 2026-12-25:

- **Q-1.** How long is a delete tried again when Kiro does not confirm it? 24 hours, then the record is closed as `unconfirmed`. Until then the session holds one of the ten slots. The time has to stay well under 4 days, because the queue drops a command then.
