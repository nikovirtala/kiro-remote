# The kiro-cli version test that expects a refused connection passes a port another process may take

## Goal
`packages/core/test/kiro-cli-version.test.ts` "fails, and says what it read, when the manifest cannot be reached" closes its fixture server and then reads the same address, expecting exit 1 and `ECONNREFUSED`. In CI run 53152718602 (PR 125, ef7257c, job `emulator suites`) it got exit 0: something else listened on the freed port. The same test passed in the `tests` job of that run, and no code of `packages/core` changed in PR 125.

## Done when
- The test reads an address that nothing can listen on (a port held closed for the test, or a reserved address), and does not depend on a freed port staying free
- It passes in the `emulator suites` and `tests` jobs
