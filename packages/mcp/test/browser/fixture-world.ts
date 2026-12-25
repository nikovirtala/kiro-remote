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

export class NotFound extends Error {
  constructor() {
    super("Session not found");
  }
}

/** The most events one answer covers (SV-11). */
export const EVENT_LIMIT = 200;

export class World {
  readonly sessions = new Map<string, FixtureSession>();
  private clock = Date.parse("2026-12-25T10:00:00Z");

  /** The time of the world: each call moves it on, so turns have starts and ends. */
  tick(seconds = 1): string {
    this.clock += seconds * 1000;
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
      return {
        session: { status: "deleted", deleting: false },
        rows: [],
        turns: [],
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
