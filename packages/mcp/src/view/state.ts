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

import {
  type ActionsState,
  type ClickWords,
  createState,
  followUpWords,
  offered,
  isBusy as sendIsBusy,
} from "./actions/index.ts";
import { reasonWords } from "./format.ts";
import { stopFor } from "./schedule.ts";
import type {
  Queued,
  Said,
  SessionRecord,
  SessionStatus,
  Step,
  Turn,
  TurnStatus,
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
  session: {
    status: SessionStatus;
    deleting: boolean;
    deletedReason?: "external" | "unconfirmed";
  } | null;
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
  /** How many times something has asked for a read of the record (a call, Refresh, back on screen). */
  recordAsk: number;
  /**
   * What `recordAsk` was when the record read that is out began, or null when none is out. An
   * answer or a failure of a read that began before the last request does not clear the request:
   * that read cannot show what the request is about.
   */
  recordReadAsk: number | null;
  /** The least time between two reads of the record. Longer after one failed. */
  recordGap: number;
  lastActivityEndAt: number | null;
  lastRecordAt: number | null;
  /** When the last read of the record began. */
  lastRecordStartAt: number | null;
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

  /** When the page opened on this session. */
  openedAt: number;
  /** When an answer last carried rows. Null until one has. */
  lastRowAt: number | null;
  /**
   * When the card last saw a turn begin to run: a turn it had not seen running before. On the
   * page's own clock, so a server whose clock differs does not make a new turn look old.
   */
  lastStartSeenAt: number | null;
  /** When the read under way began. Null when none is under way. */
  readSince: number | null;
  /**
   * Prompts that were seen failed in the queue, kept for as long as the page lives: the queue's
   * answer is bounded and a failed prompt leaves it, and what it was asked and why it did not run
   * stay on the card.
   */
  kept: Queued[];
  /** In the last answer, prompts that came as turns and not as queue items: they are not in `queue.omitted`'s count of what is left out. */
  shownAsTurns: number;
  /**
   * What the person has done in this session and what became of it: follow-ups that were sent
   * (`actions/`). The runner of the actions holds it and the follower copies it here after each
   * change, so that one value says everything the screen draws.
   */
  actions: ActionsState;
}

/** The state of a page that has just opened on a session. */
export function opened(
  sessionId: string,
  title: string | null,
  now: number,
  actions: ActionsState = createState(sessionId),
): ViewState {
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
    recordAsk: 0,
    recordReadAsk: null,
    recordGap: 3_000,
    lastActivityEndAt: null,
    lastRecordAt: null,
    lastRecordStartAt: null,
    lastAnswerAt: null,
    lastChangeAt: now,
    lastTouchAt: now,
    failures: 0,
    error: null,
    notFound: false,
    onScreen: true,
    turnKey: null,
    openedAt: now,
    lastRowAt: null,
    lastStartSeenAt: null,
    readSince: null,
    kept: [],
    shownAsTurns: 0,
    actions,
  };
}

/** The opening call's result arrived after the page had begun: its title is kept for a deleted session. */
export function titled(s: ViewState, title: string | null): ViewState {
  return title === null || title === s.openedTitle ? s : { ...s, openedTitle: title };
}

/** A read has started. `now` lets the screen say that a read takes long. */
export function started(s: ViewState, kind: ReadKind, now: number | null = null): ViewState {
  return kind === "activity"
    ? { ...s, reading: kind, readNow: false, readSince: now }
    : {
        ...s,
        reading: kind,
        recordNow: false,
        recordReadAsk: s.recordAsk,
        readSince: now,
        lastRecordStartAt: now,
      };
}

/** Whether something asked for the record after the read that is out began. */
const askedSince = (s: ViewState): boolean =>
  s.recordReadAsk !== null && s.recordAsk > s.recordReadAsk;

/** The ids of the turns the view shows as running: it asks for them again at each read. */
export function runningIds(s: ViewState): string[] {
  return s.turns
    .filter((t) => t.status === "running")
    .map((t) => t.id)
    .slice(0, 50);
}

/** How many turn ids a read may ask for: the server takes 50 and keeps a place for one that the events name. */
export const ASKED_LIMIT = 49;

/**
 * The turns a read asks for by id: those of follow-ups that were accepted and whose turn has not
 * been seen to start, so that a turn that began and ended while the card was away, or long ago,
 * still says how it went; then the turns shown as running. At most {@link ASKED_LIMIT}.
 */
export function askedIds(s: ViewState): string[] {
  const waiting = s.actions.clicks.flatMap((c) =>
    c.action === "send" && c.stage === "accepted" && c.followUp === "waiting" && c.turnId !== null
      ? [c.turnId]
      : [],
  );
  return [...new Set([...waiting, ...runningIds(s)])].slice(0, ASKED_LIMIT);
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
    readSince: null,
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
      kept: [],
      shownAsTurns: 0,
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
  const wasRunning = new Set(s.turns.filter((t) => t.status === "running").map((t) => t.id));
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
    kept: keepFailed(s.kept, a.queue.items),
    shownAsTurns: queueTurnsOutsideQueue(a),
    lastRowAt: a.rows.length > 0 ? now : s.lastRowAt,
    lastStartSeenAt: turns.some((t) => t.status === "running" && !wasRunning.has(t.id))
      ? now
      : s.lastStartSeenAt,
    recordWanted: s.recordWanted || turnMoved,
    lastChangeAt: changed && !firstAnswer ? now : s.lastChangeAt,
  };
}

/** The record of the session arrived, or the server said there is none (a deleted session's). */
export function recorded(s: ViewState, record: SessionRecord | null, now: number): ViewState {
  // A read that began before the last request cannot show what the request is about: the request
  // stays, and the record is read again at once.
  const again = askedSince(s);
  return {
    ...s,
    reading: null,
    readSince: null,
    recordReadAsk: null,
    record: record ?? s.record,
    lastRecordAt: now,
    recordWanted: again,
    recordNow: again,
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
    // A request made since the failed read began is not made late by the failure: it is read at once.
    const again = !notFound && askedSince(s);
    return {
      ...s,
      reading: null,
      readSince: null,
      recordReadAsk: null,
      lastRecordAt: now,
      recordWanted: !notFound,
      recordNow: again,
      recordGap: notFound ? 3_000 : again ? 3_000 : 30_000,
    };
  }
  return {
    ...s,
    reading: null,
    readSince: null,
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
    recordAsk: s.recordAsk + 1,
    recordWanted: true,
    lastTouchAt: now,
  };
}

/** The person touched the card. A card that stopped for quiet reads again. */
export function touched(s: ViewState, now: number): ViewState {
  const resumes = stopFor(s, now)?.kind === "quiet";
  return { ...s, lastTouchAt: now, ...(resumes ? { readNow: true } : {}) };
}

/**
 * The person sent something, or it was accepted: read the activity and the record at once
 * (SV-45). It counts as Refresh does: the failures are forgotten, so that a card that stopped
 * after two failed reads reads again. Failed reads are the ordinary company of a lost answer.
 */
export function acted(s: ViewState, now: number): ViewState {
  return {
    ...s,
    readNow: true,
    recordNow: true,
    recordAsk: s.recordAsk + 1,
    recordWanted: true,
    failures: 0,
    error: null,
    lastTouchAt: now,
  };
}

/** The person chose Refresh: read both at once, and forget the failures. */
export function refreshed(s: ViewState, now: number): ViewState {
  return {
    ...s,
    readNow: true,
    recordNow: true,
    recordAsk: s.recordAsk + 1,
    recordWanted: true,
    failures: 0,
    error: null,
    notFound: false,
    lastTouchAt: now,
  };
}

/**
 * A prompt or a turn, as the card shows it: one entry per turn id, from the moment the prompt
 * is queued until its turn has ended. Its place on the card does not change when its state does.
 */
export type EntryStatus = TurnStatus | "starting";

export interface Entry {
  id: string;
  /**
   * `starting` is a prompt that was claimed and whose turn has no record yet; the others are the
   * turn's own words, or the queue's while the turn has no record (`queued`, `failed`).
   */
  status: EntryStatus;
  /** Who says: the turn's record, or the queue while the turn has none (SV-14). */
  source: "record" | "queue";
  startedBy: "person" | "github";
  asked: string;
  reason: string | null;
  startedAt: string | null;
  endedAt: string | null;
  /** When the prompt was queued, if the card has seen it in the queue. */
  queuedAt: string | null;
  rows: Row[];
  /**
   * The follow-up that this entry is, when the person sent it from this card and its turn has
   * not started: its full text, how it stands and what is offered. It is the entry of the turn
   * once a read shows the turn, and one entry of its own before.
   */
  follow: Follow | null;
  /** A follow-up that no read shows yet: the entry is the card's own and the queue knows nothing of it. */
  local?: true;
}

/** A follow-up on the card, as the log shows it (SV-34, SV-46). */
export interface Follow {
  clickId: string;
  /** The text exactly as it was typed. */
  text: string;
  words: ClickWords;
  /** It failed in the queue: its words say so, and replace the entry's own ending. */
  failed: boolean;
}

/**
 * Whether a turn of the answer is the queue's own account of a prompt and not a turn record. The
 * server builds it from the queue while a turn has no record (a prompt that waits, or failed in the
 * queue), and a record has always started.
 */
const isQueueTurn = (t: Turn): boolean =>
  t.startedAt === null && (t.status === "queued" || t.status === "failed");

const timeOf = (iso: string | null): number | null => {
  const ms = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(ms) ? ms : null;
};

/** Failed prompts of the queue's answer added to those kept, newest wins, at most {@link TURN_LIMIT}. */
function keepFailed(kept: Queued[], items: Queued[]): Queued[] {
  const failed = items.filter((q) => q.status === "failed");
  if (failed.length === 0) {
    return kept;
  }
  const ids = new Set(failed.map((q) => q.turnId));
  const out = [...kept.filter((q) => !ids.has(q.turnId)), ...failed];
  return out.length > TURN_LIMIT ? out.slice(out.length - TURN_LIMIT) : out;
}

/** Prompts that the answer lists as turns of the queue and not as items of it. */
function queueTurnsOutsideQueue(a: ViewActivity): number {
  const inQueue = new Set(a.queue.items.map((q) => q.turnId));
  return a.turns.filter((t) => isQueueTurn(t) && !inQueue.has(t.id)).length;
}

/** The turn record's account of a prompt or turn, with what the queue adds. */
function fromRecord(t: Turn, q: Queued | undefined, rows: Row[]): Entry {
  return {
    id: t.id,
    status: t.status,
    source: "record",
    startedBy: t.startedBy,
    asked: t.asked || q?.asked || "",
    reason: t.reason,
    startedAt: t.startedAt,
    endedAt: t.endedAt,
    queuedAt: q?.queuedAt ?? null,
    rows,
    follow: null,
  };
}

/** The queue's account of a prompt that has no turn record: waiting, starting or failed. */
function fromQueue(q: Queued, t: Turn | undefined, rows: Row[]): Entry {
  const failed = q.status === "failed";
  return {
    id: q.turnId,
    status: q.status === "delivered" ? "starting" : q.status,
    source: "queue",
    startedBy: "person",
    asked: q.asked || t?.asked || "",
    reason: failed ? (q.reason ?? t?.reason ?? null) : null,
    startedAt: null,
    endedAt: failed ? (t?.endedAt ?? null) : null,
    queuedAt: q.queuedAt || null,
    rows,
    follow: null,
  };
}

/**
 * A prompt that only a turn of the answer tells of: its queue item was left out of the answer for
 * size, or has gone.
 */
function fromQueueTurn(t: Turn, rows: Row[]): Entry {
  return {
    id: t.id,
    status: t.status === "failed" ? "failed" : "queued",
    source: "queue",
    startedBy: t.startedBy,
    asked: t.asked,
    reason: t.reason,
    startedAt: null,
    endedAt: t.endedAt,
    queuedAt: null,
    rows,
    follow: null,
  };
}

const isWaiting = (e: Entry): boolean => e.status === "queued" || e.status === "starting";

/**
 * Put entries in the order they belong in. Those that began or ended come by the time they began;
 * one that never began (it failed in the queue) by the time it was queued, or the time it failed
 * when the card never saw it queued; one with no time at all stays by the entry before it, which
 * is where its events came. Those that wait come last, oldest first.
 */
function placed(entries: Entry[]): Entry[] {
  const keyed = (list: Entry[], at: (e: Entry) => number | null): Entry[] => {
    let before = Number.NEGATIVE_INFINITY;
    const withKey = list.map((entry, index) => {
      const key = at(entry) ?? before;
      before = key;
      return { entry, key, index };
    });
    // Array.prototype.sort is stable, so equal keys keep the order they came in.
    return withKey.sort((a, b) => a.key - b.key || a.index - b.index).map((k) => k.entry);
  };
  const settled = keyed(
    entries.filter((e) => !isWaiting(e)),
    (e) =>
      e.source === "record"
        ? (timeOf(e.startedAt) ?? timeOf(e.queuedAt) ?? timeOf(e.endedAt))
        : (timeOf(e.queuedAt) ?? timeOf(e.endedAt)),
  );
  const waiting = keyed(entries.filter(isWaiting), (e) => timeOf(e.queuedAt));
  return [...settled, ...waiting];
}

/** What the card draws of the activity. */
export interface Card {
  /** Rows that belong to no turn that is known, shown first. */
  orphans: Row[];
  entries: Entry[];
  /** Queued prompts that the answer left out and the card does not show as entries. */
  omitted: number;
}

/**
 * The card: each prompt or turn once, by turn id. The turn's record says what it says once there
 * is one. Until then the queue does: waiting, starting (claimed, no turn yet) or failed. A prompt
 * that failed is kept after the queue's answer stops listing it.
 */
export function cardOf(s: ViewState): Card {
  const records = new Map<string, Turn>();
  const fromQueueTurns = new Map<string, Turn>();
  const order: string[] = [];
  const seen = new Set<string>();
  const see = (id: string): void => {
    if (!seen.has(id)) {
      seen.add(id);
      order.push(id);
    }
  };
  for (const t of s.turns) {
    see(t.id);
    (isQueueTurn(t) ? fromQueueTurns : records).set(t.id, t);
  }
  const current = new Map(s.queue.items.map((q) => [q.turnId, q]));
  for (const q of s.queue.items) {
    see(q.turnId);
  }
  const kept = new Map(s.kept.map((q) => [q.turnId, q]));
  for (const q of s.kept) {
    see(q.turnId);
  }

  const byTurn = new Map<string, Row[]>();
  const orphans: Row[] = [];
  for (const row of s.rows) {
    if (row.turnId !== null && seen.has(row.turnId)) {
      const list = byTurn.get(row.turnId) ?? [];
      list.push(row);
      byTurn.set(row.turnId, list);
    } else {
      orphans.push(row);
    }
  }

  const entries: Entry[] = [];
  for (const id of order) {
    const rows = byTurn.get(id) ?? [];
    const record = records.get(id);
    const item = current.get(id) ?? kept.get(id);
    const turn = fromQueueTurns.get(id);
    if (record) {
      entries.push(fromRecord(record, item, rows));
    } else if (item) {
      entries.push(fromQueue(item, turn, rows));
    } else if (turn) {
      entries.push(fromQueueTurn(turn, rows));
    }
  }
  return {
    orphans,
    entries: withFollowUps(s, placed(entries)),
    omitted: Math.max(0, s.queue.omitted - s.shownAsTurns),
  };
}

/**
 * The follow-ups that the person sent from this card and whose turns have not started. One that a
 * read shows is that turn's entry and gets its text and words (so a prompt is never there twice);
 * one that no read shows yet is an entry of its own, after the rest, where a prompt that waits goes.
 */
function withFollowUps(s: ViewState, entries: Entry[]): Entry[] {
  const canSend = offered(s.actions).followUp;
  // Another follow-up that is still out holds Send again: it would be refused, and the text lost.
  const otherOut = sendIsBusy(s.actions, "send");
  const own: Entry[] = [];
  for (const c of s.actions.clicks) {
    if (c.action !== "send" || c.text === null) {
      continue;
    }
    const failed = c.stage === "accepted" && c.followUp === "failed";
    const words = followUpWords(c, failed ? reasonWords(c.reason) : undefined, canSend, otherOut);
    if (words === null) {
      continue;
    }
    const follow: Follow = { clickId: c.id, text: c.text, words, failed };
    const shown = c.turnId === null ? undefined : entries.find((e) => e.id === c.turnId);
    if (shown) {
      shown.follow = follow;
      continue;
    }
    own.push({
      id: `click:${c.id}`,
      status: "queued",
      source: "queue",
      startedBy: "person",
      asked: c.text,
      reason: null,
      startedAt: null,
      endedAt: null,
      queuedAt: null,
      rows: [],
      follow,
      local: true,
    });
  }
  return [...entries, ...own];
}

/** The title to show: the record's, or for a deleted session the one kept. */
export function titleOf(s: ViewState): string {
  if (s.session?.status === "deleted") {
    return s.deletedTitle ?? "Kiro session";
  }
  return s.record?.title?.trim() || "Kiro session";
}
