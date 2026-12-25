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
 * the record are never closer than {@link FAST_MS}.
 */

import type { ListState } from "./list.ts";
import type { ReadKind, ViewState } from "./state.ts";

/** Between two reads of the same kind while a turn runs or prompts wait (SV-19). */
export const FAST_MS = 3_000;
/** Between two reads of the activity of a session at rest. */
export const SLOW_MS = 30_000;
/** Between two reads when nothing has changed for {@link SLOWER_AFTER_MS}. */
export const SLOWER_MS = 60_000;
export const SLOWER_AFTER_MS = 10 * 60_000;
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

  // Phase 2 puts its row here, before the two paces below: while an action is under way the
  // page reads the activity and the record every 3 seconds until the effect shows or two
  // minutes pass (design section 5.4, the row for an action that was sent).

  const activityAt =
    s.lastActivityEndAt === null ? now : s.lastActivityEndAt + activityInterval(s, now);
  if (!s.recordWanted) {
    return { read: "activity", at: activityAt };
  }
  const recordAt = s.lastRecordAt === null ? now : s.lastRecordAt + s.recordGap;
  return recordAt < activityAt
    ? { read: "record", at: recordAt }
    : { read: "activity", at: activityAt };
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
