# A turn that ends in the real-server browser test shows 'Ended. The result is not known.' and not 'Finished'

## Goal
The test 'opens a session, follows a turn that runs, and shows how it ended' in packages/mcp/test/browser/session-view.test.ts passes on main again.

## Notes
Found in 2.1 (n25mqcn5). It fails on main at c19a35a, without any change of 2.1: after the session goes idle the card says 'Ended. The result is not known.' where the test expects 'Finished ('. Not fixed there.

## Done when
The test passes against the real server, or its expectation is corrected with the reason.
