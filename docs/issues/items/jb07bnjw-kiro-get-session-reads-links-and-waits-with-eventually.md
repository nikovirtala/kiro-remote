# kiro_get_session reads links with eventually consistent reads, so a read right after a link or an unlink may not show it

## Goal
A read of the session record that a client makes after a link or an unlink has been answered shows that change.

## Notes
Found in task 2.4 (m8wwpgp1). `Repository.queryLinks` and `Repository.getPrLink` in packages/core/src/repo/repository.ts send a Query and a Get without `ConsistentRead`, so DynamoDB may answer a read made just after a link or an unlink with the row as it was, and a client that reads to see the effect of its own call (the session view does, SV-55) sees the link still there after an unlink, or not there after a link. The waits are not affected: `queryWaits` asks for `ConsistentRead`. Only the links are read without it. The view now reads once more before it believes a record that contradicts an accepted click, which hides most of it, but one client is enough to see it, and the model has no such rule. A fix asks for strongly consistent reads where the links of a session record are built for a caller; a GSI cannot be read so, so the reverse rows (the Query) and the PR rows (the Get) are the ones to read.

## Done when
- kiro_get_session and GET /v1/sessions/{id} read the links with ConsistentRead
- A test on the AWS Emulator, or on the in-memory store, checks the reads ask for it
