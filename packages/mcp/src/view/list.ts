/**
 * The state of the screen that lists sessions, and what changes it.
 *
 * Same shape as state.ts: one value, functions from a value and what happened to the next
 * value, one function that says when to read (`nextListRead` in schedule.ts) and one that
 * draws (render-list.ts).
 *
 * The list is read in rounds. A round is one or more calls of `kiro_list_sessions`, each at
 * once after the one before. Its rows are held back until the round ends and then replace
 * what is shown in one step, so a round that is cut short (the person left, a read failed)
 * changes nothing on screen.
 *
 * ## What the server gives, and what follows from it
 *
 * `kiro_list_sessions` reads the user's index in DynamoDB (GSI1) backwards. The index's sort
 * key is `updatedAt`, which every write to a session sets again (a turn, a status change, a
 * title, a delete). So the list is newest first by LAST WRITE and not by creation: a session
 * that is written to moves to the top, and a deleted one moves there as well, with status
 * "deleted". The cursor is DynamoDB's own `LastEvaluatedKey` (the index key and the table key
 * of the last item read), so it names a place in the order and not a count: a later page
 * starts after that item, wherever the items have moved since. `status` filters after the page
 * is cut, so it cannot help to skip deleted sessions, and the view does not send it.
 *
 * ## The rule for a refresh
 *
 * Sessions only move up (a write sets `updatedAt` to now) or out (deleted ones are dropped
 * here), never down. So a refresh does NOT go on from the cursor it holds and does not paste
 * new rows over old ones. It reads again from the top, as many pages as it takes to get past
 * the last row that is shown (until the last session it looked at is not newer than that
 * row), and the rows it read replace the rows shown. Whole pages are kept, since a cursor
 * can only be a page's end, so a refresh may show a few rows more than before and never fewer
 * than it can read. Then:
 *
 * - a new session at the top is in the new rows, and the last rows are still there, because
 *   the read goes on until it is past them;
 * - a session that was written to moves up to where it now belongs, and is there once (rows
 *   are also kept to one id each, in case two pages overlap);
 * - a deleted one is dropped, and the read goes on by the one row it freed;
 * - nothing is taken from the old rows, so nothing stale stays, and the cursor is the one
 *   that the last page gave, so "Load more" goes on from there.
 *
 * A session below the last shown row that moves above it between two reads is shown at its
 * new place by the next refresh. One that is cut off by the bound below is not lost: it is
 * under "Load more".
 */

import { listStopFor } from "./schedule.ts";
import type { ListedSession, SessionsPage } from "./wire.ts";

/** The rows a round reads for: it goes on until it has this many (design 5.4), or no page is left. */
export const LIST_ROWS = 10;

/**
 * Sessions asked for in one call: the most the tool takes (100; its default is 20). The calls
 * are what costs, and a round costs one call when the first page already holds ten sessions
 * that are not deleted, which is nearly always. With the default of 20, a page of deleted
 * sessions (sessions are deleted after a merge) would be five calls for what one call gives.
 */
export const PAGE_LIMIT = 100;

/**
 * The most pages one round reads: 5 of 100 is the newest 500 sessions, five calls, taken at
 * once one after the other. Past that a person has more deleted sessions than live ones and
 * a round that goes on holds an API call open per page for nothing they asked for, so the
 * round stops, says so, and "Load more" goes on for another 5 pages.
 */
export const MAX_PAGES = 5;

export type RoundKind = "first" | "again" | "more";

/** A round of reads under way. Not shown until it ends. */
export interface Round {
  kind: RoundKind;
  /** The rows so far: for "more" those already shown, then the new ones. */
  rows: ListedSession[];
  /** Where the next page starts. Null: from the top for the first page, and the end after that. */
  next: string | null;
  /** Pages read by this round. */
  pages: number;
  /** Sessions looked at by this round, deleted ones included. */
  scanned: number;
  /** The round ends when it has this many rows, and is past `boundary`. */
  want: number;
  /** The round ends after this many pages, with what it has. */
  bound: number;
  /** "again": the `updatedAt` of the last row that was shown. The round reads up to it. */
  boundary: string | null;
  /** The `updatedAt` of the last session looked at. The order is by it, newest first. */
  lastSeen: string | null;
}

export interface ListState {
  /** The rows shown, newest first, with no deleted session and no id twice. */
  rows: ListedSession[];
  /** Where "Load more" starts. Null when the last round got to the end of the list. */
  cursor: string | null;
  /** Pages that the rows came from. A refresh reads at least as many as this. */
  pages: number;
  /** Sessions looked at to get the rows, deleted ones included. */
  scanned: number;
  /** A round has ended, so that "no sessions" is known and not a guess. */
  loaded: boolean;
  /** The last round stopped at the bound before it had ten rows: there may be more, below. */
  cutShort: boolean;

  /** The round under way. */
  round: Round | null;
  /** A call is under way. Only one runs at a time. */
  reading: boolean;
  /** Start a round from the top at once: opened, back on screen, returned to, Refresh. */
  readNow: boolean;
  /** Start a round from the cursor at once: "Load more". */
  moreNow: boolean;
  /** "Load more" was chosen while a refresh was under way: it starts when the refresh ends. */
  moreAfter: boolean;
  /** When the call under way began, so that the screen can say that it takes long. Null when none is. */
  readSince: number | null;
  lastReadEndAt: number | null;
  /** When a round last ended with an answer: what the line at the bottom counts from. A failed call does not move it. */
  lastRoundAt: number | null;
  /** When the rows last changed, or when the page opened. */
  lastChangeAt: number;
  lastTouchAt: number;
  /** Calls that failed in a row. */
  failures: number;
  error: string | null;
  onScreen: boolean;
}

export function listOpened(now: number): ListState {
  return {
    rows: [],
    cursor: null,
    pages: 0,
    scanned: 0,
    loaded: false,
    cutShort: false,
    round: null,
    reading: false,
    readNow: true,
    moreNow: false,
    moreAfter: false,
    readSince: null,
    lastReadEndAt: null,
    lastRoundAt: null,
    lastChangeAt: now,
    lastTouchAt: now,
    failures: 0,
    error: null,
    onScreen: true,
  };
}

function begin(l: ListState): Round {
  if (l.moreNow && l.cursor !== null) {
    return {
      kind: "more",
      rows: l.rows,
      next: l.cursor,
      pages: 0,
      scanned: 0,
      want: l.rows.length + LIST_ROWS,
      bound: MAX_PAGES,
      boundary: null,
      lastSeen: null,
    };
  }
  const again = l.loaded && l.rows.length > 0;
  return {
    kind: again ? "again" : "first",
    rows: [],
    next: null,
    pages: 0,
    scanned: 0,
    want: LIST_ROWS,
    // A refresh reads back as far as the person had loaded, however many pages that took.
    bound: again ? Math.max(MAX_PAGES, l.pages) : MAX_PAGES,
    boundary: again ? (l.rows.at(-1)?.updatedAt ?? null) : null,
    lastSeen: null,
  };
}

/** A call is about to be made. Starts a round when none is under way, or when one was asked for. */
export function pageStarted(l: ListState, now: number | null = null): ListState {
  const fresh = l.round === null || l.readNow || l.moreNow;
  return {
    ...l,
    reading: true,
    readSince: now,
    round: fresh ? begin(l) : l.round,
    readNow: false,
    moreNow: false,
  };
}

/** What to send for the next call: `kiro_list_sessions`' arguments. */
export function pageArgs(l: ListState): { limit: number; cursor?: string } {
  const next = l.round?.next ?? null;
  return next === null ? { limit: PAGE_LIMIT } : { limit: PAGE_LIMIT, cursor: next };
}

/** Whether the rows differ in what a row shows, so that "nothing changed" is told from "something did". */
function same(a: ListedSession[], b: ListedSession[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** A page arrived. The round goes on, or ends and its rows are shown. */
export function pageRead(l: ListState, page: SessionsPage, now: number): ListState {
  const round = l.round;
  if (round === null) {
    return l;
  }
  const rows = round.rows.slice();
  const have = new Set(rows.map((r) => r.id));
  for (const s of page.sessions) {
    // A deleted session is dropped after the page is read, which is why the round reads on.
    if (s.status !== "deleted" && !have.has(s.id)) {
      have.add(s.id);
      rows.push(s);
    }
  }
  const next: Round = {
    ...round,
    rows,
    next: page.cursor,
    pages: round.pages + 1,
    scanned: round.scanned + page.sessions.length,
    lastSeen: page.sessions.at(-1)?.updatedAt ?? round.lastSeen,
  };
  const atEnd = page.cursor === null;
  // Past the boundary: the last session looked at is not newer than the last row that was shown.
  const past = next.boundary === null || (next.lastSeen !== null && next.lastSeen <= next.boundary);
  const enough = rows.length >= next.want && past;
  const atBound = next.pages >= next.bound;
  if (!atEnd && !enough && !atBound) {
    return { ...l, reading: false, readSince: null, round: next };
  }
  const sameRows = same(l.rows, rows);
  return {
    ...l,
    rows,
    cursor: page.cursor,
    pages: (next.kind === "more" ? l.pages : 0) + next.pages,
    scanned: (next.kind === "more" ? l.scanned : 0) + next.scanned,
    // Stopped at the bound with fewer rows than it came for, and a page still to read.
    cutShort: !atEnd && !enough && rows.length < next.want,
    round: null,
    reading: false,
    readSince: null,
    loaded: true,
    lastReadEndAt: now,
    lastRoundAt: now,
    // A "Load more" that came while this round ran is done next, if there is anything to load.
    moreNow: l.moreAfter && page.cursor !== null,
    moreAfter: false,
    failures: 0,
    error: null,
    // The first round is not a change: the page is still at the time it opened.
    lastChangeAt: l.loaded && !sameRows ? now : l.lastChangeAt,
  };
}

/** A call failed. The round is dropped and the rows shown stay as they are. */
export function pageFailed(l: ListState, message: string, now: number): ListState {
  return {
    ...l,
    round: null,
    reading: false,
    readSince: null,
    moreAfter: false,
    lastReadEndAt: now,
    failures: l.failures + 1,
    error: message,
  };
}

/** The card went on or off screen. Coming back reads at once and counts as a touch. */
export function listScreen(l: ListState, onScreen: boolean, now: number): ListState {
  if (onScreen === l.onScreen) {
    return l;
  }
  return onScreen ? { ...l, onScreen, readNow: true, lastTouchAt: now } : { ...l, onScreen };
}

/** The person touched the card. A list that stopped for quiet reads again. */
export function listTouched(l: ListState, now: number): ListState {
  const resumes = listStopFor(l, now)?.kind === "quiet";
  return { ...l, lastTouchAt: now, ...(resumes ? { readNow: true } : {}) };
}

/** The person chose Refresh: a round from the top at once, and the failures forgotten. */
export function listRefreshed(l: ListState, now: number): ListState {
  return { ...l, readNow: true, moreNow: false, failures: 0, error: null, lastTouchAt: now };
}

/**
 * The person chose "Load more". Nothing happens without a cursor or after failures. While a
 * refresh is under way the choice is remembered and done when it ends. While a "Load more" is
 * under way a second click asks for what is already being done, and does nothing.
 */
export function loadedMore(l: ListState, now: number): ListState {
  if (l.cursor === null || listStopFor(l, now)?.kind === "failed") {
    return l;
  }
  if (l.reading || l.round !== null) {
    return l.round?.kind === "more" || l.moreAfter
      ? l
      : { ...l, moreAfter: true, lastTouchAt: now };
  }
  return { ...l, moreNow: true, lastTouchAt: now };
}

/**
 * The person left the list for a session. The call under way, if any, will be ignored
 * when it answers, so the round it belonged to is dropped here. The rows stay.
 */
export function listLeft(l: ListState): ListState {
  return {
    ...l,
    round: null,
    reading: false,
    readSince: null,
    readNow: false,
    moreNow: false,
    moreAfter: false,
  };
}

/** The person came back to the list: the rows are where they left them, and a round reads at once. */
export function listReturned(l: ListState, now: number): ListState {
  return {
    ...listLeft(l),
    readNow: true,
    failures: 0,
    error: null,
    lastTouchAt: now,
  };
}

/** How a person finds a row again after the list is redrawn: the id it is keyed by. */
export const rowKey = (s: ListedSession): string => s.id;

/**
 * The title of a row, to open its session with: kept for a session that is deleted while it is
 * open, whose record is gone by then. Null when the row has none.
 */
export function rowTitle(l: ListState | undefined, id: string): string | null {
  return l?.rows.find((r) => r.id === id)?.title?.trim() || null;
}
