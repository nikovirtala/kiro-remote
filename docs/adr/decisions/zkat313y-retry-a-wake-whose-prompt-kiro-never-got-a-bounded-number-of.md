# Retry a wake whose prompt Kiro never got a bounded number of times, with the count on its inbox item

## Context
A wake turn can end with `not_sent`: its prompt never reached Kiro because a write failed or its worker stopped before the prompt (ADR 8kq404jn). Nobody got the wake's inbox items, so they have to be taken again. Two simple answers fail. If the end of that turn drains the inbox at once, a write that fails each time claims the items for a new turn that fails the same way, and the loop has no end. If the items wait for the next drain that something else causes, they may wait for ever: after a merge there may be no other event, and a wake that would close the session never leads to that decision.

## Decision
A wake whose turn ended with `not_sent` is tried again a bounded number of times, and then dropped with the reason `not_sent`. The count and the time before which the wake is not due stand on its inbox item.

- The end of such a turn gives the items back only while they are still claimed for that turn, counts the try on each, and makes it not due for a while that grows with the count. The last try drops the item.
- A drain is asked for when the item is due. A drain before then does not take it, so the other wakes of the session are taken at once and this one cannot go round.

Options considered:
1. Drain the inbox at once, as after any failed turn. A write that fails each time sends the items round for ever.
2. Leave the items for the next drain that something else causes. There may be none.
3. Ask for a delayed drain and keep no count. Each failed try asks for another: the same loop, slower.
4. Carry the count in the drain message. A drain that something else causes in between starts a try that knows nothing of the message, and the count is lost.
5. The count and the time on the item (chosen).

## Scope
The inbox item (`packages/core/src/repo/`), the end of a wake turn whose prompt was not sent in the bridge (`packages/bridge/src/lambda-consumer.ts`, `settle.ts`), and what the wait state (`packages/core/src/service/waits.ts`) and the wait task (`packages/mcp/src/tasks/wait-store.ts`) say of such an item. Not covered: a wake turn that fails for another reason before Kiro gets its prompt, such as a load of the session that fails or a login with no key, whose wake is consumed (issue sep15a8f); and a wake turn that Kiro got and that failed.

## Consequences
- A wake that cannot be sent ends, as dropped with `not_sent`, after a bounded number of tries. How long that takes is at least the sum of the waits between tries and the time of each try, which is longest when a try's worker stops and its command comes back after the queue's visibility timeout. A wake that is due also waits, like any other, for the session to be idle and for the login's session limit.
- A dropped wake that would have closed the session leaves it open: no turn ran to decide the close after.
- A wait task that follows such a wake is not final while the wake is tried again, and fails with `not_sent` when it is dropped.
- How many tries and how long each wait is are settings, in `packages/core/src/config.ts`.
