# fail a turn whose prompt was never sent

## Goal
A turn that was marked running but whose prompt never reached Kiro ends failed, never completed with the answer of the turn before it.

## Notes
A redelivered command that finds its own turn active starts a catch-up without the turn's ordinal (catchUpLeftover in packages/bridge/src/lambda-consumer.ts). The catch-up then takes the last turn of the replay. When the first delivery stopped between marking the turn running and sending the prompt, that is the turn before. Shown with a test in the review of #49: the engine's directory cannot be made and one DynamoDB call in failTurn fails too, and the redelivery records the prompt as completed. A hard kill in that window should do the same. A launch in the same position stays provisioning in that container. This is older than #49.

A direction: record on the turn that its prompt was sent, and let a redelivery fail a turn that has no such mark.

## Done when
- A test stops a follow-up after the turn is marked running and before the prompt is sent, delivers the command again, and the turn ends failed.
- The same for a launch: the session ends failed.
- A turn whose prompt was sent is still caught up as today.
