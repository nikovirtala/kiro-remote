# A wake's items that went back to pending after an unsent turn wait for the next drain

## Goal
Items of a wake whose turn Kiro never got are taken again without waiting for a webhook or for another turn to settle, and without a loop when the same write fails each time.

## Notes
A choice made in the fix of 0yf65jvh and 77fyvpsa. When a wake turn ends as never sent, its items go back to `pending` (nobody got them), and the settle of that end does not drain the inbox (`drainWakes: false`): a drain would start a wake turn for them at once, that turn would fail the same way if the same write fails each time, and the items would go round for ever. They wait for the next drain: a webhook, the settle of another turn, or a person's prompt. One attempt for each of those. What is missing is a drain on a timer or an attempt counter on the item, so that they are retried after some time and given up on after some attempts. The prompts of a person do not have this: a failed prompt leaves the queue.

## Done when
- A wake item that went back to pending after an unsent turn is taken again after a bounded time, or dropped after a bounded number of attempts
- A test with a write that fails each time shows the number of attempts
