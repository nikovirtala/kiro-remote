# Plan: Cognito as the only authorization server for MCP clients

Plan name: `native-cognito-oauth`. Design: [`docs/design/native-cognito-oauth.md`](../design/native-cognito-oauth.md). Plan issue: [rvkvex1f](../issues/items/rvkvex1f-plan-cognito-oauth-cognito-as-the-only-authorization-server.md). The tasks, their dependencies and their progress are in the issues; the delivery board shows them (see [Board](#board)). This page holds only what does not change task by task.

## Roadmap

```mermaid
flowchart TD
    P0["Phase 0: Decide<br/>questions for Niko, ADRs, accept the design"] --> G0{{"Gate 0<br/>ADRs accepted, deferrals named"}}
    G0 --> P1["Phase 1: Build beside<br/>DCR, CIMD, clients, validation, cleanup, smoke checks, CLI"]
    P1 --> G1{{"Gate 1<br/>deployed with the facade still named,<br/>smoke checks green, e2e still passes"}}
    G1 --> P2["Phase 2: Trial and cutover<br/>metadata names Cognito, run the supported clients"]
    P2 --> G2{{"Gate 2<br/>every supported client signs in through Cognito"}}
    G2 --> P3["Phase 3: Retire the facade<br/>soak, remove routes, code, items, client"]
    P3 --> G3{{"Gate 3<br/>no facade left, design frozen"}}
    P0 -.-> P1a["1.1, 1.2, 1.4, 1.5, 1.6, 1.8, 1.12<br/>need no decision"]
    P1a -.-> P1
    style P2 fill:#fde8c8,stroke:#d9822b
```

The dashed edge marks tasks of phase 1 that need no answer from phase 0, so agents can start them while Niko decides. Phase 2 is the cut-over: it is the only phase that changes what users see.

## What "keeps running" means

- claude.ai, Claude Code, Kiro CLI, Kiro IDE and Kiro Web sign in to `<host>/mcp` and call its tools.
- `kiro-remote login` and its token refresh work.
- The REST API under `/v1` accepts the same Cognito access tokens.
- The passkey add page `/passkeys/add` works.
- The pipeline deploys on every merge, and its smoke checks stay green.

Until the cutover, "keeps running" means through the facade. After it, through Cognito, with the facade still deployed as the way back until phase 3.

## Ground rules

1. **Build beside, then switch.** Phase 1 adds the Cognito side and changes nothing users get. The one switch is the setting from task 1.6, flipped in task 2.1.
2. **One task, one pull request.** Each merges and deploys alone through the pipeline and leaves `main` releasable. You never deploy by hand (`AGENTS.md`).
3. **Every task has a way back.** The cutover is reverted by reverting 2.1. Nothing before 3.2 removes anything the facade needs. The one task that moves data (3.4) is an idempotent deployment task with a dry run.
4. **Parity is the proof.** The cutover counts only when the 2.2 table shows each supported client works through Cognito, or lists the difference as accepted in 2.3.
5. **Nothing old is removed until its gate.** Phase 3 starts after gate 2 and Niko's soak sign-off (3.1). Removal is several pull requests, never the same release as the cutover (NCO-12).
6. **A phase ends at its gate.** Later tasks may be built ahead; nothing depends on a phase until its gate is met, and nothing deploys ahead of a gate unless it is inert.

Also from `AGENTS.md`: a pull request that needs a step only Niko can do carries the label `needs-niko` and lists the step under "After deploy". Changes to the pipeline's roles run `./scripts/pipeline.sh simulate` and put its last line in the pull request.

## Phases and gates

| Phase                                                                        | Delivers                                                                                                                                                                                                      | Gate                                                                                                                                                                                                            |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [0 Decide](../issues/items/d8atwbrw-phase-0-decide.md)                       | Answers to Q-4, Q-5, Q-6 and Q-10; four ADRs; the design accepted with Q-1, Q-2, Q-3 (phase 2), Q-7 (1.1) and Q-8 (3.1) deferred.                                                                             | The ADRs are accepted and the design's status says accepted.                                                                                                                                                    |
| [1 Build beside](../issues/items/0ms4z4br-phase-1-build-beside.md)           | DCR, CIMD policies, the CLI and passkey clients, validation without the client-id allow-list, scope hints, the authorization-server setting, the cleanup Lambda and alarm, smoke checks, CLI and e2e support. | Deployed with the facade still named; discovery lists `registration_endpoint` and `client_id_metadata_document_supported`; smoke checks report DCR on, the policies and 0 DCR clients; `pnpm e2e` still passes. |
| [2 Trial and cutover](../issues/items/zgzpj695-phase-2-trial-and-cutover.md) | The metadata names Cognito; each supported client run through it; Q-1, Q-2, Q-3 decided; the docs rewritten.                                                                                                  | Every supported client signs in, calls `/mcp` and refreshes through Cognito; `pnpm e2e` passes; the ADR is accepted.                                                                                            |
| [3 Retire the facade](../issues/items/h989esre-phase-3-retire-the-facade.md) | The facade's routes, Lambdas, KMS key, handlers, stored items, client and options removed; the design frozen.                                                                                                 | No facade code or infrastructure remains; deploy and smoke checks green; each supported client signs in once more; the design is frozen.                                                                        |

Tasks that need Niko (label `needs-niko`): 0.1, 0.2, 0.3, 0.4, 0.5 (accepting the ADRs), 2.2 (running the clients), 2.3 and 3.1.

## Handing the work over

- **A task starts when what it reads exists,** whatever its phase. `issues ready` gives the order. Parallel tasks each get their own session and branch from `main`; pull requests are never stacked. Branch names: `native-cognito-oauth/<id>-<slug>`; pull request titles: `<type>(native-cognito-oauth/<id>): …`, in the commit style of this repository.
- **One task, one prompt,** written with the `coding-agent-feature-prompts` skill as a feature already chosen. It names the task id, the requirement ids (`NCO-n`), the Done when and the design section to read.
- **The pull request shows the evidence** its Done when asks for and closes the task's issue in the same change, with a reason saying how each condition was met. It rebuilds the board's data and commits it with the close.
- **A gate is checked, not assumed.** When a phase's last task merges, check the gate and close the phase issue with the evidence, or open the task that is missing. When gate 3 is met, close the plan issue.

## Board

The delivery board in `docs/delivery/` is never served: rebuild its data with `pnpm board` after closing tasks, commit it with them, and open it locally with any static server (`npx serve docs/delivery`, then `/index.html?plan=native-cognito-oauth`).
