# Emulator tests that fail on AWS Emulator 1.0.1388, on main too

## Goal
The emulator tests of the OAuth facade, the prompt queue, the change feed and the sweep pass again on the latest AWS Emulator, or the gap is named in docs/testing.md.

## Notes
On emulator 1.0.1388 (2026.12.25), with KIRO_REMOTE_EMULATOR_TEST=1, these fail on main at adf7c10 as on the branch of 1.1: packages/api/test/emulator.test.ts (a replayed callback is refused: 400, expected 302), packages/bridge/test/queue-emulator.test.ts (three cases), packages/github/test/feed-emulator.test.ts (ten writers at once; a page boundary) and, in one of two runs, packages/github/test/sweep-emulator.test.ts. Found while proving the session view's read (1n45r0b1), which does not touch them.

## Done when
Each listed test passes on the latest emulator, or docs/testing.md names what the emulator does differently and the test says so.
