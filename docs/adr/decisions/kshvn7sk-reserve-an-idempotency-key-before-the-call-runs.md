# Reserve an idempotency key before the call runs

## Context
`withIdempotency` read the key, ran the call and stored the result afterwards, so nothing marked the key as taken in between. Two overlapping calls with one key ran twice (two `kiro_send_prompt` calls put two commands on the queue). A call that died after it queued its command left no trace of the key, and its retry minted new ids (`genId` in `launchSession`, `sendPrompt`) and had a second effect. `getIdempotency` was not a consistent read. The API Lambdas end after 29 seconds (`packages/cdk/src/construct.ts`), so an older claim on a key can only belong to a dead call. A rolled-back deploy must not read the new rows as stored responses: the old code treats every item under `IDEMP#<sub>#<key>` with `SK` `A` as one. The session views (`docs/design/session-views.md`, SV-36, SV-42) put buttons on these calls and need a stable reason for "the first call is still running".

## Decision
A call takes its idempotency key before it runs, and a second caller waits for the first or is told it is still running.

- The claim is a separate item under the same partition, `SK` `R` (the stored result stays `SK` `A`). A version without reservations reads only `A`, so a rollback never replays a reservation as a response. It holds a random owner token, the request fingerprint, `expiresAt`, and the ids the call mints (session, turn, command).
- One conditional `UpdateItem` takes the key: it succeeds when no reservation exists, or when the one there has run out and has the same fingerprint (`attribute_not_exists(PK) OR expiresAt <= :now AND fingerprint = :fp`). `ids` is set with `if_not_exists`, so a takeover keeps the ids of the call that died, and `ALL_OLD` tells the caller it is a takeover. A different fingerprint is `idempotency-key-reused`, open reservation or not.
- The result and the release of the reservation are one `TransactWriteItems`, conditional on the owner token. A call that lost its key writes nothing and answers with the result that stands. A call that throws or answers outside 2xx deletes its reservation (owner conditional) and the retry runs again.
- The reservation lasts `IDEMPOTENCY_RESERVATION_MS` (35 seconds), kept in `packages/core/src/config.ts`. It must exceed the API Lambda timeout (29 seconds) plus a margin for clock skew; `packages/cdk/src/construct.test.ts` fails when the timeout grows past it.
- The ids are kept on the reservation, not derived from the login and the key, because a call that fails releases its key and its retry must not meet the failed run's rows (a prompt row marked `failed`): a release deletes the reservation, and the next run mints new ids. The service functions `launchSession`, `adoptSession`, `sendPrompt` and `deleteSession` take the run (`ids`, `recovered`), find their own rows from an earlier run and go on: they do not count their own session against the limit of 10, are not refused as busy by their own prompt, write rows that exist already without failing, and send the command again under the same command id. A delete whose session the bridge already deleted answers success to a recovered retry.
- A second caller looks at the key every 250 ms for up to 5 seconds and returns the first call's stored result. After that it is refused: REST 409 `application/problem+json` with `type` and `reason` `idempotency-key-in-progress` and `Retry-After`; over MCP a tool error whose text starts with `idempotency-key-in-progress:`. The caller sends the same key again.
- Delivery is at least once. A command sent again after the queue's five minutes of content deduplication is dropped by the bridge from durable state: the session row (`launchAlreadyIssued`), the queued prompt row (`started`) and `activeTurnId`. A duplicate `delete` is not dropped but is idempotent.

Options considered:
1. Derive the ids from the login and the key and reserve nothing: no new item, but a released key meets the failed run's rows, and two overlapping calls still both run.
2. Store the reservation on the result item (`SK` `A`): one item, but a rolled-back version replays a reservation as a response.
3. Reserve with a conditional put and keep the ids in a second write: two writes, and a death between them loses the ids.
4. Separate reservation item, ids on it, one conditional update to take or take over (chosen).

## Scope
`packages/api/src/idempotency.ts` (`withIdempotency`, `withIdempotentResult`), `packages/api/src/problem.ts`, the idempotency methods of `packages/core/src/repo/repository.ts` (`reserveIdempotency`, `completeIdempotency`, `releaseIdempotency`, `getIdempotency`), `IDEMPOTENCY_RESERVATION_MS` in `packages/core/src/config.ts`, the `run` parameter of `launchSession`, `adoptSession`, `sendPrompt` and `deleteSession` in `packages/core/src/service/index.ts`, and the callers in `packages/api/src/routes.ts` and `packages/mcp/src/client.ts`. It does not change the commands the bridge reads or what a delete does.

## Consequences
- Overlapping calls with one key have one effect; a retry after a death finishes the first call under the same ids. A key whose call died is free again after 35 seconds, not 24 hours.
- Every keyed write costs one more conditional write (the reservation) and replaces the result put with a transaction; a replay costs one consistent read. The API role already has `grantReadWriteData`, which covers `UpdateItem`, `PutItem` and `DeleteItem`; a transaction needs no action of its own.
- A caller sees a new answer: 409 `idempotency-key-in-progress`. Clients must send the same key again, not a new one.
- Reservation items are written with a `ttl` of the reservation plus a minute, so they do not pile up. DynamoDB deletes them late, so the code compares `expiresAt` itself.
- Raising the API Lambda timeout past 29 seconds needs a larger reservation; the CDK test enforces it.
- A call whose only trace is a command (set config, cancel, answer permission, steer) still mints a new command id on a retry after a death. Those commands are not sent twice by a live retry, but a dead one can send one twice. Moving them onto reserved ids is left for later.
- Unresolved: a clock skew above the 6 seconds between the Lambda timeout and the reservation lets a retry take a key from a call that has just ended.
