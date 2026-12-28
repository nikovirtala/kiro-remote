/**
 * What the session view reads (docs/design/session-views.md, section 5.3): the rows of a session's
 * activity, the turns they belong to and how each was started, the prompts waiting in the queue,
 * the session's status and a cursor, in one bounded read.
 *
 * Reads behind one call (the numbers the view's polling rests on):
 *   - the session row (1 consistent read),
 *   - the events after the cursor, one query of at most {@link ACTIVITY_LIMITS}.events items, and
 *     none when `after` is already at the session's last event,
 *   - the session's queue (1 query, a page of it per 1 MB),
 *   - one read per turn that the answer can name (the active turn, the turns asked for, the turns
 *     of the events), and none for a turn that is on the queue (the queue read has it),
 *   - one S3 read for each event of a step or text whose payload was kept in S3 (over 64 KB), and
 *     none for a prompt: the start of a prompt kept in S3 is on its row (`promptHead`), and a row
 *     from before that costs one ranged read of 800 bytes.
 *
 * A turn's status and starter come from its record, or from the queue while it has none, never from
 * events: a refused cancel writes `turn.failed` while the turn goes on.
 */

import type { Principal } from "../auth/authenticate.ts";
import { authorize } from "../auth/authorize.ts";
import type { SessionStatus, TurnStatus } from "../domain.ts";
import type { Repository } from "../repo/repository.ts";
import { firstChars } from "../repo/text.ts";
import type { EventItem, QueuedPromptItem, SessionMetaItem } from "../repo/types.ts";
import { isDeleting } from "./deleting.ts";
import { SessionNotFoundError } from "./errors.ts";
import { untilGap } from "./event-gap.ts";
import { KEPT_WHEN_DELETED, queuedPromptTurnStatus, type ServiceDeps } from "./index.ts";

/** What one answer holds at most. The characters are counted as the answer is sent ({@link activityWireSize}). */
export const ACTIVITY_LIMITS = {
  events: 200,
  turns: 50,
  queue: 50,
  chars: 120_000,
  /** Of a step's command, of what a turn was asked, and of a step's title. */
  short: 200,
} as const;

/** The limits one read works to: {@link ACTIVITY_LIMITS}, smaller in tests. */
export type ActivityLimits = { [K in keyof typeof ACTIVITY_LIMITS]: number };

/**
 * A step, as the events read in this answer leave it. A step that started before the first of them
 * (its `tool.call` is in an earlier answer) is sent with what its later events say, and Kiro's
 * updates rarely repeat the title: an empty `title` or `status` means "not said here", and the view
 * keeps what it had for that id. A missing `command` means the same.
 */
export interface ViewStep {
  kind: "step";
  /** The tool call's id. */
  id: string;
  turnId: string | null;
  /** The first 200 characters of the title; empty when these events do not say it. */
  title: string;
  /** Kiro's word, such as "pending", "in_progress", "completed" or "failed"; empty when not said. */
  status: string;
  /** The first 200 characters of the command, if the step has one. */
  command?: string;
}

export interface ViewSaid {
  kind: "said";
  turnId: string | null;
  text: string;
  /** This text alone was over the limit and was cut. */
  cut?: true;
}

export interface ViewTurn {
  id: string;
  /** As the turn's record says (or the queue, while it has none). */
  status: TurnStatus;
  startedBy: "person" | "github";
  /** The first 200 characters of what it was asked. */
  asked: string;
  /** Why it failed. */
  reason: string | null;
  startedAt: string | null;
  endedAt: string | null;
}

export interface ViewQueued {
  turnId: string;
  status: "queued" | "delivered" | "failed";
  asked: string;
  reason: string | null;
  queuedAt: string;
}

/** The answer of {@link readActivity}: what the view shows of a session. */
export interface ViewActivity {
  /**
   * `deleting` is always there, `false` unless the session is being deleted (the mark is on it and
   * it is not `deleted`): the field the view has read from the start. The session answers of the
   * other reads leave it out instead of saying `false`. `deletedReason` is there for a `deleted`
   * session that was not a plain delete, as in the other reads: `unconfirmed` is the one the card
   * says something about.
   */
  session: {
    status: SessionStatus;
    deleting: boolean;
    deletedReason?: "external" | "unconfirmed";
  };
  rows: Array<ViewStep | ViewSaid>;
  turns: ViewTurn[];
  queue: { items: ViewQueued[]; omitted: number };
  /** Read from here next. */
  nextCursor: number;
  /** There are later events to read. */
  more: boolean;
  /** Events came before the first one read (a card opened without a cursor starts near the end). */
  earlier: boolean;
}

export interface ActivityArgs {
  /** The last event seq seen. Without it the answer starts 200 events before the session's last. */
  after?: number;
  /** Turns the view shows as running: each is in the answer with its record. */
  turns?: string[];
}

/** The size of an answer as it is sent: as `structuredContent`, and as JSON text inside a string. */
export function activityWireSize(answer: ViewActivity): number {
  const json = JSON.stringify(answer);
  return json.length + JSON.stringify(json).length;
}

/* ------------------------------ from the events ----------------------------- */

interface Derived {
  seq: number;
  turnId: string | null;
  step?: { id: string; title?: string; status?: string; command?: string };
  said?: string;
  /** A `turn.failed` event's reason, used only for a turn whose record failed without one. */
  failed?: string;
}

const RELEVANT = new Set(["message.chunk", "tool.call", "tool.update", "turn.failed"]);

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v !== "";

/**
 * What an event shows. The stored payload is the normalized event itself (cloud-session.ts
 * writeEvent):
 *   - `message.chunk`: `payload.content.text`.
 *   - `tool.call`: `payload.toolCallId`, `payload.title`, `payload.status`.
 *   - `tool.update`: `payload.toolCallId`, `payload.status` (empty when the update has none), and
 *     no title of its own: the title is in the raw update at `payload.payload.title` when Kiro
 *     sends one.
 *   - the command of either, in the raw update: `payload.payload.rawInput.command`.
 */
function derive(item: EventItem, payload: unknown): Derived | null {
  const base = { seq: item.seq, turnId: item.turnId };
  if (!isRec(payload)) {
    return null;
  }
  if (item.type === "turn.failed") {
    // The bridge's own failures say why in `payload.payload`: `error` (kas-engine) or `reason`
    // (a prompt that failed in the queue).
    const inner = isRec(payload.payload) ? payload.payload : {};
    const why = nonEmpty(inner.reason) ? inner.reason : nonEmpty(inner.error) ? inner.error : null;
    return why === null ? null : { ...base, failed: firstChars(why, ACTIVITY_LIMITS.short) };
  }
  if (item.type === "message.chunk") {
    const content = payload.content;
    const text = isRec(content) && typeof content.text === "string" ? content.text : "";
    return text === "" ? null : { ...base, said: text };
  }
  const id = payload.toolCallId;
  if (!nonEmpty(id)) {
    return null;
  }
  const raw = isRec(payload.payload) ? payload.payload : {};
  const rawInput = isRec(raw.rawInput) ? raw.rawInput : {};
  const title = nonEmpty(payload.title)
    ? payload.title
    : nonEmpty(raw.title)
      ? raw.title
      : undefined;
  const status = nonEmpty(payload.status) ? payload.status : undefined;
  const command = nonEmpty(rawInput.command) ? rawInput.command : undefined;
  return {
    ...base,
    step: {
      id,
      ...(title !== undefined ? { title: firstChars(title, ACTIVITY_LIMITS.short) } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(command !== undefined ? { command: firstChars(command, ACTIVITY_LIMITS.short) } : {}),
    },
  };
}

/** The rows of the first events: a step once, as it stands at the last of them; a text per chunk. */
function rowsOf(derived: readonly Derived[]): Array<ViewStep | ViewSaid> {
  const rows: Array<ViewStep | ViewSaid> = [];
  const steps = new Map<string, ViewStep>();
  for (const ev of derived) {
    if (ev.said !== undefined) {
      rows.push({ kind: "said", turnId: ev.turnId, text: ev.said });
      continue;
    }
    if (!ev.step) {
      continue;
    }
    const known = steps.get(ev.step.id);
    if (!known) {
      const row: ViewStep = {
        kind: "step",
        id: ev.step.id,
        turnId: ev.turnId,
        title: ev.step.title ?? "",
        status: ev.step.status ?? "",
        ...(ev.step.command !== undefined ? { command: ev.step.command } : {}),
      };
      steps.set(ev.step.id, row);
      rows.push(row);
      continue;
    }
    if (ev.step.title !== undefined) known.title = ev.step.title;
    if (ev.step.status !== undefined) known.status = ev.step.status;
    if (ev.step.command !== undefined) known.command = ev.step.command;
    if (known.turnId === null) known.turnId = ev.turnId;
  }
  return rows;
}

/** `text` cut to `max` UTF-16 units, without half a surrogate pair. */
function cutAt(text: string, max: number): string {
  const end = max > 0 && /[\uD800-\uDBFF]/.test(text[max - 1] ?? "") ? max - 1 : max;
  return text.slice(0, end);
}

/* --------------------------------- the read --------------------------------- */

function turnFromQueue(q: QueuedPromptItem, asked: string): ViewTurn {
  const status = queuedPromptTurnStatus(q);
  return {
    id: q.id,
    status,
    startedBy: "person",
    asked,
    reason: status === "failed" ? q.failReason : null,
    startedAt: null,
    endedAt: q.failedAt,
  };
}

const REASONED: ReadonlySet<TurnStatus> = new Set(["failed", "refused", "cancelled"]);

/** Everything {@link readActivity} has read, before it decides what fits. */
interface Gathered {
  session: SessionMetaItem;
  derived: Derived[];
  /** The cursor the read started from. */
  startAfter: number;
  /** The events were not all read. */
  tailMore: boolean;
  earlier: boolean;
  /** Turn ids the answer lists whatever the events say: the active turn, then those asked for. */
  priority: string[];
  /** The turn ids each event names, in order (events past the 50th distinct turn are cut). */
  eventTurns: Array<string | null>;
  turnsById: Map<string, ViewTurn>;
  queue: ViewQueued[];
}

/** Who may read what the view shows: the owner, of a session that is not deleted or is. */
async function ownSession(
  repo: Repository,
  principal: Principal,
  sessionId: string,
): Promise<SessionMetaItem> {
  const session = await repo.getSession(sessionId);
  // A session that is missing and one of another login are the same answer.
  if (!session || session.createdBy !== principal.sub) {
    throw new SessionNotFoundError(sessionId);
  }
  return session;
}

/** The open prompts and the latest failed ones, up to the limit, oldest first, and how many there were. */
function chooseQueued(
  all: QueuedPromptItem[],
  max: number,
): { chosen: QueuedPromptItem[]; total: number } {
  const waiting = all.filter((q) => q.status !== "started");
  if (waiting.length <= max) {
    return { chosen: waiting, total: waiting.length };
  }
  const open = waiting.filter((q) => q.status !== "failed").slice(0, max);
  const failed = waiting.filter((q) => q.status === "failed");
  const room = max - open.length;
  const chosen = new Set([...open, ...failed.slice(Math.max(failed.length - room, 0))]);
  return { chosen: waiting.filter((q) => chosen.has(q)), total: waiting.length };
}

/**
 * Read what the view shows of a session. Not found for a session that is missing and for one of
 * another login, the same error for both. The owner of a deleted session gets its status and the
 * turns it asked for as the deletion left them, and no rows (its events are not shown once the
 * session is gone, as {@link getTurnState} already treats its answers).
 */
export async function readActivity(
  deps: ServiceDeps,
  principal: Principal,
  sessionId: string,
  args: ActivityArgs = {},
  limits: ActivityLimits = ACTIVITY_LIMITS,
): Promise<ViewActivity> {
  authorize(principal, "read");
  const repo = deps.repo;
  const session = await ownSession(repo, principal, sessionId);
  const deleted = session.status === "deleted";
  const asked = [...new Set(args.turns ?? [])];
  const priority = [
    ...new Set([...(deleted || !session.activeTurnId ? [] : [session.activeTurnId]), ...asked]),
    // One place is always left for a turn the events name, so a page moves on by at least one event.
  ].slice(0, limits.turns - 1);

  // Without a cursor the answer starts 200 events before the last. A cursor at (or past) the last
  // event has nothing to read, and costs no query.
  const startAfter = deleted
    ? (args.after ?? session.eventSeq)
    : (args.after ?? Math.max(0, session.eventSeq - limits.events));
  const noEvents = deleted || startAfter >= session.eventSeq;
  const [page, queued] = await Promise.all([
    noEvents
      ? { items: [] as EventItem[], more: false }
      : repo.queryEventsPage(sessionId, startAfter, limits.events),
    repo.listQueuedPrompts(sessionId),
  ]);
  // A card opened without a cursor starts near the end: a gap before its first event is not its
  // business. Otherwise the event right after the cursor comes first.
  const { items, waiting } = untilGap(
    page.items,
    args.after === undefined ? null : startAfter + 1,
    deps.now?.() ?? Date.now(),
  );

  // The turns the events name, in order, at most 50 distinct (an event past that is cut off).
  const wanted = new Set(priority);
  const eventTurns: Array<string | null> = [];
  let distinct = priority.length;
  for (const item of items) {
    const id = item.turnId;
    if (id !== null && !wanted.has(id)) {
      if (distinct >= limits.turns) {
        break;
      }
      wanted.add(id);
      distinct++;
    }
    eventTurns.push(id);
  }
  const usable = items.slice(0, eventTurns.length);

  const waitingById = new Map(queued.filter((q) => q.status !== "started").map((q) => [q.id, q]));
  const turnsById = new Map<string, ViewTurn>();
  await Promise.all(
    [...wanted].map(async (id) => {
      const record = await repo.getTurnHead(sessionId, id);
      if (record) {
        turnsById.set(id, {
          id,
          status: record.status,
          startedBy: record.trigger?.source === "github" ? "github" : "person",
          asked: record.asked,
          reason: REASONED.has(record.status) ? record.stopReason : null,
          startedAt: record.startedAt,
          endedAt: record.endedAt,
        });
        return;
      }
      const q = waitingById.get(id);
      if (q) {
        turnsById.set(id, turnFromQueue(q, await repo.promptStart(q)));
      }
    }),
  );
  if (deleted) {
    // What the deletion left of a turn the view still shows: only an ended one keeps what it says.
    for (const [id, turn] of turnsById) {
      if (!KEPT_WHEN_DELETED.has(turn.status)) {
        turnsById.set(id, { ...turn, status: "failed", reason: "session_deleted" });
      }
    }
  }

  // Only what the answer is going to show is read from S3.
  const derived = (
    await Promise.all(
      usable.map(async (item) =>
        RELEVANT.has(item.type) ? derive(item, await repo.resolveEventPayload(item.payload)) : null,
      ),
    )
  ).filter((d): d is Derived => d !== null);

  // A failed record without a reason takes the one its turn.failed event gave, if read here. Its
  // status stays the record's: a refused cancel's turn.failed names a turn that goes on running.
  for (const d of derived) {
    const turn = d.failed !== undefined && d.turnId !== null ? turnsById.get(d.turnId) : undefined;
    if (turn && turn.status === "failed" && turn.reason === null) {
      turnsById.set(turn.id, { ...turn, reason: d.failed ?? null });
    }
  }

  const { chosen, total } = chooseQueued(queued, limits.queue);
  const queue: ViewQueued[] = await Promise.all(
    chosen.map(async (q) => ({
      turnId: q.id,
      status: q.status as ViewQueued["status"],
      asked: await repo.promptStart(q),
      reason: q.status === "failed" ? q.failReason : null,
      queuedAt: q.queuedAt,
    })),
  );

  const cutShort = usable.length < items.length;
  const gathered: Gathered = {
    session,
    derived,
    startAfter,
    // `more` is for events that can be read now, not for those behind a gap that may still close.
    tailMore:
      cutShort ||
      (!waiting &&
        usable.length > 0 &&
        (usable[usable.length - 1] as EventItem).seq < session.eventSeq &&
        (page.more || items.length >= limits.events)),
    earlier: !deleted && args.after === undefined && startAfter > 0,
    priority,
    eventTurns,
    turnsById,
    queue,
  };
  return fit(gathered, usable, total, limits);
}

/**
 * What the turns of one answer may take of the limit: the rest is for rows. Past it, the texts of
 * the turns (what each was asked, why it failed) are cut to their first characters, the same
 * length for all, which is still the start of what the record says. Without it, 50 turns whose
 * texts are control characters (six characters each in JSON, twice on the wire) pass the limit
 * by themselves, and no number of events fewer than none brings the answer under it.
 */
function shortenTurnTexts(g: Gathered, limits: ActivityLimits): void {
  const budget = limits.chars / 2;
  const size = (turns: ViewTurn[]): number => {
    const json = JSON.stringify(turns);
    return json.length + JSON.stringify(json).length;
  };
  const all = [...g.turnsById.values()];
  if (size(all) <= budget) {
    return;
  }
  const cut = (len: number): ViewTurn[] =>
    all.map((t) => ({
      ...t,
      asked: cutAt(t.asked, len),
      reason: t.reason === null ? null : cutAt(t.reason, len),
    }));
  let lo = 0;
  let hi = limits.short;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (size(cut(mid)) <= budget) lo = mid;
    else hi = mid - 1;
  }
  for (const t of cut(lo)) {
    g.turnsById.set(t.id, t);
  }
}

/** Choose how much of what was read goes into the answer, so that no limit is passed. */
function fit(
  g: Gathered,
  events: readonly EventItem[],
  queueTotal: number,
  limits: ActivityLimits,
): ViewActivity {
  const n = events.length;
  shortenTurnTexts(g, limits);
  const seqAt = (k: number): number => (k > 0 ? (events[k - 1] as EventItem).seq : g.startAfter);

  const build = (
    k: number,
    queued: number,
    cut?: { index: number; text: string },
  ): ViewActivity => {
    const upTo = seqAt(k);
    const shown = g.derived.filter((d) => d.seq <= upTo);
    const rows = rowsOf(shown);
    if (cut) {
      const row = rows.filter((r): r is ViewSaid => r.kind === "said")[cut.index];
      if (row) {
        row.text = cut.text;
        row.cut = true;
      }
    }
    const ids = [
      ...new Set([
        ...g.priority,
        ...g.eventTurns.slice(0, k).filter((t): t is string => t !== null),
      ]),
    ];
    const turns = ids.flatMap((id) => g.turnsById.get(id) ?? []);
    return {
      session: {
        status: g.session.status,
        deleting: isDeleting(g.session),
        ...(g.session.status === "deleted" && g.session.deletedReason
          ? { deletedReason: g.session.deletedReason }
          : {}),
      },
      rows: g.session.status === "deleted" ? [] : rows,
      turns,
      queue: { items: g.queue.slice(0, queued), omitted: queueTotal - queued },
      nextCursor: upTo,
      more: k < n || (k === n && g.tailMore),
      earlier: g.earlier,
    };
  };
  const fits = (a: ViewActivity): boolean =>
    a.turns.length <= limits.turns && activityWireSize(a) <= limits.chars;

  // Events first, the queue last: the largest page whose rows and turns fit with no queue at all.
  let k = n;
  if (!fits(build(n, 0))) {
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (fits(build(mid, 0))) lo = mid;
      else hi = mid - 1;
    }
    k = Math.min(n, Math.max(lo, 1));
    // A page can fit at a smaller count than the search found when sizes do not grow evenly.
    while (k > 1 && !fits(build(k, 0))) k--;
  }
  let answer = build(k, 0);

  // One text that is over the limit by itself: cut it, and say so.
  if (!fits(answer)) {
    const saids = answer.rows.filter((r): r is ViewSaid => r.kind === "said");
    const last = saids.length - 1;
    const text = (saids[last] as ViewSaid | undefined)?.text ?? "";
    let lo = 0;
    let hi = text.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (fits(build(k, 0, { index: last, text: cutAt(text, mid) }))) lo = mid;
      else hi = mid - 1;
    }
    answer = build(k, 0, { index: last, text: cutAt(text, lo) });
  }

  // Then as many queued prompts as the rest leaves room for, oldest first.
  let lo = 0;
  let hi = g.queue.length;
  const base = answer;
  const withQueue = (q: number): ViewActivity => ({
    ...base,
    queue: { items: g.queue.slice(0, q), omitted: queueTotal - q },
  });
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(withQueue(mid))) lo = mid;
    else hi = mid - 1;
  }
  return withQueue(lo);
}
