# A launch worker that dies after session/new leaves a Kiro session that nothing names

## Goal
A Kiro session that `session/new` made is never left without a record that names it, whatever happens to the worker between `session/new` and the write of its id.

## Notes
Found in task 1.3 (qwdgfdf4), which asked what a worker that dies between `session/new` and the write of the Kiro id does. Today (`LambdaConsumer.launch`, packages/bridge/src/lambda-consumer.ts): the id is written only after `session/new` has answered, in the same write that gives the session its first turn. A worker that is killed in between leaves a Kiro session that no row names. SQS delivers the launch again after its visibility timeout (15 minutes): `launchAlreadyIssued` finds the row `provisioning` without an id, and the launch calls `session/new` a second time. The first Kiro session keeps living in Kiro and holds a slot there, and a delete of the session closes the record without asking Kiro, because a session with no Kiro id has nothing to confirm (design 5.5). Task 1.3 does not change this, with or without the mark. It makes one thing better in a marked session: the second delivery stops at the read before `session/new` and makes no second Kiro session. The leak of the first stays. The cause is that Kiro, not kiro-remote, mints the id, so it cannot be written before the call. Options to weigh: list Kiro sessions by their creation time and repositories when a launch is delivered a second time, or have the reconcile ask Kiro for sessions that no row names.

## Done when
- It is decided whether a Kiro session made by a killed launch can be found and deleted, and by what
- A test kills the worker between `session/new` and the write of the id and shows what is left in Kiro and in the table
