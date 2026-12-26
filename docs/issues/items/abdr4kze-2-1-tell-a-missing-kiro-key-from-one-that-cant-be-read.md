# 2.1 Tell a missing Kiro key from one that can't be read

## Goal
The bridge knows whether a login has no usable key or whether reading it failed.

## Notes
Ground for DL-19 and DL-20. Design sections 5.5. `packages/bridge/src/kiro-keys.ts` has one error for both today. No usable key means that the secret does not exist, is empty or is scheduled for deletion. Everything that catches today's error keeps its behaviour. Issue `axf1r7vk` wants the same distinction for clients.

## Done when
- A test for each cause: missing, empty, scheduled for deletion, throttled, access denied, a network error
- The callers that exist answer as before, with a test
