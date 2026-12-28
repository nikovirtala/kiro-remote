/**
 * When the page reads, as a function of its state and the clock (design section 5.4).
 *
 * The page never reads on a timer of its own. After each event it asks
 * {@link nextRead} what to do: read now, read at a time, or nothing and why. The
 * function holds no state and does no work, so a test gives it a state and a time.
 *
 * | State                                                    | Reads                                    |
 * | -------------------------------------------------------- | ---------------------------------------- |
 * | Opened, back on screen, Refresh                          | At once (`readNow`, `recordNow`)         |
 * | The last answer said there is more                       | Activity again, at once                  |
 * | The session starts or runs, is being deleted, or has a prompt queued or starting | Activity, 3 s after the last answer |
 * | An action was sent and its call is unanswered, for 2 minutes | Activity and the record, 3 s after the last of each |
 * | The same, after 2 minutes                                | The record after each read of the activity |
 * | Anything else                                            | Activity, 30 s after the last answer     |
 * | Nothing changed for 10 minutes                           | The same, every 60 s                     |
 * | Nothing changed and nobody touched it for an hour        | Nothing, until a touch or back on screen |
 * | The session is deleted, not found, or two reads failed   | Nothing, until Refresh                   |
 * | Off screen                                               | Nothing                                  |
 *
 * The list of sessions has the same rows, with "the list" for "the activity": a round of
 * pages that continues at once is "has more to read", and a round is started at once by
 * "Load more" as well (see {@link nextListRead}).
 *
 * The record of the session (`kiro_get_session`) is read when the page opens, when a
 * turn begins or ends, and when the page is back on screen or refreshed. Two reads of
 * the record are never closer than {@link FAST_MS}, except the read that decides a click
 * that a record read contradicted, which is made {@link DOUBT_MS} after that read
 * ({@link doubtDueAt}).
 */

import { awaitsDecision, DOUBT_MS } from "./actions/index.ts";
import type { ListState } from "./list.ts";
import type { ReadKind, ViewState } from "./state.ts";

/** Between two reads of the same kind while a turn runs or prompts wait (SV-19). */
export const FAST_MS = 3_000;
/** Between two reads of the activity of a session at rest. */
export const SLOW_MS = 30_000;
/** Between two reads when nothing has changed for {@link SLOWER_AFTER_MS}. */
export const SLOWER_MS = 60_000;
export const SLOWER_AFTER_MS = 10 * 60_000;
/** How long after a call is sent the activity and the record are read every 3 seconds, if its effect has not shown. */
export const ACTION_FAST_MS = 2 * 60_000;
/** Without a change or a touch for this long, the page stops reading (SV-58). */
export const QUIET_MS = 60 * 60_000;
/** Two reads of the activity in a row that failed stop the page. */
export const FAILURES_TO_STOP = 2;

export type StopReason =
  | { kind: "offscreen" }
  | { kind: "deleted" }
  | { kind: "notFound" }
  | { kind: "failed" }
  | { kind: "quiet" };

export type Decision =
  /** Read `read` at time `at`. A time in the past or now means at once. */
  | { read: ReadKind; at: number }
  /** Read nothing: because `why` stops reading, or because a read is under way. */
  | { read: null; why: StopReason | { kind: "reading" } };

/** Why the page reads nothing, if it does not, whatever it is asked to do. */
export function stopFor(s: ViewState, now: number): StopReason | undefined {
  if (!s.onScreen) {
    return { kind: "offscreen" };
  }
  // Refresh reads a deleted session once more, and its answer stops the page again.
  if (s.session?.status === "deleted" && !s.readNow) {
    return { kind: "deleted" };
  }
  if (s.notFound) {
    return { kind: "notFound" };
  }
  if (s.failures >= FAILURES_TO_STOP) {
    return { kind: "failed" };
  }
  // A read that was asked for (opened, back on screen, a touch, Refresh) ends the quiet.
  const asked = s.readNow || s.recordNow;
  if (!asked && now - Math.max(s.lastChangeAt, s.lastTouchAt) >= QUIET_MS) {
    return { kind: "quiet" };
  }
  return undefined;
}

/**
 * Whether the session is one the page reads often: starting, running, being deleted, or with a
 * prompt waiting or starting (a prompt that was claimed and has no turn yet is starting).
 */
export function isBusy(s: ViewState): boolean {
  const session = s.session;
  if (session === null) {
    return false;
  }
  return (
    session.status === "provisioning" ||
    session.status === "running" ||
    session.status === "awaiting_permission" ||
    session.deleting ||
    s.queue.items.some((q) => q.status === "queued" || q.status === "delivered")
  );
}

/**
 * When the oldest call that no read has shown the effect of, and that has not been answered, was
 * sent. Null when there is none. A call that is not confirmed is unanswered too.
 */
export function actingSince(s: ViewState): number | null {
  let since: number | null = null;
  for (const c of s.actions.clicks) {
    if (c.stage === "sending" || c.stage === "unconfirmed") {
      since = since === null ? c.attemptAt : Math.min(since, c.attemptAt);
    }
    // An accepted click that a read contradicted is read again soon, before the card believes it.
    if (awaitsDecision(c) && c.doubtedAt !== null) {
      since = since === null ? c.doubtedAt : Math.min(since, c.doubtedAt);
    }
  }
  return since;
}

/**
 * When the record must be read for a click that a record read contradicted: DOUBT_MS after that
 * read was sent, when no record read has been sent since that time. Null when none is due. A read
 * sent sooner is not believed (actions/rules.ts), so this one is made on time, even if another read
 * of the record was made less than FAST_MS before: otherwise a person would wait longer for it.
 */
export function doubtDueAt(s: ViewState): number | null {
  let due: number | null = null;
  for (const c of s.actions.clicks) {
    if (awaitsDecision(c) && c.doubtedAt !== null) {
      const at = c.doubtedAt + DOUBT_MS;
      if (s.lastRecordStartAt === null || s.lastRecordStartAt < at) {
        due = due === null ? at : Math.min(due, at);
      }
    }
  }
  return due;
}

/** How long after the last answer the activity is read again. */
export function activityInterval(s: ViewState, now: number): number {
  if (s.session === null || isBusy(s)) {
    // Before the first answer there is nothing to wait for: a failed first read is tried again soon.
    return FAST_MS;
  }
  return now - s.lastChangeAt >= SLOWER_AFTER_MS ? SLOWER_MS : SLOW_MS;
}

/** What the page does next. */
export function nextRead(s: ViewState, now: number): Decision {
  const stop = stopFor(s, now);
  if (stop) {
    return { read: null, why: stop };
  }
  if (s.reading !== null) {
    return { read: null, why: { kind: "reading" } };
  }
  if (s.readNow) {
    return { read: "activity", at: now };
  }
  if (s.recordNow) {
    return { read: "record", at: now };
  }
  if (s.more && s.failures === 0) {
    return { read: "activity", at: now };
  }

  // While a call is unanswered the activity and the record are read every 3 seconds for 2
  // minutes, then the record with each read of the activity (design section 5.4).
  const acting = actingSince(s);
  const fast = acting !== null && now - acting < ACTION_FAST_MS;
  const activityAt =
    s.lastActivityEndAt === null
      ? now
      : s.lastActivityEndAt + (fast ? FAST_MS : activityInterval(s, now));
  if (!s.recordWanted && acting === null) {
    return { read: "activity", at: activityAt };
  }
  const doubt = doubtDueAt(s);
  const recordAt = Math.min(recordDueAt(s, now, acting, fast), doubt ?? Number.POSITIVE_INFINITY);
  return recordAt < activityAt
    ? { read: "record", at: recordAt }
    : { read: "activity", at: activityAt };
}

/**
 * When the record is next read, or infinity when it is not due before the next read of the
 * activity. Two reads of it are never closer than {@link FAST_MS}, or than `recordGap` after one
 * that failed.
 */
function recordDueAt(s: ViewState, now: number, acting: number | null, fast: boolean): number {
  if (s.lastRecordAt === null) {
    return now;
  }
  if (s.recordWanted) {
    return s.lastRecordAt + s.recordGap;
  }
  if (fast) {
    return s.lastRecordAt + FAST_MS;
  }
  // Slow, with a call unanswered: once after each read of the activity.
  const afterActivity =
    acting !== null && s.lastActivityEndAt !== null && s.lastRecordAt < s.lastActivityEndAt;
  return afterActivity ? s.lastRecordAt + FAST_MS : Number.POSITIVE_INFINITY;
}

/** Why the list reads nothing, if it does not, whatever it is asked to do. */
export function listStopFor(l: ListState, now: number): StopReason | undefined {
  if (!l.onScreen) {
    return { kind: "offscreen" };
  }
  if (l.failures >= FAILURES_TO_STOP) {
    return { kind: "failed" };
  }
  // A read that was asked for (opened, back on screen, a touch, Refresh, Load more) ends the quiet.
  const asked = l.readNow || l.moreNow;
  if (!asked && now - Math.max(l.lastChangeAt, l.lastTouchAt) >= QUIET_MS) {
    return { kind: "quiet" };
  }
  return undefined;
}

export type ListDecision =
  /** Read a page of the list at time `at`. A time in the past or now means at once. */
  { read: "list"; at: number } | { read: null; why: StopReason | { kind: "reading" } };

/**
 * What the page does next while it shows the list.
 *
 * | State                                               | Reads                                  |
 * | --------------------------------------------------- | -------------------------------------- |
 * | Opened, back on screen, Refresh, returned to        | A round at once                        |
 * | "Load more"                                         | A round from the cursor, at once       |
 * | A round has a page to read and has not ended        | The next page, at once                 |
 * | Otherwise                                           | A round, 30 s after the last one ended |
 * | Nothing changed for 10 minutes                      | The same, every 60 s                   |
 * | Nothing changed and nobody touched it for an hour   | Nothing, until a touch or back on screen |
 * | Two calls in a row failed                           | Nothing, until Refresh                 |
 * | Off screen                                          | Nothing                                |
 */
export function nextListRead(l: ListState, now: number): ListDecision {
  const stop = listStopFor(l, now);
  if (stop) {
    return { read: null, why: stop };
  }
  if (l.reading) {
    return { read: null, why: { kind: "reading" } };
  }
  if (l.readNow || l.moreNow || l.round !== null) {
    return { read: "list", at: now };
  }
  if (l.lastReadEndAt === null) {
    return { read: "list", at: now };
  }
  const gap = now - l.lastChangeAt >= SLOWER_AFTER_MS ? SLOWER_MS : SLOW_MS;
  return { read: "list", at: l.lastReadEndAt + gap };
}
