/**
 * The sessions that the fixture server answers for, and the way a test changes them
 * while a page follows one. It is the server's side of design section 5.3 in a few
 * lines: rows with a cursor, turns, a queue, and the three answers about a deleted
 * session (the activity says "deleted", the record says "not found").
 *
 * It exists only for the tests of the page, and nothing here is the real server.
 */

import type { Queued, Said, SessionStatus, Step, Turn, ViewActivity } from "../../src/view/wire.ts";

interface Event {
  seq: number;
  row?: Step | Said;
  turnStarted?: string;
}

export interface FixtureSession {
  id: string;
  title: string | null;
  repos: string[];
  status: SessionStatus;
  deleting: boolean;
  /** The caller does not own it: every read says "not found". */
  stranger: boolean;
  links: Array<{ repo: string; number: number; prState: string }>;
  waits: Array<{ repo: string; number: number }>;
  queue: Queued[];
  turns: Turn[];
  events: Event[];
  /** What the opening call's result carries, when it is not the record. */
  showTitle?: string | null;
}

/** One line of the fixture's list of sessions: what `kiro_list_sessions` says about a session. */
export interface ListedFixture {
  id: string;
  title: string | null;
  repos: string[];
  status: string;
  /** An ISO time, from the real clock: the page counts ages from the real one. */
  updatedAt: string;
}

export class NotFound extends Error {
  constructor() {
    super("Session not found");
  }
}

/** The most events one answer covers (SV-11). */
export const EVENT_LIMIT = 200;

export class World {
  readonly sessions = new Map<string, FixtureSession>();
  /** What `kiro_list_sessions` lists. Apart from `sessions`, which the other tools answer for. */
  readonly listing: ListedFixture[] = [];
  /** What `kiro_show_sessions` answers without a session id, when a test wants it to differ from the list. */
  showListing: ListedFixture[] | undefined;
  /** From the real clock: the page counts a turn's age from its start against its own clock. */
  private clock = Date.now();
  /** The prompts that `kiro_send_prompt` took, in order, with the text exactly as it arrived. */
  readonly prompts: Array<{ sessionId: string; prompt: string; key: string; turnId: string }> = [];
  private readonly answers = new Map<string, { turn: { id: string; status: string } }>();

  /** The time of the world: each call moves it on, so turns have starts and ends. */
  tick(seconds = 1): string {
    // Never behind the real clock, which the page counts from: a turn begun now is begun now.
    this.clock = Math.max(this.clock + seconds * 1000, Date.now());
    return new Date(this.clock).toISOString();
  }

  add(id: string, over: Partial<FixtureSession> = {}): FixtureSession {
    const session: FixtureSession = {
      id,
      title: `Session ${id}`,
      repos: ["me/tool"],
      status: "idle",
      deleting: false,
      stranger: false,
      links: [],
      waits: [],
      queue: [],
      turns: [],
      events: [],
      ...over,
    };
    this.sessions.set(id, session);
    return session;
  }

  /** Add a session to the list, `minutesAgo` minutes after its last write. */
  listAdd(id: string, minutesAgo: number, over: Partial<ListedFixture> = {}): ListedFixture {
    const entry: ListedFixture = {
      id,
      title: `Session ${id}`,
      repos: ["me/tool"],
      status: "idle",
      updatedAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
      ...over,
    };
    this.listing.push(entry);
    return entry;
  }

  /** A write to a listed session: it is the newest now. */
  listTouch(id: string, over: Partial<ListedFixture> = {}): void {
    const entry = this.listing.find((e) => e.id === id);
    if (!entry) {
      throw new Error(`The fixture's list has no session ${id}`);
    }
    Object.assign(entry, { updatedAt: new Date().toISOString() }, over);
  }

  /** A delete is a write too, so a deleted session is listed at the top, as "deleted". */
  listDelete(id: string): void {
    this.listTouch(id, { status: "deleted" });
  }

  /**
   * One page of the list as the table's index gives it: newest write first, ties by id, and a
   * cursor that is a place in that order (the last item's key), not a count.
   */
  list(limit: number, cursor: string | undefined, from = this.listing): object {
    const key = (e: ListedFixture) => `${e.updatedAt}|${e.id}`;
    const ordered = from.slice().sort((a, b) => (key(a) < key(b) ? 1 : -1));
    const rest = cursor === undefined ? ordered : ordered.filter((e) => key(e) < cursor);
    const items = rest.slice(0, limit);
    const last = items.at(-1);
    return {
      sessions: items.map((e) => ({
        ...e,
        kiroSessionId: null,
        mode: null,
        model: null,
        effort: null,
        activeTurnId: null,
        eventSeq: 0,
        createdAt: e.updatedAt,
      })),
      // DynamoDB gives a key whenever the limit was reached, even if nothing is left after it.
      ...(items.length === limit && last ? { cursor: key(last) } : {}),
    };
  }

  get(id: string): FixtureSession {
    const s = this.sessions.get(id);
    if (!s) {
      throw new Error(`The fixture has no session ${id}`);
    }
    return s;
  }

  private seq(s: FixtureSession): number {
    return (s.events.at(-1)?.seq ?? 0) + 1;
  }

  startTurn(
    id: string,
    turnId: string,
    asked: string,
    startedBy: "person" | "github" = "person",
  ): void {
    const s = this.get(id);
    // A prompt that waited on the queue is a turn now: the queue no longer has it.
    s.queue = s.queue.filter((q) => q.turnId !== turnId);
    s.turns = s.turns.filter((t) => t.id !== turnId);
    s.turns.push({
      id: turnId,
      status: "running",
      startedBy,
      asked,
      reason: null,
      startedAt: this.tick(),
      endedAt: null,
    });
    s.events.push({ seq: this.seq(s), turnStarted: turnId });
    s.status = "running";
  }

  /**
   * `kiro_send_prompt` with whenBusy "queue": the prompt waits in the queue under a turn id of its
   * own, and a test starts it when it wants it to run. A key that was used before gets the answer
   * it got then and stores nothing more, as the real server does.
   */
  send(id: string, prompt: string, key: string): { turn: { id: string; status: string } } {
    const s = this.sessions.get(id);
    if (!s || s.stranger || s.status === "deleted") {
      throw new NotFound();
    }
    const before = this.answers.get(`${id}:${key}`);
    if (before) {
      return before;
    }
    const turnId = `Q${this.prompts.filter((p) => p.sessionId === id).length + 1}`;
    // The server keeps the first 200 characters of what was asked, cut by UTF-16 units.
    this.queuePrompt(id, turnId, prompt.slice(0, 200));
    this.prompts.push({ sessionId: id, prompt, key, turnId });
    const answer = { turn: { id: turnId, status: "queued" } };
    this.answers.set(`${id}:${key}`, answer);
    return answer;
  }

  /** A prompt waits in the queue, or is claimed (`delivered`) and has no turn yet. */
  queuePrompt(
    id: string,
    turnId: string,
    asked: string,
    status: "queued" | "delivered" = "queued",
  ): void {
    this.get(id).queue.push({ turnId, status, asked, reason: null, queuedAt: this.tick() });
  }

  /**
   * A queued prompt fails. Core answers for it twice: as a failed item of the queue, and as a
   * failed turn, because the `turn.failed` event that it wrote names the turn.
   */
  failPrompt(id: string, turnId: string, reason: string): void {
    const s = this.get(id);
    const item = s.queue.find((q) => q.turnId === turnId);
    if (!item) {
      throw new Error(`The fixture's queue has no prompt ${turnId}`);
    }
    item.status = "failed";
    item.reason = reason;
    s.turns.push({
      id: turnId,
      status: "failed",
      startedBy: "person",
      asked: item.asked,
      reason,
      startedAt: null,
      endedAt: this.tick(),
    });
    s.events.push({ seq: this.seq(s), turnStarted: turnId });
  }

  step(id: string, turnId: string, stepId: string, over: Partial<Step> = {}): void {
    const s = this.get(id);
    s.events.push({
      seq: this.seq(s),
      row: { kind: "step", id: stepId, turnId, title: "Run Command", status: "completed", ...over },
    });
  }

  say(id: string, turnId: string, text: string): void {
    const s = this.get(id);
    s.events.push({ seq: this.seq(s), row: { kind: "said", turnId, text } });
  }

  endTurn(
    id: string,
    turnId: string,
    status: Turn["status"] = "completed",
    reason: string | null = null,
  ): void {
    const s = this.get(id);
    const turn = s.turns.find((t) => t.id === turnId);
    if (turn) {
      turn.status = status;
      turn.reason = reason;
      turn.endedAt = this.tick();
    }
    s.status = "idle";
  }

  remove(id: string): void {
    const s = this.get(id);
    s.status = "deleted";
    s.deleting = false;
  }

  /** The answer of `kiro_get_session`. A deleted session is not found, as for a stranger. */
  record(id: string): object {
    const s = this.sessions.get(id);
    if (!s || s.stranger || s.status === "deleted") {
      throw new NotFound();
    }
    return {
      session: {
        id: s.id,
        title: s.title,
        repos: s.repos,
        status: s.status,
        updatedAt: this.tick(0),
        links: s.links.map((l) => ({ ...l, pr: `${l.repo}#${l.number}` })),
        waits: s.waits.map((w) => ({ ...w, pr: `${w.repo}#${w.number}` })),
        queue: s.queue,
      },
    };
  }

  /** What `kiro_show_sessions` returns: the record, or for a deleted session the one the test chose. */
  show(id: string): object {
    const s = this.sessions.get(id);
    if (!s || s.stranger) {
      throw new NotFound();
    }
    if (s.status === "deleted") {
      return { session: { id: s.id, title: s.showTitle ?? s.title, status: "deleted" } };
    }
    return this.record(id);
  }

  /** The answer of `kiro_view_activity`. */
  activity(id: string, after: number | undefined, asked: string[] = []): ViewActivity {
    const s = this.sessions.get(id);
    if (!s || s.stranger) {
      throw new NotFound();
    }
    const last = s.events.at(-1)?.seq ?? 0;
    if (s.status === "deleted") {
      // The turns that were asked for are answered as the deletion left them: an ended one as it
      // ended, any other as failed with the reason `session_deleted` (core's readActivity).
      const ended = new Set(["completed", "failed", "refused", "cancelled"]);
      const left = s.turns
        .filter((t) => asked.includes(t.id))
        .map(
          (t): Turn =>
            ended.has(t.status) ? t : { ...t, status: "failed", reason: "session_deleted" },
        );
      return {
        session: { status: "deleted", deleting: false },
        rows: [],
        turns: left,
        queue: { items: [], omitted: 0 },
        nextCursor: last,
        more: false,
        earlier: false,
      };
    }
    const from = after ?? Math.max(0, last - EVENT_LIMIT);
    const events = s.events.filter((e) => e.seq > from).slice(0, EVENT_LIMIT);
    const nextCursor = events.at(-1)?.seq ?? from;
    const rows = events.flatMap((e) => (e.row ? [e.row] : []));
    const named = new Set<string>([
      ...rows.flatMap((r) => (r.turnId ? [r.turnId] : [])),
      ...events.flatMap((e) => (e.turnStarted ? [e.turnStarted] : [])),
      ...asked,
      ...s.turns.filter((t) => t.status === "running").map((t) => t.id),
    ]);
    // A turn that began and ended between two reads has an event in the range: it is named.
    return {
      session: { status: s.status, deleting: s.deleting },
      rows,
      turns: s.turns.filter((t) => named.has(t.id)),
      queue: { items: s.queue, omitted: 0 },
      nextCursor,
      more: nextCursor < last,
      earlier: after === undefined && from > 0,
    };
  }
}
