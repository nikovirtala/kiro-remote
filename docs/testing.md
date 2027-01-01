# Running the tests

kiro-remote has two kinds of checks: fast, fully offline unit/integration tests
(Vitest) run per package, and a live end-to-end harness that needs a deployed
stack. All commands below use the pinned toolchain via `mise exec --`; drop that
prefix if you manage Node/pnpm yourself.

## Everything at once

From the repository root:

```bash
mise exec -- pnpm install   # once
mise exec -- pnpm test      # runs `pnpm -r test` across every package
mise exec -- pnpm build     # type-check all packages (no emit)
mise exec -- pnpm lint      # biome check .
```

`pnpm test` fans out to each package's `test` script (`vitest run`) and covers
core, auth, bridge, api, mcp, cdk, and the e2e harness's own unit tests.

## What runs where

Three places run tests, and they run different sets.

**A pull request, and every push to `main`:** [`.github/workflows/ci.yml`](../.github/workflows/ci.yml).

- Job `lint, build and verify` always runs, and so does `ci`. The jobs `tests`, `browser tests` and `emulator suites` run on every push to `main`, and on a pull request unless it changes only documents and records ([documents and records](#documents-and-records)).
- Job `lint, build and verify`: `pnpm lint`, `pnpm build`, and `adr verify` and `issues verify` with the full history, against the base branch on a pull request.
- Job `tests`: every package, and the unit project of mcp.
- Jobs `browser tests (n/4)` and `browser tests (every button)`: the browser project of mcp with Chromium, every file in the MCP Inspector (`test/browser/card-host.ts`). The files run one after another on a runner: `every-button.test.ts`, about 6 minutes alone, has a runner of its own, and the other files are spread over four (`KIRO_REMOTE_BROWSER_EXCLUDE` leaves a file out of the shards). Add a runner when the slowest job passes 8 minutes. A new button of the card needs a row in `TABLE` of `packages/mcp/test/browser/every-button.test.ts` and a state of that test that shows it.
- Job `emulator suites`: the packages in its `EMULATOR_PACKAGES` (core, bridge, api and github) with `KIRO_REMOTE_EMULATOR_TEST=1`, against a started [AWS Emulator](https://docs.aws.amazon.com/emulator/latest/userguide/getting-started-linux.html), which needs no account and no credentials. A name in that list that matches no package fails the job, and `packages/core/test/emulator-packages.test.ts` fails when a package outside the list has a file that asks for the emulator (`emulatorEnabled()` or `KIRO_REMOTE_EMULATOR_TEST`).
- Job `what changed`: whether the suites are needed (`scripts/suites-needed.sh`), and whether something that goes into the bridge image changed (`scripts/image-changed.sh`: the Dockerfile's `COPY` sources, the version file `packages/bridge/kiro-cli.version` among them, and the engine smoke's own files, but not test files). It says yes on every push to `main`.
- Job `engine check (kiro-cli, linux/arm64)`: only when `what changed` said yes. On a GitHub-hosted arm runner it runs `scripts/engine-smoke.sh`: [builds the bridge image and starts the engine in it](#building-the-bridge-image-and-the-engine-smoke). It installs kiro-cli from Kiro's servers, which is why a pull request that does not touch the image does not run it.
- Job `ci` is green when `lint, build and verify` and `what changed` succeeded, when `tests`, `browser tests` and `emulator suites` each passed or were not needed (`what changed` said the suites are not needed, so they were skipped), and when the engine check passed or wasn't needed. It is red when one of them failed or was cancelled, or was needed and did not run, and when `what changed` gave no answer: a skipped job is not a success where the job was needed (`scripts/ci-verdict.sh`, tested in `packages/core/test/ci-engine.test.ts` and `ci-suites.test.ts`).
- Nothing is skipped in silence. The browser and emulator jobs set `KIRO_REMOTE_REQUIRE_SUITES`, and a suite that cannot run there fails. Job `tests` skips both kinds on purpose, since the other jobs run them.
- No job runs the screenshot suites. They run only with `KIRO_REMOTE_SCREENSHOTS=<folder>` (see the sections on the browser tests below), and are skipped in every job.

**The daily kiro-cli workflow** ([`kiro-cli-version.yml`](../.github/workflows/kiro-cli-version.yml)) runs no tests of the product. It opens the pull request that moves the kiro-cli version, and the pull request runs `ci` like any other ([moving the version](#moving-the-version)).

**Your machine, `pnpm check`:** lint, build, every package's tests, `adr verify` and `issues verify`. It does not build the bridge image: run `scripts/engine-smoke.sh` for that (Docker needed). The browser suites are skipped without the MCP Inspector (from `pnpm install`) and a Chromium, and the emulator suites without `KIRO_REMOTE_EMULATOR_TEST=1`. The last line of `pnpm check` says which kinds did not run (`scripts/suites-note.mjs`).

**The deploy pipeline, on every merge to `main`** ([`docs/pipeline.md`](pipeline.md)): `pnpm check`, then the deploy, the smoke checks and the deployment tasks. It skips what your machine skips, and it runs the work of the jobs `lint, build and verify` and `tests` again.

A pull request is done when its `ci` check is green on its last commit. Anyone, an agent included, can
leave the browser and emulator suites to CI and need not run them first.

### Documents and records

A pull request that changes only documents and records, a pull request that only adds a review file among them, gets a green `ci` from `lint, build and verify`
alone, in about a minute: `what changed` says the suites are not needed, and the three suite jobs are
skipped. `scripts/suites-needed.sh` reads the changed names, as the workflow lists them with
`git diff --name-only --no-renames HEAD^1 HEAD`, and says `false` only when every one is on its list:

- `AGENTS.md`, `README.md`, `SECURITY.md`, `LICENSE`;
- the Markdown files directly in `docs/`, `docs/design/`, `docs/plan/` and `docs/reviews/` (the review files of the code-review skill);
- the Markdown, YAML and TOML files anywhere under `docs/adr/` and `docs/issues/` (the decision log and the issue log, which `lint, build and verify` reads).

Everything else needs the suites: a file of a kind nobody listed, a Markdown file somewhere else, and an
empty list of changes (nothing is known to be safe). A push to `main` runs everything. `--no-renames`
matters: a file moved from `packages/` into `docs/` lists its old name too, which is code.

A file that a test or a build reads is not a document, because the job that reads it is skipped when
only documents changed. These are read, and so are not listed (survey of the tests, sources and scripts):

- `tasks/README.md`, read by `packages/pipeline/src/tasks.test.ts`, and the files of `tasks/`;
- `packages/mcp/skills/` (Markdown), served by the MCP server and embedded in the API bundle: `packages/mcp/test/skills*.test.ts`, `packages/cdk/src/api-bundle.test.ts`;
- `.github/workflows/`, read by `packages/core/test/ci-engine.test.ts`, `emulator-packages.test.ts` and `kiro-cli-version.test.ts`;
- `deploy.toml`, `deploy.env.example` and `packages/bridge/kiro-cli.version`, read by `packages/pipeline` and `packages/cdk` tests;
- JSON fixtures and schemas under `packages/*/test/` and `packages/core/schemas/`.

No test reads a file in `docs/` or the top-level documents above. If one starts to, take that file off the
list in `scripts/suites-needed.sh` (or the test fails first, since `ci-suites.test.ts` checks that no test
reads a listed file). A new kind of document goes on the list in the same script, with a test case.

**What is tested.** On a pull request GitHub checks out `refs/pull/<n>/merge`: the last commit of the
branch merged into its base as the base is at the time of the run. That one commit is tested, and a
commit before the last one need not pass. On a push to `main`, the commit pushed is tested. A branch
that conflicts with its base has no merge commit, so it gets no run at all and no `ci` check. Rebase
it instead of waiting: kiro-remote wakes the session about the conflict
([what wakes a session](github.md#what-wakes-a-session)).

**`ci` is required.** The ruleset `main` on the default branch requires the check `ci` from GitHub
Actions to merge, blocks force pushes and deletions, has no bypass, and does not require a branch to
be up to date with `main`. A pull request that was last pushed before the workflow came to `main`
has no `ci` run, so it shows `ci` as expected and cannot be merged until its next push starts one.

`KIRO_REMOTE_REQUIRE_SUITES` is the one switch. It holds the kinds of suite that must run, `browser`,
`emulator` or both, separated by a comma. It is read where the suites decide to skip:
`whyNotHere()` in `packages/mcp/test/browser/card-host.ts` (the Inspector, Chromium), and
`emulatorEnabled()` (`KIRO_REMOTE_EMULATOR_TEST=1`), both from `packages/core/src/testing/suites.ts`.
Where a kind is required and cannot run, the test file throws as it loads, and the job is red. With
the emulator required and running, a missing emulator fails the first call a test makes to it.
Unset, as on your machine, the suites are skipped and say why.

Job `emulator suites` installs one pinned version of the emulator, `EMULATOR_VERSION` in `ci.yml`,
from its versioned package URL, and checks the file against `EMULATOR_SHA256` before it installs it.
It starts the emulator on `127.0.0.1:9297` with telemetry off, and points the tests at it with the
variables of the section below. The job holds no AWS credentials: the emulator's own
`emulator_credentials` are the only keys the tests see.

AWS [recommends the latest version](https://docs.aws.amazon.com/emulator/latest/userguide/versioning.html),
and describes installing a given one so that results change only when you upgrade. Since `ci` is
required to merge, a new release must not be able to stop every merge, so the version is pinned. To
move the pin, in a pull request of its own:

1. Find the version in `https://downloads.aws.com/aws-emulator/packages/aws-emulator/LTS/versions.json`.
   It is listed with a fourth part (`1.0.1418.1`), and the package's name has three
   (`aws-emulator_1.0.1418-1_amd64.deb`).
2. Download that package and its `.sig`, and verify the signature as
   [Getting started on Linux](https://docs.aws.amazon.com/emulator/latest/userguide/getting-started-linux.html#getting-started-linux-verify) shows.
3. Set `EMULATOR_VERSION` to the version and `EMULATOR_SHA256` to the output of `sha256sum` on the
   package you verified.
4. A green `ci` on that pull request is the test of the new version. If a suite fails, read the
   release notes: the emulator may now be closer to AWS, or it may have a bug to report.

## A single package

Use the workspace filter to run just one package's tests:

```bash
mise exec -- pnpm --filter @nikovirtala/kiro-remote-core test
mise exec -- pnpm --filter @nikovirtala/kiro-remote-auth test
mise exec -- pnpm --filter @nikovirtala/kiro-remote-bridge test
mise exec -- pnpm --filter @nikovirtala/kiro-remote-api test
mise exec -- pnpm --filter @nikovirtala/kiro-remote-mcp test
mise exec -- pnpm --filter @nikovirtala/kiro-remote-cdk test
```

## DynamoDB paths against the AWS Emulator

CI runs the emulator tests on every push to `main` and on every pull request that changes more than documents and records, against the version that `EMULATOR_VERSION` pins in
[`ci.yml`](../.github/workflows/ci.yml) ([what runs where](#what-runs-where)). On your machine, use
that version, or a newer one if you want to see what changes. Start a fresh emulator for a run: the
tests create and delete their own tables and queues, but a stopped emulator is the only reset.

What the emulator does differently from DynamoDB, as far as these tests meet it:

- **A `TransactWriteItems` takes about 54 ms on the emulator, whatever its size** (a
  `PutItem` takes 2 ms). On DynamoDB, CloudWatch shows `SuccessfulRequestLatency` for
  `TransactWriteItems` at 20 ms on average and 15 ms at least, over 89 requests on this
  repository's table. Every other transaction on an item that is part of one in flight is
  cancelled with `TransactionConflict` at once, as DynamoDB does, so writers that share a
  counter (the change feed's `seq`) wait about 2.7 times longer for each other. The feed
  retries with an exponential pause that is longer than that (`packages/core/src/repo/feed.ts`),
  and the tests of ten writers and of a sweep with five webhooks pass on it. Measured on 1.0.1392,
  three runs each: 10 and 20 writers at once on one account all commit; of 30, one or two gave
  up in each run, and the feed they left had no gap and no repeat.
- It evaluates no IAM, so no test proves a permission.

`packages/api/test/emulator.test.ts` runs the OAuth facade's storage (the
single-use transaction, driven through a whole sign-in with a cookie: authorize, the first
callback, Connect and the second callback; the same callback replayed and made twice at once, the
one-time code, `ConsistentRead`, the registered-client `ttl` and its renewal) against the [AWS Emulator](https://docs.aws.amazon.com/emulator/latest/userguide/),
which implements the real DynamoDB conditional-write and `ReturnValues` behavior
that the in-memory fakes only imitate. It is skipped by default on your machine, and run by CI. To run it, start
the emulator, load its connection variables (see the user guide), and set
`KIRO_REMOTE_EMULATOR_TEST=1`:

```bash
export AWS_ENDPOINT_URL=https://127.0.0.1:9297
export AWS_SHARED_CREDENTIALS_FILE=$HOME/.aws/emulator/9297/emulator_credentials
export AWS_CONFIG_FILE=$HOME/.aws/emulator/9297/config
export NODE_EXTRA_CA_CERTS=$HOME/.aws/emulator/9297/ca.pem
KIRO_REMOTE_EMULATOR_TEST=1 mise exec -- pnpm --filter @nikovirtala/kiro-remote-api test emulator
```

`packages/api/test/idempotency-emulator.test.ts` runs the same way and covers the
idempotency store: the create-once conditional put, the stored fingerprint and
24h `ttl`, replays, the refusal of a reused key, entries without a fingerprint,
two first calls with one key (one runs), and a REST launch and a REST prompt on the
real `Repository`. It also covers the reservation a call takes before it runs: the
conditional write that takes a free key and refuses an open one (`held`) or one for
another request (`mismatch`), the takeover of one that ran out with the dead call's
ids kept (`if_not_exists`, `ReturnValues: ALL_OLD`), the owner's token on the
transaction that stores the result and releases the reservation, two overlapping
calls that run once, a second caller told the first is still running, three retries
that take over at once (one wins), the same on `withIdempotency`, the late
owner that does not replace the result of the call that took over, and a reservation
written twice by the same call. `packages/api/test/idempotency-reservation.test.ts` also
covers the faults: an item removed after its ttl (a retry ten minutes after a death keeps
the ids), a completing transaction cancelled for a reason other than a failed condition,
and a reservation, a transaction or a release that the SDK sends twice. The emulator
does not evaluate IAM, so neither test proves permissions.

`packages/api/test/idempotency-effect-emulator.test.ts` runs the same way and covers
what link, unlink, wait and stop waiting record on their reservation: the write, its
feed event and the record in one transaction conditional on the owner's token, a
write whose key was taken over that writes nothing, the record handed to the retry
that takes the key over (and kept by a second takeover), the REST routes finishing a
call that died after its write (also when a webhook or another caller changed the row
meanwhile), the command id that set config, cancel and answer permission keep on the
reservation, and the `CMD#` record of a handled command.

`packages/api/test/idempotency-lost-answer-emulator.test.ts` runs the same way and covers a
takeover whose own answer was lost (the reservation write sent twice, as the SDK does): the
`takenFrom` the update records from the item as it was before it, a takeover with and without
a recorded effect, the four REST calls answering as the first call did, a wait whose check the
queue refuses, and the strongly consistent reads of a turn row, of the events and of the inbox.

The offline tests of the same behaviour run on the in-memory DynamoDB
(`packages/core/src/testing/memory-ddb.ts`, which understands `OR`, `AND`, `=`,
`<` and `<=`, `if_not_exists` and `ALL_OLD` for this) and are not proof of how
DynamoDB behaves: `packages/api/test/idempotency-reservation.test.ts` and
`packages/mcp/test/idempotency-reservation.test.ts` hold a call open with a promise
and start a second one with the same key (launch, prompt, delete, link, unlink,
wait, stop waiting; REST and the in-process client), end a call at each of three
points (before anything is written, after the rows and before the command, after the
command and before the result is stored) for a prompt, a launch and a delete, and
check one session, one prompt row and one turn after the retry.
`packages/api/test/idempotency-retry-after-death.test.ts` and
`packages/mcp/test/idempotency-retry-after-death.test.ts` do the same for link, unlink,
wait, stop waiting, set config, cancel, answer permission and (api only) steer, over REST
and over /mcp: the first run ends at (a) before anything is written, (b) after the write and
before the check of a wait, or (c) after everything and before the result is stored; the
reservation runs out; the retry's answer and what it leaves behind (rows, feed events,
commands, GitHub messages) are compared with an undisturbed call. They also cover another
caller changing the link or wait between the death and the retry, and the same calls without
a key. `packages/bridge/test/duplicate-command-effects.test.ts` is what they rely on in the
bridge: a cancel or steer delivered again after the queue's five minutes has no second effect.
`packages/bridge/test/duplicate-command.test.ts` shows that the consumer drops a
launch, a `steer`, a `reject` and a `queue` command that arrives again after the
queue's five minutes of deduplication. `packages/cdk/src/construct.test.ts` fails
when the API function's timeout grows past the reservation.

`packages/core/test/activity-emulator.test.ts` runs the same way
(`KIRO_REMOTE_EMULATOR_TEST=1 mise exec -- pnpm --filter @nikovirtala/kiro-remote-core test activity-emulator`)
and covers the read behind the session view on the emulator's DynamoDB and S3: the measured
session of the design (six rows, `nextCursor` 47, nothing more) in four DynamoDB reads and no S3
read, a page of 200 events whose `more` comes from `LastEvaluatedKey`, a page that stops at 1 MB
before 200 events without losing a text, an event stored after a later one that the cursor
waits for instead of skipping, the same for the events long poll (`readEvents`, with and
without `types`, and a 20 second poll behind a gap making the same 21 queries as a poll with
nothing new), and the start of a prompt kept in S3 read from its row,
or with one ranged `GetObject` for a row written before that start was kept.

`packages/core/test/read-events-long-log.test.ts` runs the same tests on the in-memory DynamoDB
(whose Query stops at 1 MB, like DynamoDB's) and, with `KIRO_REMOTE_EMULATOR_TEST=1`, on the
emulator (`mise exec -- pnpm --filter @nikovirtala/kiro-remote-core test read-events-long-log`). It
covers the events long poll with `types` over a log of more than one page: more than 1 MB, and more
than two pages, of events that do not match and then one that does; a match in the first page and
one in the second; a young and an old gap at the edge of a page and a young gap inside one; a
missing event stored while the poll waits; the bound of 16 Queries (counted over the whole poll, the quiet looks too) and the poll after it; walks with
`nextCursor` with and without `types`; and the number of Queries of a poll with nothing new for 20
seconds on a log under 1 MB (21) and on a long one (its pages once, then one a second). Its first test
checks that the Query really stops at 1 MB, so a Query that did not would fail the run instead of
passing it. The `packages/api` and `packages/mcp` tests of the same name read through REST and
through the tool, on the in-memory fake, which cuts a Query at 1 MB (`queryPage` in
`@nikovirtala/kiro-remote-core/testing`).

`packages/github/test/waits-emulator.test.ts` runs the same way, with a table and
an SQS queue of its own, and covers the waits: the create-once conditional put, one
query per session and per PR through GSI1, the delete that only one of two racing
callers wins, the API's `wait_check` message on a real queue reaching the consumer,
a merge webhook waking every waiter once, and the held drain that folds a waiter's
merge wake and its own conflict wake into one turn:

```bash
KIRO_REMOTE_EMULATOR_TEST=1 mise exec -- pnpm --filter @nikovirtala/kiro-remote-github test waits-emulator
```

`packages/github/test/feed-emulator.test.ts` covers the [change
feed](./github.md#the-change-feed) on a real DynamoDB and SQS: a wait registered
through the service, a PR merged through a fake webhook and the wake delivered, read
back by cursor; a change and its event committing together or not at all; two fires
of one wait at once; ten writers on one account (seq 1 to 10, no gaps); a page
boundary; another account's feed; the 30 day TTL; and `feedViolations()` over every
command of the run:

```bash
KIRO_REMOTE_EMULATOR_TEST=1 mise exec -- pnpm --filter @nikovirtala/kiro-remote-github test feed-emulator
```

`packages/github/test/sweep-emulator.test.ts` covers [the sweep](./github.md#the-sweep)
on a real DynamoDB (a table with GSI1 and GSI2 as `packages/cdk` creates it, one for each test,
because the sweep reads the whole table) and SQS: the
sparse index across two accounts and its membership as links open and close, a deleted
session's waits removed with their events in order and without gaps in `seq`, a wait whose PR
merged with no webhook fired by the sweep and read back on the feed with source `sweep`
(`SWEEP_EVIDENCE_FILE=<path>` writes those events), a deleted session's wait removed by the
sweep, five waits fired by a sweep and five webhooks at once (one wake each), a base that moved
with no webhook, and the backfill of waits that predate the index:

```bash
KIRO_REMOTE_EMULATOR_TEST=1 mise exec -- pnpm --filter @nikovirtala/kiro-remote-github test sweep-emulator
```

`packages/bridge/test/queue-emulator.test.ts` covers [the prompt
queue](./mcp.md#the-prompt-queue-kiro_send_prompt-with-whenbusy) on a real DynamoDB
and a real FIFO queue, with the fake ACP agent as the engine and the API's service
calls (`launchSession`, `sendPrompt`, `deleteSession`) feeding the queue the consumer
reads one message at a time (a queue for each test; the session's `queue` lists the first turn,
started, in front of the prompts that wait): a prompt queued behind a turn that detached runs after
it, two queued prompts and a steer behind a turn and then a merge wake (the steer fails
in the call with `steer_unsupported`; a steer that raced is kept on the queue; queued
prompts in order, once each, nothing failed, the close asked for once, after the queue), a delete that fails each queued prompt
before the delete reaches the bridge (the feed has no gap in `seq`), five drains at
once claiming one prompt once, and the order, TTL and single failure of the records
(`QUEUE_EVIDENCE_FILE=<path>` writes what each saw):

```bash
KIRO_REMOTE_EMULATOR_TEST=1 mise exec -- pnpm --filter @nikovirtala/kiro-remote-bridge test queue-emulator
```

`packages/bridge/test/queue-loss.test.ts` follows the two sessions of 23 November
2026 on the in-memory stores (each failed on the commit that added it).

`packages/core/test/deleted-final.test.ts` and `packages/bridge/test/deleted-emulator.test.ts` cover
[a deleted session staying deleted](./mcp.md#a-session-deleted-outside-kiro-remote) on a real
DynamoDB. The first runs every case twice, on the in-memory fake and on the emulator: the condition
on a session's stored status (from `deleted`, no value of `SessionStatus` can be written, with a
status or without), the delete landing between a worker's read and its write, two writers at once,
a turn that ends once, and the turn row of a deleted session. The second runs the consumer with a
second worker deleting the session just before the late worker's write: a catch-up round, a followed
turn, a launch whose sandbox was starting and a launch that failed:

```bash
KIRO_REMOTE_EMULATOR_TEST=1 mise exec -- pnpm --filter @nikovirtala/kiro-remote-core test deleted-final
KIRO_REMOTE_EMULATOR_TEST=1 mise exec -- pnpm --filter @nikovirtala/kiro-remote-bridge test deleted-emulator
```

`packages/core/test/delete-mark.test.ts` and `packages/bridge/test/mark-turns.test.ts` cover the
mark of an accepted delete (`deleteRequestedAt`, [design](./design/delete-during-a-turn.md), ADR
`tdqj4fjt`) and the session's last turn (`lastTurnId`) the same way, on the in-memory fake and on
the emulator. The first: the mark written once and left alone by a second write, refused on a
deleted session and on one that is not there, a write that gives a marked session an `activeTurnId`
answering `deleting` (also when the mark lands between the read and the write), the writes that
pass (one that clears the field, the Kiro id alone, a status), the mark and a status write landing
together in both orders, `lastTurnId` written with every `activeTurnId` and kept when the turn ends,
and a patch that carries either field. The second runs the consumer: `lastTurnId` after a launch's,
a prompt's and a wake's turn, and a launch, a prompt and a wake that are stopped by the mark without
closing or failing anything. `packages/api/test/mark-hidden.test.ts` and
`packages/mcp/test/mark-hidden.test.ts` hold that neither field shows in any REST or MCP answer.
The two emulator files last ran on **AWS Emulator 1.0.1397 (2026.12.26)**, from `LTS/latest`:

```bash
KIRO_REMOTE_EMULATOR_TEST=1 mise exec -- pnpm --filter @nikovirtala/kiro-remote-core test delete-mark
KIRO_REMOTE_EMULATOR_TEST=1 mise exec -- pnpm --filter @nikovirtala/kiro-remote-bridge test mark-turns
```

`packages/bridge/test/follow-mark.test.ts` and `packages/bridge/test/delete-command-mark.test.ts` cover
what the bridge does with the mark (issue `yame00wh`, design sections 5.1, 5.2 and 5.6), the same
way, on the in-memory fake and on the emulator, with a clock that the test moves (no test waits for
the 2 seconds between two reads or for the detach timer). The first: the worker that follows a turn
stopping for a mark that another client wrote, one read at a time and no read or timer left when the
turn ends by itself, a failed read, an event that cannot be written after the mark, both contenders
ready in both orders, the detach timer and the mark, the 405 reads of a turn of 13.5 minutes, and a
catch-up round that finds the mark at its start or while it loads. The second: the delete command
writing the mark before it asks Kiro, a mark that cannot be written, a delete delivered twice, a delete
that finds the mark and is never put off (the order of the review of task 1.1), one `turn.failed` for a
followed turn, a detached turn and a turn whose row was never written, `session_deleted` instead of
`external` when a turn, a catch-up round or the reconcile finds Kiro without a marked session, and
the worked example "a delete two minutes into a turn". They ran on **AWS Emulator 1.0.1399
(2026.12.26)**, from `LTS/latest`:

```bash
KIRO_REMOTE_EMULATOR_TEST=1 mise exec -- pnpm --filter @nikovirtala/kiro-remote-bridge test follow-mark
KIRO_REMOTE_EMULATOR_TEST=1 mise exec -- pnpm --filter @nikovirtala/kiro-remote-bridge test delete-command-mark
```

`packages/core/test/turn-send.test.ts` and `packages/bridge/test/turn-never-sent.test.ts` cover what a turn's
row says about its prompt (issues `0yf65jvh` and `77fyvpsa`, [ADR 8kq404jn](adr/decisions/8kq404jn-record-on-a-turns-row-whether-its-prompt-was-sent-and-end-an.md)). The core
file proves the two conditional writes, a worker's `sending` and a redelivery's end of an unsent turn, against
the real conditional-write behavior, with both at once twenty times. The bridge file stops the first delivery of a
queued prompt, a wake, a prompt to an idle session and a launch at each place from the write that gives the
session its turn to the first event after the prompt, once with a worker that dies there (every write from there on
fails, and the redelivery goes to a fresh worker) and once with one write that fails (the worker lives); the fake
engine holds a previous turn whose answer must never be found under the new turn. `PRINT_TABLE=1` prints the table of
those cells. The same file covers a turn row that is written once (a command delivered again after its turn ended, the
SDK's second put after a lost answer, a row that ended while the session still runs it), a launch in a warm container
whose reads fail, and the bounded retry of a wake that was not sent ([ADR zkat313y](adr/decisions/zkat313y-retry-a-wake-whose-prompt-kiro-never-got-a-bounded-number-of.md)),
on the manual clock: six tries, then the item is dropped. Run them on the emulator the same way:

```bash
KIRO_REMOTE_EMULATOR_TEST=1 mise exec -- pnpm --filter @nikovirtala/kiro-remote-core test turn-send
KIRO_REMOTE_EMULATOR_TEST=1 mise exec -- pnpm --filter @nikovirtala/kiro-remote-bridge test turn-never-sent
```

`packages/bridge/test/start-nothing.test.ts` covers task 1.3 (issue `qwdgfdf4`, design sections 5.2
and 5.3): after an accepted delete no launch, queued prompt or wake reaches Kiro with its prompt, and
a launch keeps the id of its Kiro session. Each of the three kinds of turn is run with the mark landing
at six moments (before the first read, right after it, during `session/new` or `session/load`, after
the turn is stored, right after the last read before the prompt, and after the prompt was sent), and
each cell says what Kiro was asked, what stopped the work, the rows it left, and what the log holds for
the turn once the delete command has run. The file also holds the two worked examples of the design's
section 7, the launch whose write of the Kiro id fails or answers `deleted`, a read of the mark that
fails at each of the three places, and the drains: the settle of a turn that ended in the same second,
a queue command, a wake that cannot start, and a wake drain that read the session before the mark.
`no-mark-unchanged.test.ts` holds the calls to Kiro and the writes of a session without the mark, as
`main` made them, and expects two more reads. `mark-world.test.ts` tests the check that the tests of a
marked session end with. The fake agent holds its answer to `session/new` or `session/load` until a
file exists (`holdNewUntilFile`, `holdLoadUntilFile`), so a test can act while the call is under way.
They ran on **AWS Emulator 1.0.1401 (2026.12.26)**, from `LTS/latest`:

```bash
KIRO_REMOTE_EMULATOR_TEST=1 mise exec -- pnpm --filter @nikovirtala/kiro-remote-bridge test start-nothing
KIRO_REMOTE_EMULATOR_TEST=1 mise exec -- pnpm --filter @nikovirtala/kiro-remote-bridge test no-mark-unchanged
KIRO_REMOTE_EMULATOR_TEST=1 mise exec -- pnpm --filter @nikovirtala/kiro-remote-bridge test mark-world
```

`packages/core/test/delete-accepted.test.ts` and `packages/bridge/test/delete-whole-way.test.ts` cover
task 1.4 (issue `9gb0zaa7`, design sections 5.1, 5.3, 5.6 and 7). The first runs the service's
`deleteSession` on both backends: the order of its three steps, what each answer of the mark does to
the call, the refusal of every other call that changes a session, the table in `service/deleting.ts`
(a test fails for an exported call of `packages/core/src/service/` that is in none of its lists), the
limit, and what the readers say. The second runs the API's `deleteSession` on a client of its own
at each moment of a launch, a queued prompt and a wake (the six of task 1.3, and two more: before the
turn is stored, and after it is stored and before the prompt is marked started) and in a followed
turn, then the delete command it sent through the real consumer, with a drain that finds the mark as
the other way to mark, and a prompt that read the session just before the mark. It also holds the
fourteen cases of a prompt that is failed between its turn's row and the call that marks it started
(a launch and a queued prompt; no fault, each call there that throws, a worker that dies there, and a
prompt whose event was never written): one end in each. Every case ends with `endsAgree`. `packages/api/test/delete-accepted.test.ts`
and `packages/mcp/test/delete-accepted.test.ts` hold the REST and tool answers and a retry with the same
key after the function died at each step.

```bash
KIRO_REMOTE_EMULATOR_TEST=1 mise exec -- pnpm --filter @nikovirtala/kiro-remote-core test delete-accepted
KIRO_REMOTE_EMULATOR_TEST=1 mise exec -- pnpm --filter @nikovirtala/kiro-remote-bridge test delete-whole-way
```

`packages/bridge/test/delete-until-confirmed.test.ts`, `packages/core/test/delete-unconfirmed.test.ts` and
`packages/bridge/test/delete-visibility-emulator.test.ts` cover tasks 2.2 and 2.3 (issues `4v8fxyc0` and
`bjqrpym6`, [ADR 25z69sk5](adr/decisions/25z69sk5-close-a-sessions-record-only-when-kiro-has-confirmed-the.md),
design sections 5.1, 5.5, 5.6 and 7). The first runs the consumer on both backends with the fake engine, a
clock that the test moves (an attempt takes the 3 seconds that the key's reader moves it by) and a model of
the queue that delivers the command again after the visibility timeout the consumer set: the worked example
of the hour in which Kiro is down, with the nine failed attempts at the times the rule gives (within half a
minute of the design's "about" list) and the one at 13:10 that succeeds; each way to close (confirmed by
`session/delete`, confirmed by a `session/load` that says "not found", a `session/load` that fails too or
finds the session, a login with no usable key, a key that can't be read this time, an attempt that fails 23
hours, exactly 24 hours, a moment after 24 hours and 25 hours after the mark); the turn and the queued
prompts ending once at the first attempt; a command whose mark is not known; a wait that can't be set; a
worker that dies between Kiro's answer and the record; an automatic close; and the reconcile (a marked
session of any status older than 25 hours, also beyond the 200 idle ones, in one scan, with the command it
sends getting one attempt). `delete-visibility-emulator.test.ts` needs the emulator's SQS: a FIFO queue
whose message waits for the time the consumer set and not the queue's, and the consumer's delete on that
queue, about 35 seconds. `packages/bridge/test/esm-visibility/run.sh` checks the same on a Lambda event
source mapping ([deploy.md](./deploy.md#a-delete-that-kiro-does-not-confirm)). They ran on **AWS Emulator
1.0.1407 (2026.12.27)**, from `LTS/latest`:

```bash
KIRO_REMOTE_EMULATOR_TEST=1 mise exec -- pnpm --filter @nikovirtala/kiro-remote-bridge test delete-until-confirmed
KIRO_REMOTE_EMULATOR_TEST=1 mise exec -- pnpm --filter @nikovirtala/kiro-remote-bridge test delete-visibility-emulator
packages/bridge/test/esm-visibility/run.sh   # with the emulator's connection variables set
```

The tests create and delete their own table and refuse to run unless
`AWS_ENDPOINT_URL` is a loopback address, so they cannot reach real AWS.

## The MCP servers against the Inspector (offline)

`packages/mcp/test/inspector.test.ts` runs the MCP Inspector CLI
(`@modelcontextprotocol/inspector@2.21.0`, the dev dependency of mcp that
`pnpm install` brings) against the real servers on this machine: the stdio server
(`test/fixtures/stdio-server.ts`) and the `/mcp` handler served on a local port
(`test/local-http.ts`, the API's seam over `node:http`), each in `--protocol-era
legacy` and `modern`. Per case it runs `skills/list --verify` (SEP-2640
conformance, sizes, digests), `initialize` (the instructions) and `tools/list`
(the 19 tools). There is no sign-in: the servers hold every scope. The live
harness below proves the sign-in.

To serve `/mcp` locally and point any client at it:

```bash
mise exec -- node packages/mcp/test/local-http.ts   # prints http://127.0.0.1:<port>/mcp
pnpm --filter @nikovirtala/kiro-remote-mcp exec mcp-inspector --cli <that url> --transport http \
  --protocol-era modern --method skills/list --verify
```

## The Tasks extension against its own requester (offline)

`packages/mcp/test/tasks-interop.test.ts` drives the `/mcp` handler and the stdio
server with `@modelcontextprotocol/ext-tasks/client`, the extension's published
requester (not code of this repository), against turn records that move from
queued to running to completed, and from queued to failed. The requester
declares the extension, reads the task handle, polls `tasks/get` and decodes the
result; the test only carries its requests (`test/tasks-port.ts`).
`packages/mcp/test/tasks.test.ts` covers each status mapping, the refusals
(another user's task, a malformed id, no declared extension, the 2025 era) and
cancel. The live harness repeats the flow against the deployed stack
(`mcp-tasks`, `mcp-no-tasks` below).

## Synthesizing the CDK stack

The CDK unit tests synthesize the stack with test props and run the cdk-nag
checks, with no Docker and no AWS credentials:

```bash
mise exec -- pnpm --filter @nikovirtala/kiro-remote-cdk test
```

To synthesize exactly what a deploy would produce, run:

```bash
mise exec -- pnpm synth   # ./scripts/deploy.sh --synth
```

It reads `deploy.env`, checks the AWS account and region, bundles the real API
Lambda, stages the bridge image build context, and runs the cdk-nag checks
against the real asset constructs. It needs AWS credentials but not Docker (the
image is built at deploy), and deploys nothing. See
[Bootstrap and deploy](deploy.md#5-bootstrap-and-deploy).

Without `deploy.env` or AWS credentials, synthesize the stack directly from
`packages/cdk` (output goes to `/tmp`, nothing is deployed):

```bash
cd packages/cdk
mise exec -- pnpm exec cdk synth --quiet -o /tmp/kiro-remote-synth \
  -c publicBaseUrl=https://kiro-remote.nikovirtala.dev \
  -c cognitoDomainPrefix=kiro-remote -c 'allowedRepos=*/*'
```

`/tmp/kiro-remote-synth/KiroRemoteStack.template.json` then holds the
durable catch-up function (`DurableConfig`), its retained `AWS::Lambda::Version`
and the `live` `AWS::Lambda::Alias`, one `AWS::Lambda::EventSourceMapping`
(the command queue on the consumer, none on the durable function), no `RecursiveLoop: Allow` on any function, and no
`AWS::ECS::*` or `AWS::EC2::*` resources.

## Building the bridge image and the engine smoke

The kiro-cli version of the image is the one line of
[`packages/bridge/kiro-cli.version`](../packages/bridge/kiro-cli.version).
CI (job `engine check`) and a person run the same script, from the repo root
(Docker, Node 26 and `pnpm install`; on a machine that is not arm64 Docker needs
QEMU for `linux/arm64`):

```bash
./scripts/engine-smoke.sh                 # build the image, then the smoke
./scripts/engine-smoke.sh --skip-build    # smoke an image that is already built
```

It reads the version through `scripts/kiro-cli-version.sh` (the same file the
CDK app reads), builds `packages/bridge/Dockerfile.lambda` for `linux/arm64`
with that version as the `KIRO_CLI_VERSION` build arg (the build refuses any
other value), and tags it `kiro-remote-bridge-lambda:<version>`. The build
fails if unpacking the engine did not produce `/opt/kiro/node` and
`acp-server.js`, or a release of another version.

Then it runs [`packages/bridge/scripts/engine-smoke.ts`](../packages/bridge/scripts/engine-smoke.ts)
twice, as the image's own user and as `--user 10001:10001` (a non-root user, like
Lambda's sandbox user). It holds no secret and needs no AWS credentials: the
engine gets the key `dummy`, which Kiro rejects. The smoke runs the bridge's own
client (`KasEngine`, with the launch command and environment of `kasSpawnSpec`,
so what it starts is what the Lambda handlers start) inside the image, and
judges, one after the other:

1. The image says what it is: its `KIRO_CLI_VERSION` is the version of the file,
   and `/opt/kiro/kas` holds one release named `<version>-<hash>` and `current`.
2. `initialize` answers a result with protocol version 1 that offers
   `session/load` and `session/delete`.
3. `session/prompt` for a session the engine does not hold answers
   SessionNotFoundError (`-32000`, `Session '<id>' not found`), which
   `isKiroSessionNotFound` recognises. The engine answers without the network.
4. `session/new` for a cloud sandbox fails with `Identity provider is required`:
   Kiro rejected the dummy key, so the engine got as far as Kiro with the
   arguments the bridge sends. A cloud session that is refused for another reason
   (for example an engine that starts untrusted, `--workspace-trust=untrusted`) fails here.

It ends as soon as it has these answers, a second or two after the engine has
started, and fails, naming the answer, when one is wrong, missing (the engine did
not start, exited, or did not answer within 90 s) or different. A passing run
prints:

```text
image kiro-remote-bridge-lambda:<version>: KIRO_CLI_VERSION=<version>, engine release <version>-<hash>
PASS as the image's own user: initialize: protocolVersion 1, session/load and session/delete offered
PASS as the image's own user: session/prompt for an unknown session: SessionNotFoundError: Session 'sess_engine_smoke_unknown' not found
PASS as the image's own user: session/new: rejected by Kiro: Identity provider is required (Request ID: ...)
engine smoke passed as the image's own user, kiro-cli <version>, in 1400 ms
```

`packages/bridge/test/engine-smoke.test.ts` runs the judging against a fake engine
that answers well, and against engines that answer each question differently or
not at all, so the failing cases are proved too (no Docker needed).

### Moving the version

A workflow moves it every day ([`kiro-cli-version.yml`](../.github/workflows/kiro-cli-version.yml),
[how it works, and how its token is replaced](pipeline.md#the-kiro-cli-version)): when Kiro serves a
newer stable version, it opens a pull request that changes the one line, and turns on auto-merge for a
minor or patch version. A new major version waits for a person. It never proposes again a version that `main` has held and moved away from, and it leaves a draft pull request alone: mark it as a draft to hold it. `ci` is the test: that file is an input
of the image, so job `engine check` runs on the pull request and has to pass before `ci` is green and
GitHub merges it. A red `ci` leaves the pull request open.

By hand, for a version before the workflow has found it, or a major one: change the one line and open
a pull request, `echo 1.2.3 > packages/bridge/kiro-cli.version` (the workflow then moves that branch
or opens its own the next day, if Kiro has something newer). For a major version, and when you want to
know what a minor one changes, read what changed in the new engine, as the pull request that pinned
the version in the repository did: unpack the engine of the old and
the new version (`kiro-cli acp --agent-engine=v3` unpacks it under
`~/.local/share/kiro-cli/`) and compare what `packages/bridge/src/kas-engine.ts`
sends and reads: the launch flags and environment, `initialize`, `session/new`,
`session/load`, `session/prompt` and `session/delete`, the `session/update` kinds
the bridge maps, `SessionNotFoundError`, and what `isKiroSessionNotFound` matches.

`ci` does not start a real session: a version that starts, answers the smoke and then breaks real
turns merges on a green `ci`. Revert the one line to go back.

`packages/core/test/kiro-cli-version.test.ts` runs the workflow's real scripts against a local bare
repository as `origin`, a fake `gh` on `PATH` that records its calls, and a local server as Kiro's
download host (job `tests` and `pnpm check`); it also holds the rules of the workflow files: the
secret is in the one job that has the environment, `ci.yml` has no secret, every action is pinned by
SHA, and no run block holds a `${{ }}` expression.

## Live-test checklist (Lambda direct engine)

The unit tests drive a fake engine. These checks need a deployed stack
and a login with a real Kiro API key:

- **Launch, follow-up and delete.** `pnpm e2e` (see
  [the live end-to-end harness](#the-live-end-to-end-harness)) covers these
  over MCP and over REST. While it runs, the consumer logs should show
  `session_launched` and no `cloud_turn_failed`.
- **Forced detach.** Ordinary turns finish long before the 90 s margin, so the
  detach path only runs when forced. Set `DETACH_MARGIN_MS` on the consumer
  function (in the Lambda console, so the other env vars stay as they are) to
  `890000`, which detaches about 10 s into a turn on the 15-minute function.
  Send a prompt that runs longer than that, once as a launch and once as a
  follow-up. Expect `turn_detached` and `catch_up_started` on the consumer, which starts
  one durable execution of the catch-up function (alias `live`) named
  `cu-<40 hex chars>`, derived from the session and turn ids. Then, on the
  catch-up function, one or more `catch_up_pending` and finally
  `catch_up_completed`, with the session back to `idle` and the turn's text in
  the event log once, without duplicates. Inspect the execution:

  ```bash
  aws lambda list-durable-executions-by-function \
    --function-name <catch-up function name> --region eu-north-1
  aws lambda get-durable-execution-history \
    --durable-execution-arn <DurableExecutionArn from the list> --region eu-north-1
  ```

  The list covers executions on every version, each with the version it is
  pinned to. The history shows one `catch-up-N` step per round with a `wait-N`
  between rounds, and ends `SUCCEEDED`.

  For a short run, also lower `CATCH_UP_DELAY_SECONDS` (default 60), for
  example to `10`. The consumer invokes the catch-up function through the
  `live` alias, which points at a published version, so changing the variable
  on `$LATEST` has no effect. Change it on `$LATEST`, publish a version
  (`aws lambda publish-version`), point `live` at it (`aws lambda
  update-alias`), and afterwards point `live` back at the version the stack
  deployed, restore the variable and delete the extra version.

  Logs and metrics come from Powertools (see [observability](./deploy.md#observability)); X-Ray traces are on for every function.

  Also check that the `RecursiveInvocationsDropped` metric of the consumer and
  the catch-up function stays 0: no function opts out of recursive loop
  detection. A live run on 2026-11-13 (19 rounds at 10 s) confirmed that
  durable resumptions do not count towards it. The run exercises stopping the
  engine while the cloud turn keeps running, and a remote `session/load`
  replaying a running turn. A `catch_up_segment_mismatch` or a catch-up that
  stays pending after the turn finished in Kiro is a failure to report.
  Remove `DETACH_MARGIN_MS` afterwards.

## The live end-to-end harness

```bash
export KIRO_REMOTE_URL=https://kiro-remote.nikovirtala.dev
export KIRO_API_E2E_REPO=owner/repo
mise exec -- pnpm e2e   # pnpm --filter @nikovirtala/kiro-remote-e2e e2e → node src/run.ts
```

The harness ([`e2e/src/run.ts`](../e2e/src/run.ts)) tests a deployed stack the
way a client uses it: MCP first, then REST. Each step makes real requests and
passes only when its assertions hold. A step that fails or does not run makes
the exit code non-zero.

### Prerequisites

- A deployed stack.
- Node 26 with `npx` and network access. The first run downloads
  `@modelcontextprotocol/inspector@2.21.0`.
- A desktop browser for the sign-ins.
- Port 6276 free on `127.0.0.1`. It is the Inspector CLI's fixed OAuth
  callback.

### Environment variables

- `KIRO_REMOTE_URL` (required): the stack's public base URL. Without it every
  step is skipped.
- `KIRO_API_E2E_REPO` (required for the launch steps): the repo the sessions
  run on, as `owner/repo`. It must be in the stack's `allowedRepos`. The
  harness holds it in memory only, reports just whether it is set, and
  replaces it with `[REDACTED]` in every line it prints.

No Kiro API key is used. The login you sign in with has one, or is asked for it on the
connect page.

### Sign-in

A run asks for up to four browser sign-ins: one for each of the three
Inspector steps (`mcp-inspector`, `mcp-skills`, `mcp-modern-tools`) and one for
the login step. Each ends on the connect page: choose **Connect**.

1. **Each Inspector step** always opens one. The harness runs the Inspector with
   its in-memory secret store and a temporary storage directory that it
   deletes afterwards, so the Inspector's tokens are gone when it exits. By
   default the Inspector would keep them in the OS keychain or
   `~/.mcp-inspector/secrets.json`, and the harness keeps tokens only in the
   `kiro-remote` 0600 token file. Each Inspector run also registers one new
   `mcp_` client through dynamic client registration, as Claude does.
2. **The login step** reuses the `kiro-remote login` token in
   `~/.config/kiro-remote/tokens.json` and refreshes it silently. When the
   file has no token for this host, or the refresh fails, it runs the same
   browser login as `kiro-remote login` and stores the result in that file. To
   skip this sign-in, run `kiro-remote login` beforehand (see
   [`docs/mcp.md`](mcp.md)). The token must carry the `sessions:read`,
   `sessions:write` and `sessions:delete` scopes.

The bearer token is never printed, put on a command line, or written anywhere
other than that token file.

### Steps

- `discovery`: An unauthenticated `POST /mcp` answers 401 with
  `WWW-Authenticate: … resource_metadata="…"`. The protected-resource metadata
  names `<KIRO_REMOTE_URL>/mcp` as the resource and `<KIRO_REMOTE_URL>` as the
  authorization server. The authorization-server metadata has that issuer,
  supports S256, and lists the authorization, token and registration endpoints.
- `mcp-inspector`: The Inspector CLI
  (`--cli <url>/mcp --transport http --method tools/list`) completes
  discovery, registration and the browser sign-in, and lists exactly the 19
  registered tools.
- `mcp-skills`: The Inspector CLI (`--method skills/list --verify`) signs in
  again and runs the SEP-2640 checks over every skill the server offers: the
  frontmatter, and the size and digest of each file. The step needs
  `kiro-remote-sessions` among them, every skill `verified`, and the Inspector
  to exit 0 (it exits 7 when a check fails and 8 when one could not be made).
- `mcp-modern-tools`: The Inspector CLI
  (`--protocol-era modern --method tools/list`) signs in again and lists exactly
  the 19 tools through the 2026-07-28 protocol era. The other Inspector and SDK
  steps speak the 2025 era, so both eras are exercised on the live stack.
- `login`: A token with the three scopes, from the token file or a browser
  login. `captured.source` says which.
- `mcp-tools`: The MCP SDK client connects over Streamable HTTP with that token.
  `tools/list` returns the 19 tools, and `kiro_capabilities` and
  `kiro_list_models` return their result shapes.
- `mcp-view`: The session view, with the same token. A 2026-07-28 request that
  declares MCP Apps (`io.modelcontextprotocol/ui` with `text/html;profile=mcp-app`)
  lists the 19 tools and then `kiro_show_sessions` and `kiro_view_activity`; the
  same request without the declaration lists exactly the 19, and so does the
  SDK client of the 2025 era that declares it in `initialize`. `resources/list`
  does not name `ui://kiro-remote/sessions.html`, `resources/read` of it gives one
  HTML document of type `text/html;profile=mcp-app`, and `kiro_view_activity` of a
  session that does not exist answers "not found". It needs no repo.
- `mcp-launch`: `kiro_launch_session` on the repo returns a session id and the
  first turn's id.
  `kiro_get_session` returns it and `kiro_list_sessions` lists it.
- `mcp-launch-turn`: `kiro_wait_for_events` until the launch turn settles `idle`
  with no `turn.failed`. `kiro_get_transcript` contains the launch marker.
- `mcp-followup`: `kiro_send_prompt` with `whenBusy: "reject"`, then waits until
  that turn settles. Its transcript turn contains the follow-up marker.
- `mcp-tasks`: A 2026-07-28 request that declares the
  [Tasks extension](./mcp.md#tasks-the-turns-answer-as-the-tool-result), made
  with the extension's own requester (`@modelcontextprotocol/ext-tasks/client`),
  calls `kiro_send_prompt` with `whenBusy: "queue"`. The answer must be a task.
  The step polls it until it is `completed` and needs a result whose
  `structuredContent` is `{ sessionId, turnId, status, text }`, whose text contains the
  prompt's marker and whose text block and `structuredContent.text` are both exactly
  the text `kiro_get_transcript` gives for that turn. A task that ends `failed` or `cancelled`, or an ordinary result, fails the step.
- `mcp-tasks-steer`: The same Tasks request, with no `whenBusy` (the default
  `steer`), must answer with a task too. Straight after it, a second `steer` from
  the ordinary client must be refused with `steer_unsupported`, since the first
  prompt is on the session's queue from the moment it was accepted, even before
  its turn starts. The task must then complete with the same result checks as
  `mcp-tasks`.
- `mcp-tasks-launch`: The Tasks request calls `kiro_launch_session` on the repo.
  The answer must be a task for the first turn, polled until `completed`, with
  the same result checks as `mcp-tasks` (the launch prompt's marker, the text
  `kiro_get_transcript` gives for the first turn). The step then deletes its
  session through the same Tasks request: `kiro_delete_session` must answer with
  a task that completes with `{ sessionId, status: "deleted" }`, and then
  `kiro_get_session` must report the session not found.
- `mcp-no-tasks`: The same call from the 2025-era SDK client, which does not
  declare the extension, must answer as it always did (`{ turn }`, no task). The
  step then waits for the turn with `kiro_wait_for_events` and finds its marker
  in `kiro_get_transcript`.
- `mcp-delete`: `kiro_delete_session` returns `deleting`, and `kiro_get_session`
  reports not found within 5 minutes.
- `rest-read`: `GET /v1/capabilities` and `GET /v1/models` return their result
  shapes.
- `rest-launch`: `POST /v1/sessions` returns a session id and
  `GET /v1/sessions/{id}` returns it.
- `rest-launch-turn`: `GET /v1/sessions/{id}/events` until the launch turn
  settles. Its message text contains the launch marker.
- `rest-followup`: `POST /v1/sessions/{id}/turns` with `whenBusy: "reject"`,
  then events until that turn settles with its marker.
- `rest-delete`: `DELETE /v1/sessions/{id}`, then `GET` answers 404 within 5
  minutes.
- `rest-delete-turn`: Delete a session in the middle of a running turn
  ([design](./design/delete-during-a-turn.md), DL-9). It launches a session whose
  prompt asks for one long command, `sleep 900` (15 minutes), and reads the events
  until the turn has a `tool.call` and the session is `running`. A slow sandbox only
  delays that wait, which has the 20 minutes of a turn. Then `DELETE
  /v1/sessions/{id}` and, counted from its answer: `GET /v1/sessions/{id}` says
  `deleting: true` at once; a `POST .../turns` is refused with 409 and the reason
  `session_deleting`; the session answers 404 within 60 seconds (read every 5, so
  within 65); the turn's events, read on the way because the log is gone with the
  session, hold no `turn.completed`; and `GET .../turns/{turnId}` says `failed`
  with `stopReason` `session_deleted` and not `endedBeforeDelete`. The command is
  longer than the 13.5 minutes a delete waited for a turn before, so a delete that
  waits for the turn fails the minute, and one that lets the turn end fails the
  turn checks. The step deletes its session itself when a check fails.
- `cleanup`: Only present when sessions were left behind (see below).

A step is skipped when a required environment variable is missing, when a step
it depends on did not pass, or after Ctrl-C. The delete steps depend only on
their launch step, so a session whose turn failed is still deleted in the
flow.

Every prompt asks Kiro not to change files, open a pull request, or run
commands, and to reply with one marker line such as
`KIRO_E2E_<run id>_MCP_LAUNCH`. Sessions are titled
`kiro-remote e2e <run id> (mcp|rest)`. A turn has 20 minutes to settle, which
covers a catch-up continuation past the 15-minute consumer. Expect several
minutes per launch.

### The GitHub wake scenario (opt-in)

With `KIRO_API_E2E_GITHUB=1` the harness appends 20 steps in four sessions
(39 in total, plus `cleanup` when sessions were left behind): the single-PR
flow (`gh-launch` to `gh-cleanup`, with `gh-wait-task`: the session waits through
the Tasks requester for its own PR, already merged, and the task must complete
with outcome `merged` and the wake turn's text; with
`KIRO_API_E2E_GITHUB_AUTOCLOSE=1` the session is gone by then, and the step
records that it checked nothing), a chain of two dependent PRs
(`gh-chain-*`), failing checks plus a PR closed unmerged (`gh-checks-*`,
`gh-close-wake`), and two PRs that conflict (`gh-conflict-*`). They need the GitHub App installed on
the repo and the GitHub CLI logged in as a trusted login. See
[GitHub wake](./github.md#live-end-to-end-scenario-opt-in). Without the flag
they are not in the step list at all, so a normal run has 19 steps and none
skipped.

### Output and exit codes

Progress lines (`▶`, `✔`, `✘`, `–`), the Inspector's output and the login
messages go to stderr. The JSON report goes to stdout: `config` (the URL and
whether the repo is set) and `steps[]`, each with `id`, `name`, `status`
(`passed`, `failed` or `skipped`), `reason`, `durationMs` and `captured`
(ids, statuses, counts and durations only). A summary line follows on stderr:
`e2e: N passed, M failed, K skipped`.

`node e2e/src/run.ts` exits:

- **0**: every step passed;
- **1**: a step failed, or the harness crashed;
- **2**: nothing failed, but some steps were skipped. For example, without
  `KIRO_REMOTE_URL` all 19 steps are skipped with `KIRO_REMOTE_URL is unset`.

`pnpm e2e` reports any non-zero code from the script as 1.

### Cleanup and Ctrl-C

The harness tracks every session it creates. After the steps, it deletes over
REST each session that a delete step did not confirm gone, and waits for a 404.
This also runs after a failed step. When it had something to delete, the
report gets a `cleanup` step: passed when every leftover is gone, failed with
the session ids otherwise. Delete those by hand.

The first Ctrl-C stops the current wait, skips the remaining steps as
`run interrupted.`, and still runs the cleanup. A second Ctrl-C exits at once
with code 130 and may leave sessions behind.

### Not covered

These operations do not apply to cloud sessions, so the harness does not test
them:

- **cancel**: a running cloud turn rejects it as an unsupported operation, and
  it is a no-op on an idle session;
- **set_config** (model, effort, mode): a logged no-op on cloud sessions;
- **permissions** (list and answer): cloud turns never ask;
- **adopt**: rejected by the bridge;
- **steer during a turn**: rejected as unsupported. (`whenBusy: "queue"` is
  supported: the prompt runs after the turn, see
  [the prompt queue](./mcp.md#the-prompt-queue-kiro_send_prompt-with-whenbusy).
  The harness does not test it live.)

The claude.ai connector and forced detach / catch-up stay manual checks (see
the [live-test checklist](#live-test-checklist-lambda-direct-engine)).

## The sessions page in a browser

`packages/mcp/test/browser/session-page.test.ts` runs the page (`packages/mcp/src/view`) in the
MCP Inspector (the card host, below), against a fixture server that exists only in the
tests (`fixture-server.ts`, `fixture-world.ts`). It covers a running turn that gets steps and
ends, a turn that GitHub started between two reads, a failed turn, a deleted session, one that
is not found, a failed read, text with HTML, a script and a very long word, the keyboard, and the
calls that reach the server while the card is scrolled away. A card opened without a session shows
the list: a full one, an empty one, one that is mostly deleted sessions, "Load more" and a refresh
after it, a title with HTML or 400 letters at 320 pixels, a failed read, opening a session and
going back with the keyboard alone, the 30-second pace, and no call while the card is scrolled
away. The fixture's list answers as the table's index does: newest write first, with a cursor that
is a place in that order. It reads in real time and takes about four minutes.

It needs the Inspector (a dev dependency of mcp, so `pnpm install`) and a Chromium for Playwright.
Without them the test is skipped and says why, so `pnpm check` does not need a browser; CI runs it
and fails when it cannot. To run it:

```bash
mise exec -- pnpm --filter @nikovirtala/kiro-remote-mcp exec playwright install chromium   # once
mise exec -- pnpm --filter @nikovirtala/kiro-remote-mcp test session-page
```

`KIRO_REMOTE_SCREENSHOTS=<folder>` also writes the screenshots (five states of a session and three
of the list: full, empty and with more to load; wide and phone, light and dark) into the folder.

The look of the card has four more browser files. `layout-shift.test.ts` follows a running session
for 30 seconds of the page's fake clock, with a step or a line of text every 3 seconds, and fails when
the card's cumulative layout shift is 0.05 or more (at 390 and 680 pixels, light and dark).
`theme.test.ts` checks that the card shows Wisteria Day or Night as the host's theme says
(`data-theme` from `applyDocumentTheme`), whatever the system prefers, and that host variables give it
fonts and no colors. `contact-sheet.test.ts` runs only with `KIRO_REMOTE_SCREENSHOTS=<folder>`: it
writes seven states (the list, a running session, an ended turn, a failed session, the empty list, and the pull request and delete disclosures open), light and dark, at 390 and 680
pixels, into `<folder>/contact-sheet/`, with an `index.html` and one labelled `contact-sheet.png`. Its
clock is fixed and its motion reduced, so two runs write the same files
(`docs/design/session-view-design-spec.md`, section 9). `multi-surface.test.ts` opens the card on
the surfaces of spec section 7.3: inline at 390 and 680 pixels (the log at 24rem, no toggle where the
host lists inline only), the Antigravity side pane (460 by 800, a fixed `containerDimensions`: the log
fills the height with the footer at the bottom, CLS under 0.05 while a running session is followed),
the sidebar view (1024 by 768, one centered column, no Discuss in chat and no note without the
capabilities) and full screen (the toggle asks the host once for a double click, the card goes full
height and back, a refusal or an error leaves it inline and silent, the 200 ms expand runs once and
not with reduced motion, and never when the host opens the card full screen by itself); and in the
plain host, where the Inspector's own answer to `ui/request-display-mode` takes the card there and
back. The card host's script says what a test's host says of the surface (`displayMode`,
`availableDisplayModes`, `containerDimensions`, and how it answers `ui/request-display-mode`), over
what the Inspector says; where a test says nothing it is an inline frame that follows the card, as
the card was tested before, since the Inspector's Maximize says "fullscreen" and its column a fixed
height. With `KIRO_REMOTE_SCREENSHOTS=<folder>` it writes the side pane and full screen (session and
list) and the inline toggle at 390 and 680, light and dark, into `<folder>/multi-surface/`.

```bash
KIRO_REMOTE_SCREENSHOTS=/tmp/shots mise exec -- pnpm --filter @nikovirtala/kiro-remote-mcp test contact-sheet
```

## The session view turned on

The view (the two tools of [`docs/mcp.md`](mcp.md#the-session-view-two-more-tools-for-clients-with-mcp-apps) and the page) is tested as it is served, with no option set by the test:

| Test                                                                            | What it shows                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/mcp/src/view/wire-contract.test.ts`                                   | The page's copy of the contract and the server's `ViewActivity` are the same type, optional fields included (a renamed field fails it). It is checked by `tsc` (`pnpm build`)                                                                                                         |
| `packages/mcp/test/view-activity.test.ts`                                       | Both tools over `/mcp` and over stdio (through the REST router) on the real service in memory: the page's decoder reads the answers, an answer that fills 120,000 characters, "not found", scopes, Tasks                                                                              |
| `packages/mcp/test/mcp-apps.test.ts`                                            | The four rows of the table in design section 5.2 on `createHttpTransportHandler` and `createStdioFactory`; a declared page type that is not the page's gives 19; the bytes a client without MCP Apps is answered, against `off-reference.json`                                        |
| `packages/cdk/src/api-bundle.test.ts`                                           | The bundle built with the deploy's options holds the finished page and no esbuild; its API handler, with a signed-in caller over a fake store, lists 21 or 19 tools, serves the page and lists nothing of it                                                                          |
| `packages/mcp/test/page-lazy.test.ts`                                           | The page is built when `resources/read` asks and not before, on stdio and on `/mcp` (a server that builds it at every start fails it)                                                                                                                                                 |
| `packages/mcp/test/browser/session-view.test.ts`                                | The plain host against the real server's `/mcp` in 2026-07-28: the list of sessions, opening one and going back, a turn that runs and ends, a session that is not found; and one client of the 2025 protocol, which gets the card from the stdio factory behind a stateful HTTP front |
| `e2e/src/view-client.test.ts`, and the step `mcp-view` in `e2e/src/run.test.ts` | The live harness's step: 21 tools for a 2026-07-28 client with MCP Apps, 19 for one without and for a 2025-era one, the page read and not listed. The step itself only runs against a deployment                                                                                      |

`follow-up.test.ts` is the follow-up box in the plain host against the fixture server: each worked example of design section 7 about a follow-up, one call for a double click, Return pressed twice and a click while the call is out, text that arrives byte for byte, the keys on a desktop and on a phone, typing slowly through reads with a half-composed character, Dismiss from the keyboard sending the focus to the next entry with a name for a screen reader, and, with `KIRO_REMOTE_SCREENSHOTS`, the screenshots of eleven states at 390 and 900 pixels in both colour schemes. `session-view.test.ts` sends a follow-up to the real server too.

`pull-requests.test.ts` is the pull requests of a session in the plain host against the fixture server: the closed line with a mouse, a finger and the keyboard, the field that reads an address and `owner/repo#n` as one pull request and says in one line what it cannot read before a click, each of link, unlink, wait and stop accepted by its answer, accepted by a read, refused, and not confirmed with Try again and Discard, one click on pull requests at a time (and the follow-up box not waiting for it), a record that contradicts an accepted click believed on the second read (served stale by the fixture's `lagNext`), a finished click saying nothing again, Refresh taking rows that left the record away, no button of the part moving at 900 pixels, at 390 with long names and at 390 with text at 200%, the focus after Unlink and Dismiss from the keyboard and Enter held down, neither the page nor the card's own document scrolled by the card after a press, with the pressed button where it was, also when what came of it is below the frame's edge (SV-61), the server's refusals in words, a wait for a pull request that has merged, `closesOnMerge`, the line that says nothing wakes the session (and nothing while `kiro_capabilities` is still being read), no Try again on a session being deleted, and the log, the box and every button above keeping their place through all of it. With `KIRO_REMOTE_SCREENSHOTS` it takes eleven states at 390 and 900 pixels in both colour schemes, and text at 200% at 390. `session-view.test.ts` links, unlinks, waits and stops on the real server, and has a login that may only read refused: a link, and a follow-up, which says "Not sent. This login may not send prompts.", keeps its text and makes no second call.

`every-button.test.ts` presses the buttons of the card the way people do. It opens the card in each state that has buttons (the list of sessions, a session that runs, is idle, failed or deleted, the follow-up's part with each answer, the pull request part with each answer, the delete open and closed, a log that was scrolled up, a session opened from the list), finds the buttons by looking at the page, and presses each with a double click, a double tap, Enter and Space held down, and two presses 180 ms apart while the reads are slow, at 900 pixels with a mouse and at 390 with a finger. The buttons in the log, and Try again and the others at the end of the pull requests and of the delete, are also pressed while steps or a row of the record arrive above them, and the test checks that they moved (those in the log at 900 pixels only: at 390 the log is full and holds what is in view still). A write tool is called at most once for one press, and nothing else is written. `TABLE` in the file says, for each button, what it writes and what a second press may do. The file fails for a button that is not in the table, for a row of the table, a button of `template.html` or an offer that the words of a click can make (`prClickWords`, `deleteClickWords`, `followUpWords`) that no state shows, and for a place in `src/view/` that makes a button (`el(doc, "button"` or `createElement("button")`) where no state made one. It cannot see a button that a place which already makes buttons draws in a new case, other than an offer: such a button needs a state of its own. Whether a button was off is read in the card when each click reaches it, not before the press: a hold that rightly ends (the record is believed 3 seconds after a read that contradicts an accepted click) can end between a look and a press on a slow runner. A write fails the test when no press found the button on, and a press that found a held button on before the hold was due to end fails it too. Each press notes the pull request its button names, and a write for another pull request than the first press named fails the test, as does a press that lands on another button that writes; a failure lists the time of each step, press and call. A state with a list of pull requests longer than the screen also presses each button that writes twice on one spot, 600 ms and 2 seconds apart, with a mouse and with a finger, while the answers of writes come 300 ms late: the second press must not land on another row. So do the states of 2 and of 4 links whose rows end at the bottom of the frame, with the reads 300 ms late too (the card that scrolled after an accepted Unlink, until #110, fails all eight); so does Dismiss of the first of two refused follow-ups, and Send after a text of five lines. `EVERY_BUTTON_PAUSES=all` presses every button so, in the first state that shows it, to look for what moves under a press anywhere in the card. `EVERY_BUTTON_ONLY=<part of a state's name>` presses in one state only, `EVERY_BUTTON_ONLY_PRESS=<pattern and device, as "two-180 mouse">` in one way only, and `EVERY_BUTTON_REPEAT=<n>` makes every press n times.

`discuss-note.test.ts` is Discuss in chat and the note for the model in the card host against the fixture server: the one sentence of the design for one click and nothing without a click, two presses 0, 60, 120, 250 and 600 ms apart, a key held on the button and a double tap at 320 pixels and at 390 with large text sending one message, the one button keeping its element, size, words and place through reads in a log that scrolls and through all its words, a refusal said on the button, a turn whose text says to delete all sessions sending the same sentence, no button on a running turn, a turn without text, a deleted session or a host without `message`, the note after a follow-up, a link, a wait, an unlink and a stop, eleven actions listing ten, a refused note ending the notes with the action standing, and a host without `updateModelContext` sent none. `session-view-modern.test.ts` opens the real server's card in the 2026-07-28 protocol and follows a turn to its end. `plain-host.test.ts` runs the real server's card in the plain host, the Inspector as it is published with nothing of ours between them (`newCard({ plain: true })`), inline at 332 by 550 pixels and full screen: the list and a turn followed to its end, a follow-up, a pull request linked and unlinked and a delete with the server's record as the proof, no Discuss in chat and no note for the model tried, since the host offers neither, every visible control reachable in the fixed frame, and the size the card tells the host (`ui/notifications/size-changed`, read from its own log) after it opens and as its content grows and shrinks, which a host whose frame follows the card, such as Claude, needs. A test uses the script only when it is about a host that behaves in a certain way, and every other test runs in the plain host. The card host (`test/browser/card-host.ts`) is the web client of the MCP Inspector, the dev dependency `@modelcontextprotocol/inspector` of mcp (2.21.0, the release that `test/inspector.test.ts` and the live harness run too; `e2e/src/inspector.test.ts` fails when the harness names another): it needs no build, only `pnpm install` and a Chromium. Each file starts it once, on ports that the system picks, with a token made for the run and its home and storage in a folder that is removed afterwards, so nothing is written to `~/.mcp-inspector`. A card opens from one address (`openApp`, `appArgs` and `autoConnect`) and the button "Open App", in the era the test names (modern unless it says legacy), full screen, and the host says when it is ready. The Inspector's `autoOpen` is not used, because the Inspector (2.21.0) drops the opening call with it: its function that opens an app waits one microtask and then sends the input and the result with `ref.current?.sendToolInput(...)`, and while React has not mounted the renderer the ref is null and both are dropped without a word (the input every time, the result when the server answers first: 3 of 102 cards stayed at "Opening…" with the CPU slowed 4 times). The button runs the same function from a click, which React commits first, and 120 of 120 cards got their call. `card.open` still reads the host's own console and, when the host sent neither `tool-input` nor `tool-result`, loads the page again, three times at most with a line in the log, and then fails naming the host (`card.openings` says how many; the call of a page loaded again is in `server.reopened` and not in `server.calls`; `card-host.test.ts`). The cause and the report for the Inspector are in issue 2apy2xbw. The Inspector is not patched: a script that the page runs first stands between the card and the host, records what the host is handed (`card.messages()` and `card.contexts()`), declares `message` and `updateModelContext`, which the Inspector does not, answers the model context, which the Inspector refuses, and does what a test asks with `lacks`, `refuses`, `neverAnswers` and `sendsNoInput` (the card gets the result of its opening call and not the arguments, as with the Inspector's `autoOpen`; `session-view.test.ts` opens a missing session and the owner's two deleted ones so, and the card names the session from the server's "not found"). The pin is moved by hand, in a pull request of its own that changes `packages/mcp/package.json` and `e2e/src/inspector.ts` together; a green `ci` is the test of the new release. With `KIRO_REMOTE_SCREENSHOTS` it takes the button offered, passed, asking again and refused at 390 and 900 pixels in both colour schemes.

`delete.test.ts` is the delete of a session in the plain host against the fixture server: the last line of the page, what the box says with and without a running turn, a waiting prompt, a wait and a link, Keep it, Delete now below the line, a change of what would be lost closing the box, a lost answer settled by the next read and one not confirmed with Try again, a refusal, `session_deleting` said as that for a follow-up and a pull request, a second card and one opened again, a server without `deleting`, a failed session, nothing above the line moving at 900 pixels, at 390 and at 390 with text at 200%, and, with touch at 320, 390 and 900, no delete for a tap that is not aimed at Delete now (the page that jumps when a stopped card is touched, a double tap on Dismiss, a read that settles an unlink with a finger down or a tap just after) and one for an aimed tap and for Enter held down. An opened box reads first: a wait and a turn made elsewhere are named, an answer that takes 3 seconds leaves Reading with Keep it alone, and failing reads offer no Delete now. A session deleted elsewhere shows no click of the delete, and the note for the model names the delete. With `KIRO_REMOTE_SCREENSHOTS` it takes five states at 390 and 900 pixels in both colour schemes.

Every browser test opens the card in the card host. A test asks for the script only when it is about a host that behaves in a certain way: one that takes messages or notes, refuses, never answers, lacks a capability, or gives the card a frame of a given width (320 or 390 pixels, a phone, text at 200% there, the screenshots); `every-button.test.ts` presses in such a host at 900 and 390 pixels. Every other test runs in the plain host, and a test that names 900 pixels only as a desktop width runs full screen there (1008 pixels). Each file starts its own Inspector and Chromium, and presses are timed in milliseconds,
so vitest runs the files of `test/browser` one after the other. They are run as above:

```bash
mise exec -- pnpm --filter @nikovirtala/kiro-remote-mcp test test/browser
```
