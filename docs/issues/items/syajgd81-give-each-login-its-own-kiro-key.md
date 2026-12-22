# give each login its own Kiro key

## Goal
Each login has its own Kiro API key, entered in the browser while connecting an assistant, and its sessions run with that key and no other. The single key of the deployment goes away.

## Notes
The design is docs/design/kiro-accounts.md and the decision is ADR a1c1q43y. It also closes the gap of gte8pc82: an engine no longer gets the bridge's AWS credentials.

## Done when
- A session runs only with the key of the login that launched it, with a test for every command that starts an engine.
- When a key cannot be read, nothing runs, no other key is used, and the event log says what to do.
- The connect page stores a key only for the login it shows, in the browser that started the sign-in.
- The single key, its setting and its checks are gone.
