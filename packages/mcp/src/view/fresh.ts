/**
 * What the line at the bottom of a session's card says, and how a running turn is marked.
 *
 * The card knows three things, and says nothing else:
 *
 *  - When it was read: when the last answer came. A failed read does not move it, and a card that
 *    stopped reading keeps the time of its last answer.
 *  - Whether its reads are on time: the last answer is recent and the last read did not fail.
 *  - How long it has seen no new row of a running turn, counted from the latest of the last new
 *    row, the turn's start, the moment the card first saw it running, and the moment the card
 *    opened. The moment it saw the turn begin is on the page's own clock, so a server clock that
 *    differs does not make a new turn look quiet. The answers carry no time of an event,
 *    so the card never says when the last activity was: a card opened on a turn that has been
 *    quiet for an hour has only seen it be quiet since it opened.
 *
 * A turn that is quiet is not out of date: a build can print nothing for ten minutes while the
 * card reads every 3 seconds. So a running turn pulses while its reads are on time and something
 * is happening, says "Running" without the pulse while it is quiet or followed by the catch-up
 * function (design 5.4, "Long turns lag"), and says "may be out of date" only when the reads are
 * late or failed.
 */

import { ago, spanWords } from "./format.ts";
import { stopFor } from "./schedule.ts";
import { cardOf, type ViewState } from "./state.ts";

/** A turn older than this is followed by the catch-up function, which looks once a minute (about 13.5 minutes). */
export const LAG_AFTER_MS = 13.5 * 60_000;
/** The reads are on time while the last answer is younger than this: reads come every 3 seconds. */
export const LIVE_READ_MS = 15_000;
/** A running turn with no new row for this long no longer pulses, and the line says how long. */
export const QUIET_TURN_MS = 2 * 60_000;

/**
 * How a running turn is marked: `live` pulses; `still` is read on time but quiet or long, and does
 * not pulse; `stale` is read late, or not at all, and says that it may be out of date.
 */
export type Badge = "live" | "still" | "stale";

export interface Freshness {
  /** The line for the bottom of the card. */
  text: string;
  /** How a turn that the card shows as running is marked. */
  badge: Badge;
}

/** The turns the card shows as running: whether there is one, and the first and last start among them. */
function runningTurns(s: ViewState): {
  running: boolean;
  first: number | null;
  last: number | null;
} {
  const status = s.session?.status;
  const none = { running: false, first: null, last: null };
  if (status === undefined || status === "idle" || status === "failed" || status === "deleted") {
    return none;
  }
  let running = false;
  let first: number | null = null;
  let last: number | null = null;
  for (const e of cardOf(s).entries) {
    if (e.status !== "running") {
      continue;
    }
    running = true;
    const at = e.startedAt ? Date.parse(e.startedAt) : Number.NaN;
    if (Number.isFinite(at)) {
      first = Math.min(first ?? at, at);
      last = Math.max(last ?? at, at);
    }
  }
  return { running, first, last };
}

export function freshness(s: ViewState, now: number): Freshness {
  if (s.lastAnswerAt === null) {
    return { text: s.failures > 0 ? "Not read yet" : "Reading\u2026", badge: "stale" };
  }
  const read = now - s.lastAnswerAt;
  const parts = [`Read ${ago(read)}`];
  const stop = stopFor(s, now);
  const failing = s.failures > 0 || stop?.kind === "failed";
  const onTime = !failing && stop === undefined && read < LIVE_READ_MS;

  if (failing) {
    parts.push("the last read failed");
  } else if (stop?.kind === "quiet" || stop?.kind === "notFound") {
    parts.push("not reading now");
  }

  const turns = runningTurns(s);
  if (!turns.running || !onTime) {
    // What the card has not read, it does not describe: a late card says how late, and no more.
    return { text: parts.join(", "), badge: "stale" };
  }
  // Past the consumer's own limit a catch-up writes once a minute, so what shows may be that old.
  const long = turns.first !== null && now - turns.first >= LAG_AFTER_MS;
  if (long) {
    parts.push("up to a minute behind");
  }
  const quietFrom = Math.max(
    s.lastRowAt ?? s.openedAt,
    s.lastStartSeenAt ?? s.openedAt,
    turns.last ?? s.openedAt,
    s.openedAt,
  );
  const quiet = now - quietFrom >= QUIET_TURN_MS;
  if (quiet) {
    parts.push(`no new step for ${spanWords(now - quietFrom)}`);
  }
  return { text: parts.join(", "), badge: long || quiet ? "still" : "live" };
}
