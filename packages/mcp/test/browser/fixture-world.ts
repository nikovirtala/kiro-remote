/**
 * The sessions that the fixture server answers for, and the way a test changes them
 * while a page follows one. It is the server's side of design section 5.3 in a few
 * lines: rows with a cursor, turns, a queue, and the three answers about a deleted
 * session (the activity says "deleted", the record says "not found").
 *
 * It exists only for the tests of the page, and nothing here is the real server.
 */

import { parsePr, prKey, prShort } from "../../src/view/actions/pr.ts";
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
  /** Why a deleted session was deleted, when it was not a plain delete; the activity says so. */
  deletedReason?: "external" | "unconfirmed";
  /** The caller does not own it: every read says "not found". */
  stranger: boolean;
  links: Array<{ repo: string; number: number; prState: string }>;
  waits: Array<{ repo: string; number: number }>;
  queue: Queued[];
  turns: Turn[];
  events: Event[];
  /** What the opening call's result carries, when it is not the record. */
  showTitle?: string | null;
  /** The record says that the server expects to delete the session after a merge. */
  closesOnMerge?: boolean;
  /** Prompts that wait and that the activity does not list (`queue.omitted`). */
  omitted?: number;
}

/** A pull request call that the server took, in order, as it arrived. */
export interface PullCall {
  tool: "link" | "unlink" | "wait" | "stop";
  sessionId: string;
  pr: string;
  key: string;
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

/** The server's words for a session that is not the caller's or is gone: core's `SessionNotFoundError`. */
export class NotFound extends Error {
  constructor(id: string) {
    super(`session not found: ${id}`);
  }
}

/** The server answers a tool with an error that says `text`, as core's errors do. */
export class Refused extends Error {}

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
  /** The id of the nth prompt of a session. `Q1`, `Q2`… unless a test needs ids that look like the server's. */
  promptId: (n: number) => string = (n) => `Q${n}`;
  /** What `kiro_capabilities` says about the GitHub feature: on, off, or no `server` section at all. */
  github: "on" | "off" | "missing" = "on";
  /** The pull requests that have merged or closed already, as lower-case keys: a wait for one fires at once and is never stored. */
  readonly finished = new Set<string>();
  /** A server from before the state of issue `jntc4zjb`: its activity has no `deleting`. */
  withoutDeleting = false;
  /** The deletes that the server took, in order. A replay of a key is not one. */
  readonly deletes: Array<{ sessionId: string; key: string }> = [];
  private readonly deleteAnswers = new Map<string, object>();
  /** The pull request calls that the server carried out, in order. A replay of a key is not one. */
  readonly pulls: PullCall[] = [];
  private readonly pullAnswers = new Map<string, object>();
  /** Record reads that do not see the latest writes yet: what they answer, and how many are left. */
  private readonly lagging = new Map<
    string,
    { links: FixtureSession["links"]; waits: FixtureSession["waits"]; left: number }
  >();

  /**
   * The next `count` reads of the session's record answer its links and waits as they are now,
   * whatever is written meanwhile: a read that does not see a write yet (the store's reads are
   * not strongly consistent).
   */
  lagNext(id: string, count: number): void {
    const s = this.get(id);
    this.lagging.set(id, {
      links: s.links.map((l) => ({ ...l })),
      waits: s.waits.map((w) => ({ ...w })),
      left: count,
    });
  }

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
      throw new NotFound(id);
    }
    const before = this.answers.get(`${id}:${key}`);
    if (before) {
      return before;
    }
    this.refuseWhenDeleting(s);
    const turnId = this.promptId(this.prompts.filter((p) => p.sessionId === id).length + 1);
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

  /**
   * `kiro_delete_session`: it answers at once and marks the session as being deleted; a test ends
   * it with `remove`. A key that was used before gets the answer it got then. A session that is
   * deleted, or not the caller's, is not found.
   */
  delete(id: string, key: string): object {
    const seen = key === "" ? undefined : this.deleteAnswers.get(`${id}:${key}`);
    if (seen) {
      return seen;
    }
    const s = this.sessions.get(id);
    if (!s || s.stranger || s.status === "deleted") {
      throw new Refused(`session not found: ${id}`);
    }
    s.deleting = true;
    this.deletes.push({ sessionId: id, key });
    const answer = { sessionId: id, status: "deleting" };
    if (key !== "") {
      this.deleteAnswers.set(`${id}:${key}`, answer);
    }
    return answer;
  }

  /** Every call that changes a session is refused while it is being deleted, with core's words. */
  private refuseWhenDeleting(s: FixtureSession): void {
    if (s.deleting) {
      throw new Refused(
        `session_deleting: session ${s.id} is being deleted, so nothing else can change it`,
      );
    }
  }

  remove(id: string, deletedReason?: "external" | "unconfirmed"): void {
    const s = this.get(id);
    s.status = "deleted";
    s.deleting = false;
    if (deletedReason) {
      s.deletedReason = deletedReason;
    }
  }

  /** The answer of `kiro_capabilities`: only the part that the page reads. */
  capabilities(): object {
    return {
      capabilities: {},
      kiroCliVersion: null,
      activeSessionCount: 0,
      ...(this.github === "missing"
        ? {}
        : { server: { github: { enabled: this.github === "on", autoCloseOnMerge: "off" } } }),
    };
  }

  /**
   * `kiro_link_pull_request`, `kiro_unlink_pull_request`, `kiro_wait_for_pull_request` and
   * `kiro_stop_waiting_for_pull_request`, with the refusals that core gives, in its words. A key
   * that was used before gets the answer it got then and does nothing more, as the server does
   * (an unlink that worked, sent again with its key, does not say "not linked").
   */
  pull(tool: PullCall["tool"], id: string, pr: string, key: string): object {
    const seen = key === "" ? undefined : this.pullAnswers.get(`${tool}:${id}:${key}`);
    if (seen) {
      return seen;
    }
    const s = this.sessions.get(id);
    if (!s || s.stranger || (s.status === "deleted" && (tool === "link" || tool === "wait"))) {
      throw new Refused(`session not found: ${id}`);
    }
    const ref = parsePr(pr);
    if (!ref) {
      throw new Refused("invalid pull request reference");
    }
    // Unlinking and stopping a wait are accepted while the session is being deleted.
    if (tool === "link" || tool === "wait") {
      this.refuseWhenDeleting(s);
    }
    const name = prKey(ref);
    const repo = name.slice(0, name.indexOf("#"));
    const number = ref.number;
    let answer: object;
    switch (tool) {
      case "link": {
        if (!s.repos.some((r) => r.toLowerCase() === repo)) {
          throw new Refused(`repos not permitted: ${repo}`);
        }
        const other = [...this.sessions.values()].find(
          (o) => o.id !== id && o.links.some((l) => `${l.repo}#${l.number}` === name),
        );
        if (other) {
          throw new Refused(`pull request ${name} is already linked to another session`);
        }
        if (!s.links.some((l) => `${l.repo}#${l.number}` === name)) {
          s.links.push({ repo, number, prState: "unknown" });
        }
        answer = {
          sessionId: id,
          link: {
            pr: name,
            repo,
            number,
            linkedBy: "manual",
            linkedAt: this.tick(0),
            prState: "unknown",
            headSha: null,
          },
        };
        break;
      }
      case "unlink": {
        const at = s.links.findIndex((l) => `${l.repo}#${l.number}` === name);
        if (at < 0) {
          throw new Refused(`pull request ${name} is not linked to this session`);
        }
        s.links.splice(at, 1);
        answer = { sessionId: id, pr, status: "unlinked" };
        break;
      }
      case "wait": {
        // A pull request that has merged or closed wakes the session at once: no wait is stored.
        if (!this.finished.has(name) && !s.waits.some((w) => `${w.repo}#${w.number}` === name)) {
          s.waits.push({ repo, number });
        }
        answer = {
          sessionId: id,
          wait: { pr: name, repo, number, source: "mcp", createdAt: this.tick(0) },
        };
        break;
      }
      case "stop": {
        const at = s.waits.findIndex((w) => `${w.repo}#${w.number}` === name);
        if (at < 0) {
          throw new Refused(`this session is not waiting for pull request ${name}`);
        }
        s.waits.splice(at, 1);
        answer = { sessionId: id, pr, status: "stopped" };
        break;
      }
    }
    this.pulls.push({ tool, sessionId: id, pr: prShort(ref), key });
    if (key !== "") {
      this.pullAnswers.set(`${tool}:${id}:${key}`, answer);
    }
    return answer;
  }

  /** The answer of `kiro_get_session`. A deleted session is not found, as for a stranger. */
  record(id: string): object {
    const s = this.sessions.get(id);
    if (!s || s.stranger || s.status === "deleted") {
      throw new NotFound(id);
    }
    const lag = this.lagging.get(id);
    if (lag) {
      lag.left -= 1;
      if (lag.left <= 0) {
        this.lagging.delete(id);
      }
    }
    const links = lag?.links ?? s.links;
    const waits = lag?.waits ?? s.waits;
    return {
      session: {
        id: s.id,
        title: s.title,
        repos: s.repos,
        status: s.status,
        updatedAt: this.tick(0),
        links: links.map((l) => ({ ...l, pr: `${l.repo}#${l.number}` })),
        waits: waits.map((w) => ({ ...w, pr: `${w.repo}#${w.number}` })),
        queue: s.queue,
        closesOnMerge: s.closesOnMerge === true,
      },
    };
  }

  /** What `kiro_show_sessions` returns: the record, or for a deleted session the one the test chose. */
  show(id: string): object {
    const s = this.sessions.get(id);
    if (!s || s.stranger) {
      throw new NotFound(id);
    }
    if (s.status === "deleted") {
      return { session: { id: s.id, title: s.showTitle ?? s.title, status: "deleted" } };
    }
    return this.record(id);
  }

  /** The session part of an activity: a server without the state of `jntc4zjb` leaves `deleting` out. */
  private sessionOf(
    status: SessionStatus,
    deleting: boolean,
    deletedReason?: "external" | "unconfirmed",
  ): ViewActivity["session"] {
    return (
      this.withoutDeleting
        ? { status, ...(deletedReason ? { deletedReason } : {}) }
        : { status, deleting, ...(deletedReason ? { deletedReason } : {}) }
    ) as ViewActivity["session"];
  }

  /** The answer of `kiro_view_activity`. */
  activity(id: string, after: number | undefined, asked: string[] = []): ViewActivity {
    const s = this.sessions.get(id);
    if (!s || s.stranger) {
      throw new NotFound(id);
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
        session: this.sessionOf("deleted", false, s.deletedReason),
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
      session: this.sessionOf(s.status, s.deleting),
      rows,
      turns: s.turns.filter((t) => named.has(t.id)),
      queue: { items: s.queue, omitted: s.omitted ?? 0 },
      nextCursor,
      more: nextCursor < last,
      earlier: after === undefined && from > 0,
    };
  }
}
