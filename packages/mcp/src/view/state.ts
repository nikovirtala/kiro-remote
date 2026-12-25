/**
 * The state of the screen that follows one session, and what changes it.
 *
 * The state is one value. Every change is a function from a state and what
 * happened to the next state, so it is tested without a browser, and one
 * function (render.ts) draws it. A new part of the screen is a new field here and a
 * new piece of drawing there.
 *
 * Times are milliseconds from one clock, as `Date.now()` gives them.
 */

import { stopFor } from "./schedule.ts";
import type {
  Queued,
  Said,
  SessionRecord,
  SessionStatus,
  Step,
  Turn,
  ViewActivity,
} from "./wire.ts";

/** The most rows the page keeps. The oldest go first, and the page then says that earlier activity exists. */
export const ROW_LIMIT = 1000;
/** The most turns the page keeps. */
export const TURN_LIMIT = 200;

export type Row = Step | Said;

export type ReadKind = "activity" | "record";

export interface ViewState {
  sessionId: string;
  /** The title the opening call carried: shown only for a deleted session (SV-20). */
  openedTitle: string | null;

  /** The session's record from `kiro_get_session`: its title, repositories, links and waits. */
  record: SessionRecord | null;
  /** The title shown for a deleted session, kept from the record or the opening call. */
  deletedTitle: string | null;
  /** What the last answer of `kiro_view_activity` said about the session itself. */
  session: { status: SessionStatus; deleting: boolean } | null;
  rows: Row[];
  turns: Turn[];
  queue: { items: Queued[]; omitted: number };
  /** Where the next read starts. Null until the first answer. */
  cursor: number | null;
  /** The last answer said that there are later events to read. */
  more: boolean;
  /** Something came before what is shown. */
  earlier: boolean;

  /** The read under way, if any. Only one runs at a time. */
  reading: ReadKind | null;
  /** Read the activity at once: opened, back on screen, Refresh. */
  readNow: boolean;
  /** Read the record: a turn began or ended, or the page opened. */
  recordWanted: boolean;
  /** Read the record at once, whatever came before. */
  recordNow: boolean;
  /** The least time between two reads of the record. Longer after one failed. */
  recordGap: number;
  lastActivityEndAt: number | null;
  lastRecordAt: number | null;
  /** When an answer last came. */
  lastAnswerAt: number | null;
  /** When the activity last changed. */
  lastChangeAt: number;
  /** When the person last touched the card. */
  lastTouchAt: number;
  /** Reads of the activity that failed in a row. */
  failures: number;
  /** Why the last read failed, in words for the person. */
  error: string | null;
  /** The server said that the session is not the caller's, or does not exist. */
  notFound: boolean;
  /** The card is on screen, as the page can tell. */
  onScreen: boolean;
  /** The turns' ids and statuses at the last answer, to see a turn begin or end. */
  turnKey: string | null;
}

/** The state of a page that has just opened on a session. */
export function opened(sessionId: string, title: string | null, now: number): ViewState {
  return {
    sessionId,
    openedTitle: title,
    record: null,
    deletedTitle: null,
    session: null,
    rows: [],
    turns: [],
    queue: { items: [], omitted: 0 },
    cursor: null,
    more: false,
    earlier: false,
    reading: null,
    readNow: true,
    recordWanted: true,
    recordNow: true,
    recordGap: 3_000,
    lastActivityEndAt: null,
    lastRecordAt: null,
    lastAnswerAt: null,
    lastChangeAt: now,
    lastTouchAt: now,
    failures: 0,
    error: null,
    notFound: false,
    onScreen: true,
    turnKey: null,
  };
}

/** The opening call's result arrived after the page had begun: its title is kept for a deleted session. */
export function titled(s: ViewState, title: string | null): ViewState {
  return title === null || title === s.openedTitle ? s : { ...s, openedTitle: title };
}

/** A read has started. */
export function started(s: ViewState, kind: ReadKind): ViewState {
  return kind === "activity"
    ? { ...s, reading: kind, readNow: false }
    : { ...s, reading: kind, recordNow: false };
}

/** The ids of the turns the view shows as running: it asks for them again at each read. */
export function runningIds(s: ViewState): string[] {
  return s.turns
    .filter((t) => t.status === "running")
    .map((t) => t.id)
    .slice(0, 50);
}

function mergeRows(rows: Row[], incoming: Row[]): Row[] {
  const out = rows.slice();
  for (const row of incoming) {
    if (row.kind === "step") {
      // A step is sent again when it changes: it keeps its place and takes the new words.
      const at = out.findIndex((r) => r.kind === "step" && r.id === row.id);
      const had = out[at];
      if (at >= 0 && had?.kind === "step") {
        // An update says only what changed: an empty title or status, or no command, is "not said
        // here", and the page keeps what it has for the step.
        const command = row.command ?? had.command;
        out[at] = {
          ...row,
          title: row.title || had.title,
          status: row.status || had.status,
          ...(command !== undefined ? { command } : {}),
        };
      } else {
        out.push(row);
      }
      continue;
    }
    // Texts arrive in pieces, in order. Pieces that follow each other in one turn are one text.
    const last = out.at(-1);
    if (last?.kind === "said" && last.turnId === row.turnId) {
      out[out.length - 1] =
        last.cut || row.cut
          ? { kind: "said", turnId: row.turnId, text: last.text + row.text, cut: true }
          : { kind: "said", turnId: row.turnId, text: last.text + row.text };
    } else {
      out.push(row);
    }
  }
  return out;
}

function mergeTurns(turns: Turn[], incoming: Turn[]): Turn[] {
  const out = turns.slice();
  for (const turn of incoming) {
    const at = out.findIndex((t) => t.id === turn.id);
    if (at >= 0) {
      out[at] = turn;
    } else {
      out.push(turn);
    }
  }
  return out;
}

const turnKeyOf = (turns: Turn[]): string =>
  turns
    .map((t) => `${t.id}:${t.status}`)
    .sort()
    .join(",");

/** An answer of `kiro_view_activity` arrived. */
export function answered(s: ViewState, a: ViewActivity, now: number): ViewState {
  const base: ViewState = {
    ...s,
    reading: null,
    lastActivityEndAt: now,
    lastAnswerAt: now,
    failures: 0,
    error: null,
    notFound: false,
  };

  if (a.session.status === "deleted") {
    // A deleted session keeps nothing: no rows, no turns, no links. Only its title, which
    // the record or the opening call gave, and which is not a reading of anything else.
    const changed = s.session?.status !== "deleted";
    return {
      ...base,
      session: a.session,
      record: null,
      deletedTitle: s.record?.title ?? s.deletedTitle ?? s.openedTitle,
      rows: [],
      turns: [],
      queue: { items: [], omitted: 0 },
      cursor: a.nextCursor,
      more: false,
      earlier: false,
      recordWanted: false,
      recordNow: false,
      lastChangeAt: changed ? now : s.lastChangeAt,
    };
  }

  let rows = mergeRows(s.rows, a.rows);
  let trimmed = false;
  if (rows.length > ROW_LIMIT) {
    rows = rows.slice(rows.length - ROW_LIMIT);
    trimmed = true;
  }
  let turns = mergeTurns(s.turns, a.turns);
  if (turns.length > TURN_LIMIT) {
    turns = turns.slice(turns.length - TURN_LIMIT);
    trimmed = true;
  }
  const key = turnKeyOf(turns);
  const changed =
    a.rows.length > 0 ||
    s.session === null ||
    s.session.status !== a.session.status ||
    s.session.deleting !== a.session.deleting ||
    key !== s.turnKey ||
    JSON.stringify(a.queue) !== JSON.stringify(s.queue);
  // The first answer is not a change: the page is still at the time it opened.
  const firstAnswer = s.session === null;
  const turnMoved = s.turnKey !== null && key !== s.turnKey;

  return {
    ...base,
    session: a.session,
    rows,
    turns,
    queue: a.queue,
    cursor: a.nextCursor,
    more: a.more,
    earlier: s.earlier || a.earlier || trimmed,
    turnKey: key,
    recordWanted: s.recordWanted || turnMoved,
    lastChangeAt: changed && !firstAnswer ? now : s.lastChangeAt,
  };
}

/** The record of the session arrived, or the server said there is none (a deleted session's). */
export function recorded(s: ViewState, record: SessionRecord | null, now: number): ViewState {
  return {
    ...s,
    reading: null,
    record: record ?? s.record,
    lastRecordAt: now,
    recordWanted: false,
    recordNow: false,
    recordGap: 3_000,
  };
}

/** A read failed. A failed read of the activity counts toward the stop after two in a row. */
export function failed(
  s: ViewState,
  kind: ReadKind,
  message: string,
  notFound: boolean,
  now: number,
): ViewState {
  if (kind === "record") {
    // The record does not stop anything. A deleted session answers "not found" here, and the
    // activity says so itself. A failure otherwise is tried again at the slow pace.
    return {
      ...s,
      reading: null,
      lastRecordAt: now,
      recordWanted: !notFound,
      recordNow: false,
      recordGap: notFound ? 3_000 : 30_000,
    };
  }
  return {
    ...s,
    reading: null,
    lastActivityEndAt: now,
    failures: notFound ? s.failures : s.failures + 1,
    error: message,
    notFound,
    more: false,
  };
}

/** The card went on or off screen, as the page can tell. Coming back reads at once. */
export function screen(s: ViewState, onScreen: boolean, now: number): ViewState {
  if (onScreen === s.onScreen) {
    return s;
  }
  if (!onScreen) {
    return { ...s, onScreen };
  }
  // Back on screen counts as a touch: a card that stopped after an hour reads again.
  return {
    ...s,
    onScreen,
    readNow: true,
    recordNow: true,
    recordWanted: true,
    lastTouchAt: now,
  };
}

/** The person touched the card. A card that stopped for quiet reads again. */
export function touched(s: ViewState, now: number): ViewState {
  const resumes = stopFor(s, now)?.kind === "quiet";
  return { ...s, lastTouchAt: now, ...(resumes ? { readNow: true } : {}) };
}

/** The person chose Refresh: read both at once, and forget the failures. */
export function refreshed(s: ViewState, now: number): ViewState {
  return {
    ...s,
    readNow: true,
    recordNow: true,
    recordWanted: true,
    failures: 0,
    error: null,
    notFound: false,
    lastTouchAt: now,
  };
}

/** One turn and what it did, for drawing. A null turn holds rows that belong to none that is known. */
export interface TurnGroup {
  turn: Turn | null;
  rows: Row[];
}

/** The turns in the order they began, each with its rows. Rows of no known turn come first. */
export function turnGroups(s: ViewState): TurnGroup[] {
  const known = new Set(s.turns.map((t) => t.id));
  const byTurn = new Map<string, Row[]>();
  const orphans: Row[] = [];
  for (const row of s.rows) {
    if (row.turnId !== null && known.has(row.turnId)) {
      const list = byTurn.get(row.turnId) ?? [];
      list.push(row);
      byTurn.set(row.turnId, list);
    } else {
      orphans.push(row);
    }
  }
  const startOf = (t: Turn): number => {
    const ms = t.startedAt ? Date.parse(t.startedAt) : Number.NaN;
    return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY;
  };
  // Array.prototype.sort is stable, so turns with no start time stay in the order they arrived.
  const ordered = s.turns.slice().sort((a, b) => {
    const x = startOf(a);
    const y = startOf(b);
    return x === y ? 0 : x < y ? -1 : 1;
  });
  const groups: TurnGroup[] = ordered.map((turn) => ({ turn, rows: byTurn.get(turn.id) ?? [] }));
  return orphans.length > 0 ? [{ turn: null, rows: orphans }, ...groups] : groups;
}

/** The title to show: the record's, or for a deleted session the one kept. */
export function titleOf(s: ViewState): string {
  if (s.session?.status === "deleted") {
    return s.deletedTitle ?? "Kiro session";
  }
  return s.record?.title?.trim() || "Kiro session";
}

/** Prompts waiting in the queue or failed in it. A delivered one is a turn and shows as one. */
export function pendingPrompts(s: ViewState): Queued[] {
  return s.queue.items.filter((q) => q.status !== "delivered");
}
