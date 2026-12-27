/**
 * The Tasks extension's two tunables, in one place.
 *
 * Header: see index.ts. Both values are carried on every task handle and
 * every `tasks/get` answer, so a client sees the same numbers throughout.
 */

import { DELETE_TASK_TTL_MS } from "@nikovirtala/kiro-remote-core";

/**
 * How often a client should poll `tasks/get`, in milliseconds. A follow-up
 * turn on a warm cloud session takes about 9 s, and a first turn minutes, so
 * polling faster than every 5 s only multiplies Lambda invocations (each poll
 * of a running turn is one DynamoDB read, and a settled turn also reads the
 * event log). Clients may poll less often.
 */
export const TASK_POLL_INTERVAL_MS = 5_000;

/**
 * How long a task handle stays readable after it was created, in
 * milliseconds. Turn rows carry no TTL of their own (they live as long as the
 * session), and a queued prompt's row lives 7 days, so the limit is ours to
 * set: a task is "Task not found" once this has passed, even though the turn
 * can still be read with kiro_get_transcript. 24 hours covers a long
 * unattended turn plus a client that polls after being offline overnight.
 */
export const TASK_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Retention and polling per kind of task (task-id.ts), in milliseconds. A
 * client may poll less often than this.
 *
 * - `turn`: {@link TASK_TTL_MS} and {@link TASK_POLL_INTERVAL_MS}, as above.
 * - `delete`: a delete ends the running turn and is done within about a minute, or 15 minutes
 *   when a worker was killed. When Kiro does not confirm it, it is tried again for 24 hours and
 *   then closed as `unconfirmed`, or found by the reconcile when its command was lost
 *   ({@link DELETE_TASK_TTL_MS} covers both); 5 s, the same as a turn, for the usual case.
 * - `wait`: a wait lasts as long as the pull request stays open, which is days
 *   rather than hours, so 7 days (the queue row's own retention,
 *   QUEUED_PROMPT_TTL_MS in core). Nothing changes within a minute of a wait, so
 *   polling every 60 s is plenty and keeps a week of polling cheap.
 */
export const TASK_KIND_DEFAULTS = {
  turn: { ttlMs: TASK_TTL_MS, pollIntervalMs: TASK_POLL_INTERVAL_MS },
  delete: { ttlMs: DELETE_TASK_TTL_MS, pollIntervalMs: 5_000 },
  wait: { ttlMs: 7 * 24 * 60 * 60 * 1000, pollIntervalMs: 60_000 },
} as const satisfies Record<string, { ttlMs: number; pollIntervalMs: number }>;
