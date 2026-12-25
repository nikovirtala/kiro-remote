# 1.1 Read a session's activity for the view

## Goal
A service function and a method of `KiroRemoteClient` answer what the view shows: rows, turns with who started them and what they were asked, the queue, the session's status, and a cursor. No tool uses it yet.

## Notes
SV-8, SV-9 (the deleted part), SV-10 to SV-17, SV-44. Design section 5.3. In `packages/core/src/service` and the two clients in `packages/mcp/src` (`client.ts`, `http-client.ts`), with the REST route that the second needs. `getTurn` of the client doesn't say what a turn was asked, so it gets it.

## Done when
- The measured session of the design (47 events, as a fixture) gives six rows, `nextCursor` 47 and nothing more to read
- Reading page by page from any cursor gives every later text once, and no answer is over 200 events or 120,000 characters, counted as it is sent
- Tests cover a refused cancel, a turn that failed before its first step, a turn between two reads, a turn that GitHub started, queued and failed prompts, the owner of a deleted session, and another login
- Both clients answer the same, shown by the parity test
