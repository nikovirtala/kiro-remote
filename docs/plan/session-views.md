# Plan: Kiro sessions as a view inside the conversation

Finished on 2026-12-29: every task is built, and the view has been in daily use in Claude since 2026-12-26, delete included.

Plan name: `session-views`. Design: [`docs/design/session-views.md`](../design/session-views.md). Plan issue: [te9ps5ny](../issues/items/te9ps5ny-plan-session-views-kiro-sessions-as-a-view-inside-the.md). The tasks, their dependencies and their progress are in the issues, and the delivery board shows them (see [Board](#board)). This page holds only what does not change task by task.

## Roadmap

```mermaid
flowchart TD
    D["The design is accepted,<br/>its questions are answered"] --> P1["Phase 1: See<br/>the activity read, the page, the list, the tools"]
    P1 --> G1{{"Gate 1<br/>a card follows a running turn in Claude,<br/>on the desktop and on iOS"}}
    G1 --> P2["Phase 2: Act<br/>discuss, follow-up, note, pull requests"]
    P2 --> G2{{"Gate 2<br/>a follow-up from the card runs word for word"}}
    D -.-> P3["Phase 3: Delete<br/>what Kiro does, a short design, the button"]
    J["Issue jntc4zjb<br/>the backend ends a running turn"] --> P3
    G2 --> P3
    P3 --> G3{{"Gate 3<br/>a session is deleted from the card during a turn"}}
    style P1 fill:#fde8c8,stroke:#d9822b
```

Phase 1 is the one that turns the view on. The dashed edge marks 3.1 and 3.2, which need nothing from the other phases and can start at once. There is no phase that decides, because the design left no question open.

## What "keeps running" means

- Every client that does not declare MCP Apps gets the same 19 tools and the same resources, byte for byte.
- The 19 tools behave as today for every client. The view uses them and does not change them.
- The pipeline deploys on every merge, and its smoke checks stay green.

## Ground rules

1. **Build beside, then switch.** Nothing before 1.4 changes what anyone gets.
2. **One task, one pull request.** Each merges and deploys alone and leaves `main` releasable.
3. **Every task has a way back:** a revert. No task moves data.
4. **The view is useful after each phase.** Phase 1 alone lets a person follow sessions. It is a step and not the goal: a view that can't act was judged too little.
5. **A phase ends at its gate.** Later tasks may be built ahead.

## Phases and gates

| Phase                                                  | Delivers                                                                                                    | Gate                                                                                                                                                |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| [1 See](../issues/items/1ex6e0te-phase-1-see.md)       | The read behind the view, the page, the list, and the two tools for clients that declare MCP Apps           | In Claude, on the desktop and on iOS, one card follows a running turn to its end with no further call by the model. Other clients get what they got |
| [2 Act](../issues/items/zzva1hq9-phase-2-act.md)       | Discuss in chat, follow-ups, the note for the model, and pull requests                                      | A follow-up from the card runs word for word, a pull request is linked and waited for from the card, and the model looks before it acts             |
| [3 Delete](../issues/items/16813832-phase-3-delete.md) | What Kiro does with a turn when its session is deleted, a short design for issue `jntc4zjb`, and the button | A session is deleted from the card while a turn runs: "deleting" at once, "deleted" within a minute                                                 |

What needs a person: opening the view in Claude for gates 1, 2 and 3. The design of 3.2 was accepted on 2026-12-26.

## Handing the work over

- **A task starts when what it reads exists,** whatever its phase. `issues ready` gives the order. Parallel tasks each get a session and a branch from `main`. Pull requests are never stacked. Branches are named `session-views/<id>-<slug>`, and pull requests `<type>(session-views/<id>): …`.
- **What runs side by side agrees on the data first.** The shape of `kiro_view_activity` in section 5.3 of the design is what 1.1, 1.2 and 2.5 are built against.
- **One task, one prompt,** written with the `coding-agent-feature-prompts` skill as a feature already chosen. It names the task, the requirements (`SV-n`), the Done when and the section of the design.
- **The pull request shows the evidence** that its Done when asks for, and closes the task's issue in the same change, with a reason that says how each condition was met. The delivery board is built from the issues when someone looks, so no change rebuilds it.
- **No pull request only for the records.** What changes in the issues travels with work: a task's close and the follow-ups its author or reviewer finds go in the task's own pull request. A gate that can only be checked after the deploy is closed in the plan's next pull request, and so is what someone notices in use. Only when no more work is coming do the last closes get one of their own.
- **GitHub tests every pull request** (`ci`, since #101), and a pull request is done when `ci` is green on its last commit ([what runs where](../testing.md#what-runs-where)). A failing check on `main` stops every deploy.
- **A gate is checked, not assumed.** When the last task of a phase merges, check the gate and close the phase with the evidence, or open the task that is missing.

## Board

The delivery board in `docs/delivery/` is built from the issues and the pull requests when someone looks, and its data is never committed. `pnpm board` serves it for people and doesn't stop (`/index.html?plan=session-views`); agents run `node docs/delivery/build-board.mjs --repo nikovirtala/kiro-remote`, which prints where the plan stands and any warnings.
