# A browser test for a login that may only read: the card shows the refusal

## Goal
The card shows 'Not sent. This login may not send prompts.' for a login without sessions:write, tested in basic-host against the real server.

## Notes
Found in 2.2 (9zya5q1n). The rule is a unit test (insufficient_scope is a refusal) and the browser test of 2.2 uses a login that may write. A second real server and host in the same file is needed, since the stdio factory takes the scopes of its login.

## Done when
A browser test with a read-only login sends a follow-up and sees the refusal and its words, and no second call
