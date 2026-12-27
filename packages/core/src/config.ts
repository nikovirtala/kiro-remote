/**
 * Central configuration constants for the kiro-remote control plane.
 *
 * This is the ONE place every tunable lives so there is no drift between the
 * coalescer, the repository TTLs, the concurrency guard, and the S3 pointer
 * thresholds.
 */

/** Flush coalesced chunk buffers after this many milliseconds of quiet. */
export const FLUSH_MS = 750;

/** Flush coalesced chunk buffers once the buffered text reaches this size. */
export const FLUSH_BYTES = 4096;

/** TTL applied to EVT# items (and other event-derived rows) in days. */
export const EVENT_TTL_DAYS = 30;

/** How long a pending permission request stays answerable, in milliseconds. */
export const PERMISSION_TIMEOUT_MS = 24 * 60 * 60 * 1000;

/** Hard cap on concurrent cloud sessions per account (includes IDE/Web). */
export const MAX_CLOUD_SESSIONS = 10;

/**
 * Prompts larger than this many bytes are spilled to S3 and stored as a
 * pointer on the TURN# item instead of inline.
 */
export const INLINE_PROMPT_MAX_BYTES = 32 * 1024;

/**
 * Event payloads larger than this many bytes are spilled to S3 and stored as a
 * pointer on the EVT# item instead of inline.
 */
export const INLINE_PAYLOAD_MAX_BYTES = 64 * 1024;

/** TTL for OAuth transaction (OAUTH#TX#) items, in milliseconds. */
export const OAUTH_TX_TTL_MS = 10 * 60 * 1000;

/** TTL for OAuth authorization-code (OAUTH#CODE#) items, in milliseconds. */
export const OAUTH_CODE_TTL_MS = 60 * 1000;

/** Maximum TTL for cached CIMD (OAUTH#CIMD#) documents, in milliseconds. */
export const OAUTH_CIMD_MAX_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * TTL for dynamically-registered (CLIENT#) items, in milliseconds. A resolve at
 * /oauth/authorize (or a refresh) pushes it out again.
 */
export const OAUTH_CLIENT_TTL_MS = 180 * 24 * 60 * 60 * 1000;

/**
 * A registered client's TTL is extended at most once per this interval, so the
 * extension does not add a write to every authorize.
 */
export const OAUTH_CLIENT_RENEW_AFTER_MS = 24 * 60 * 60 * 1000;

/** TTL for per-subject idempotency keys, in milliseconds. */
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * How long a call holds its idempotency key before its result is stored, in milliseconds. It
 * DEPENDS ON the API Lambda timeout: the API functions end after 29 seconds
 * (`Duration.seconds(29)` in packages/cdk/src/construct.ts), so a reservation older than this
 * belongs to a call that is dead, and a retry may take the key over. Keep it longer than that
 * timeout plus a margin for clock skew between Lambda hosts; `packages/cdk/src/construct.test.ts`
 * fails when the timeout grows past it. This is the one place the number lives.
 */
export const IDEMPOTENCY_RESERVATION_MS = 35 * 1000;

/**
 * How long a second caller waits for the first call with its key to finish before it is told the
 * first is still running (`idempotency-key-in-progress`), and how often it looks. Well inside the
 * API Lambda's 29 seconds.
 */
export const IDEMPOTENCY_WAIT_MS = 5 * 1000;
export const IDEMPOTENCY_POLL_MS = 250;

/**
 * Maximum `wait` (seconds) for an events long-poll. The API Lambda times out at
 * 29s and the HTTP API integration at 30s, so a 20s poll leaves headroom.
 */
export const EVENTS_MAX_WAIT_SECONDS = 20;

/** How often an events long-poll re-reads the log while it waits, in milliseconds. */
export const EVENTS_POLL_INTERVAL_MS = 1000;

/**
 * How many Queries of the event log one filtered events poll makes before it stops at a page that
 * has no match and more stored behind it, and answers with nothing and a cursor moved to the last
 * event it looked at. Every Query of the poll counts, the quiet looks once a second as well as the
 * pages of a long read: a poll that has waited 16 looks reads at most one more page with more
 * behind it, which keeps a late burst of pages inside the API function's 29 seconds.
 *
 * Measured on 2026-12-26 over the 107 event logs that exist: median 1.2 MB, 90th percentile
 * 3.4 MB, largest 8.9 MB (9 pages, 3,075 events). The first look of a poll has all 16 for itself,
 * 1.8 times the pages of the largest log, so it reads every log that exists to its end. A page of
 * 1 MB took 240 to 820 ms (median 480 ms) in a Query of the largest log from outside the table's
 * region; 16 of them, 13 s at the slowest, fit inside the 20 seconds of a poll
 * (EVENTS_MAX_WAIT_SECONDS) and the 29 seconds of the API function. A log with more pages than the
 * poll has Queries left is read on by the next poll, which starts with 16 again.
 */
export const EVENTS_MAX_PAGES_PER_POLL = 16;

/** Event-cursor sequence numbers are stored zero-padded to this width. */
export const EVENT_SEQ_WIDTH = 12;

/**
 * How long a queued prompt's record is kept after it is created, in milliseconds. A prompt waits
 * for the turn in front of it (a turn ends within hours, see CATCH_UP_MAX_AGE_MS), so this is far
 * longer than any wait; after it the record, its status and its failure reason are gone.
 */
export const QUEUED_PROMPT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * How long a prompt handed to the bridge (`delivered`) may stay unstarted before the next drain
 * takes it back (`queued`) and sends it again. The command queue's own retries finish well inside
 * this; it only matters when a command was lost for good (a dead-letter), so that one prompt cannot
 * hold up the queue behind it for ever.
 */
export const QUEUED_PROMPT_CLAIM_STALE_MS = 30 * 60 * 1000;

/**
 * How long a wake item waits before it is due again after a turn that ended with `not_sent`
 * (ADR zkat313y): after the first such turn 1 minute, then 2, 4, 8 and 14. The sixth drops the
 * item with the reason `not_sent` ({@link WAKE_UNSENT_MAX_ATTEMPTS}). The waits add up to 29
 * minutes; each try takes its own time on top, up to the command queue's visibility timeout of 15
 * minutes when its worker stops and the command comes back.
 */
export const WAKE_UNSENT_DELAYS_MS: readonly number[] = [1, 2, 4, 8, 14].map((m) => m * 60 * 1000);

/** The turn that is not sent for the item this many times drops it (`dropReason: "not_sent"`). */
export const WAKE_UNSENT_MAX_ATTEMPTS = WAKE_UNSENT_DELAYS_MS.length + 1;

/** How long a GitHub webhook delivery id is remembered for dedupe (and its raw body kept). */
export const GITHUB_DELIVERY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * How often the scheduled sweep runs (docs/github.md, "The sweep"). It is the second line behind
 * the webhook: GitHub does not retry a failed delivery, the 15-minute redelivery job asks for the
 * ones it can still list, and the sweep reads GitHub for what no delivery will ever say (a delivery
 * GitHub has dropped, a PR that closed while the App's webhook was off). Fifteen minutes is the
 * rhythm of the redelivery job, so a lost wake is late by at most about one interval after a
 * redelivery would have been due. A run costs one GSI2 query when nothing waits, and at most
 * SWEEP_MAX_PR_READS reads of GitHub, which is about 400 reads an hour of the installation's 5,000.
 */
export const SWEEP_INTERVAL_MINUTES = 15;

/**
 * How often kiro-remote asks Kiro whether the sessions it holds as idle still exist (docs/mcp.md,
 * "A session deleted outside kiro-remote"). A session deleted in the Kiro Web console is noticed
 * when a call for it fails; this is the second line for a session nothing calls. Six hours is the
 * rhythm of the capability publisher: a stale record costs a slot of the 10-session cap for at most
 * that long.
 */
export const RECONCILE_INTERVAL_HOURS = 6;

/**
 * The most sessions one reconcile run checks, least recently updated first (an idle session nobody
 * touches is the likely one). Each check is one Kiro `session/load`, and the consumer's reserved
 * concurrency bounds how many run at once.
 */
export const RECONCILE_MAX_SESSIONS = 200;

/**
 * How long a delete that Kiro does not confirm is tried again, from the mark (`deleteRequestedAt`).
 * An attempt that fails later than this closes the record as `unconfirmed` (DL-19, ADR 25z69sk5). It
 * has to stay well under the command queue's retention of 4 days, which drops a command, and under
 * {@link DELETE_RESEND_AFTER_MS}.
 */
export const DELETE_RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * How old the mark of a session that is not `deleted` has to be before the scheduled reconcile
 * sends its delete again (DL-21): an hour more than {@link DELETE_RETRY_WINDOW_MS}, so a delete
 * that is still being tried is never sent a second time. The command it sends gets one attempt.
 */
export const DELETE_RESEND_AFTER_MS = 25 * 60 * 60 * 1000;

/** The shortest wait before the next attempt of a delete that Kiro did not confirm (DL-27). */
export const DELETE_RETRY_MIN_WAIT_MS = 30 * 1000;

/**
 * The longest wait before the next attempt, and what the command queue's visibility timeout is
 * anyway: a failed command comes back after this when nothing sets a shorter wait (DL-27).
 */
export const DELETE_RETRY_MAX_WAIT_MS = 15 * 60 * 1000;

/**
 * How long the task of a delete stays readable: a delete is tried again for
 * {@link DELETE_RETRY_WINDOW_MS}, and the record is closed by the attempt after that (at most 15
 * minutes later, plus the three calls of up to a minute that an attempt takes). A command that was
 * lost altogether is sent again by the reconcile, at {@link DELETE_RESEND_AFTER_MS} plus up to
 * {@link RECONCILE_INTERVAL_HOURS} hours. 32 hours covers both with an hour to spare.
 */
export const DELETE_TASK_TTL_MS = 32 * 60 * 60 * 1000;

/** The most pull requests (and base branches) one sweep run reads. What is left waits for the next run. */
export const SWEEP_MAX_PR_READS = 100;

/** A run stops reading when GitHub says this few requests are left in the window. */
export const SWEEP_RATE_LIMIT_RESERVE = 500;

/** Debounce window for failing-check wakes, per PR. */
export const GITHUB_CHECKS_DEBOUNCE_MS = 2 * 60 * 1000;

/** Cap on quoted GitHub text (review bodies, comments) forwarded to the agent, in characters. */
export const GITHUB_QUOTE_MAX_CHARS = 8000;
