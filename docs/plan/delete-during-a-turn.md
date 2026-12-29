# Plan: A delete that ends a running turn

Plan name: `delete-during-a-turn`. Design: [`docs/design/delete-during-a-turn.md`](../design/delete-during-a-turn.md), with ADRs `tdqj4fjt` and `25z69sk5`. Plan issue: [34n25jpp](../issues/items/34n25jpp-plan-delete-during-a-turn-a-delete-that-ends-a-running-turn.md). The tasks, their dependencies and their progress are in the issues, and the delivery board shows them (see [Board](#board)). This page holds only what does not change task by task.

Finished on 2026-12-28 (#100): every task is built, and both gates are met.

## Roadmap

```mermaid
flowchart TD
    D["The design is accepted,<br/>its two decisions are ADRs"] --> P1["Phase 1: End the turn<br/>the mark, the worker, the API, the closes"]
    P1 --> G1{{"Gate 1<br/>a session is deleted during a followed turn,<br/>within a minute, on the deployed stack"}}
    D -.-> P2["Phase 2: Be sure that it is gone<br/>tried again until Kiro confirms, or unconfirmed"]
    G1 --> P2
    P2 --> G2{{"Gate 2<br/>the hour in which Kiro is down is played through,<br/>and the metrics stand at zero"}}
    G1 --> V["Session views, task 3.3<br/>the Delete button"]
    style P1 fill:#fde8c8,stroke:#d9822b
```

Phase 1 is the one that changes what people see. The dashed edge marks 2.1, which needs nothing from phase 1 and can start at once.

## What "keeps running" means

- The pipeline deploys on every merge, and its smoke checks stay green.
- Until 1.4 is deployed, a delete does what it does today, and no client sees a new field or a new refusal.
- The names and input schemas of the tools stay as they are, all the way.

## Ground rules

1. **The backend understands the mark before anyone writes it.** 1.1 to 1.3 are deployed before 1.4. Otherwise a session is marked and the worker beside it goes on.
2. **One task, one pull request.** Each merges and deploys alone and leaves `main` releasable.
3. **Every task has a way back:** a revert. The new fields are optional, and an older version ignores them. No task changes stored data.
4. **A rule lives in the repository's write** where the design says so. A check in a caller is only there to refuse early.
5. **A phase ends at its gate.** Later tasks may be built ahead.

## Phases and gates

| Phase                                                                                    | Delivers                                                                                                                                                 | Gate                                                                                                                                                                                           |
| ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [1 End the turn](../issues/items/ywtyxsg0-phase-1-end-the-turn.md)                       | A caller's delete is visible at once, ends the running turn, and nothing starts after it. An automatic close never ends a running turn                   | On the deployed stack, a session is deleted in the first minutes of a running turn: `deleting: true` in the next read, `deleted` within a minute, and the turn `failed` with `session_deleted` |
| [2 Be sure that it is gone](../issues/items/q4tn3v44-phase-2-be-sure-that-it-is-gone.md) | `deleted` only when Kiro has confirmed it, a delete that is tried again for 24 hours, `unconfirmed` after that, and a reconcile that finds a lost delete | The hour in which Kiro is down is a test that passes. After the deploy a real delete is confirmed, and the metrics for `unconfirmed` and for deletes sent again stand at zero                  |

Nothing here needs a person. An agent checks gate 1 with a session of its own, through the tools.

## Handing the work over

- **A task starts when what it reads exists,** whatever its phase. `issues ready` gives the order. Parallel tasks each get a session and a branch from `main`. Pull requests are never stacked. Branches are named `delete-during-a-turn/<id>-<slug>`, and pull requests `<type>(delete-during-a-turn/<id>): …`.
- **What can run side by side:** 1.1, 1.6 and 2.1 at once. After 1.2, both 1.3 and 1.5. 1.2, 1.3, 1.5, 2.2 and 2.3 all change `packages/bridge/src/lambda-consumer.ts`, so the later of two that run together is rebased and checked again.
- **One task, one prompt,** written with the `coding-agent-feature-prompts` skill as a feature already chosen. It names the task, the requirements (`DL-n`), the Done when and the section of the design.
- **The pull request shows the evidence** that its Done when asks for, and closes the task's issue in the same change, with a reason that says how each condition was met. The delivery board is built from the issues when someone looks, so no change rebuilds it.
- **No pull request only for the records.** What changes in the issues travels with work: a task's close and the follow-ups its author or reviewer finds go in the task's own pull request. A gate that can only be checked after the deploy is closed in the plan's next pull request, and so is what someone notices in use. Only when no more work is coming do the last closes get one of their own.
- **GitHub tests every pull request** (`ci`, since #101), and a pull request is done when `ci` is green on its last commit ([what runs where](../testing.md#what-runs-where)). A failing check on `main` stops every deploy. Each pull request is reviewed with the `code-review` skill, and everything that changes how a delete is carried out is high risk there.
- **A gate is checked, not assumed.** When the last task of a phase merges, check the gate and close the phase with the evidence, or open the task that is missing. With gate 1 met, issue `jntc4zjb` is checked against its own Done when, and task 3.3 of the [session views plan](./session-views.md) can start. It was closed with the plan.

## Board

The delivery board in `docs/delivery/` is built from the issues and the pull requests when someone looks, and its data is never committed. `pnpm board` serves it for people and doesn't stop (`/index.html?plan=delete-during-a-turn`); agents run `node docs/delivery/build-board.mjs --repo nikovirtala/kiro-remote`, which prints where the plan stands and any warnings.
