# A prompt that the API failed as not_sent can still run, and its turn then ends twice

## Goal
A prompt that the API has told its caller failed (`not_sent`) never runs, and its turn does not end twice.

## Notes
Found in task 1.4 (`9gb0zaa7`), which closed the same window for a delete. `sendPrompt` stores the prompt, sends the command and, when the send throws, fails the prompt with `not_sent` and rethrows, so the caller is told that it will not run. A send that throws after the queue accepted the message (a timeout, say) leaves a command that the bridge delivers. If the bridge has begun the turn by then (`beginResume` wrote `running` and the turn's row is written), `LambdaConsumer.queuedPromptStarted` finds the prompt `failed` in a session that is not marked, logs `queued_prompt_failed_before_start` and goes on. The turn runs and ends once in its row and once in the log as `queued_prompt_failed`, for a prompt whose caller was told that it did not run. The window is the time between `beginResume` and the write that marks the prompt started, so it is narrow. Closing it means not running the turn, and then the session has to go back to `idle`: in a session that is being deleted the delete command ends the turn and the session, which is why task 1.4 stops there and does nothing else.

## Done when
- A prompt that is failed while its turn is being stored does not run in a session that is not being deleted, and the session is not left `running`
- The turn has one end in its row and in the log
- A test for it
