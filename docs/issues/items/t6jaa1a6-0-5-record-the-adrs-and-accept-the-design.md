# 0.5 Record the ADRs and accept the design

## Goal
Propose the ADRs that do not wait for the trial, and mark the design accepted with its deferred questions.

## Notes
Four ADRs, each with the repository's adr tool (`adr_propose`): Cognito is the only authorization server for MCP clients, replacing the facade; token validation drops the client-id allow-list; dynamically registered clients are deleted after the age from 0.2; the CLI and passkey clients as decided in 0.4. The ADR for open DCR with its limits waits for task 2.3. Niko accepts them; an agent never does.

## Done when
- `adr list` shows the four ADRs accepted.
- The design's status line says accepted and each deferred question (Q-1, Q-2, Q-3 to phase 2, Q-7 to 1.1, Q-8 to 3.1) names its task.
- Tasks 1.4, 1.7 and 1.3 are linked `implements` to their ADRs.
