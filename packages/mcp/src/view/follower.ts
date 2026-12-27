/**
 * Follows one session: reads on the schedule of schedule.ts and keeps the state.
 *
 * It knows neither the DOM nor the host. It gets a clock and a way to call a tool,
 * and tells its owner each new state, so a test drives it with a fake clock and fake
 * answers, and the page gives it the real ones.
 */

import type { ActionsState } from "./actions/index.ts";
import { ActionRunner, type RunnerLinks } from "./runner.ts";
import { nextRead } from "./schedule.ts";
import {
  acted,
  answered,
  askedIds,
  failed,
  opened,
  type ReadKind,
  recorded,
  refreshed,
  screen,
  started,
  titled,
  touched,
  type ViewState,
} from "./state.ts";
import {
  decodeActivity,
  decodeSession,
  errorOf,
  hasDeleting,
  ReadError,
  type ToolOutcome,
} from "./wire.ts";

/** The clock the follower uses, in milliseconds. */
export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** What calls a tool of the server, for the follower. Rejects when the call could not be made. */
export type CallTool = (name: string, args: Record<string, unknown>) => Promise<ToolOutcome>;

export interface FollowerOptions {
  sessionId: string;
  /** The title the opening call carried. */
  title: string | null;
  clock: Clock;
  callTool: CallTool;
  /** Called with each new state that the screen should show. */
  onState: (state: ViewState) => void;
  /**
   * What takes the person's actions in this session. It outlives the follower when the person
   * leaves the session, so that a call under way is still known when they come back. A follower
   * without one makes its own, which makes its calls through `callTool`.
   */
  runner?: ActionRunner;
}

export class Follower {
  state: ViewState;
  private timer: unknown;
  private closed = false;
  private readonly opts: FollowerOptions;
  private readonly runner: ActionRunner;
  private readonly links: RunnerLinks;

  constructor(opts: FollowerOptions) {
    this.opts = opts;
    this.runner =
      opts.runner ??
      new ActionRunner({
        sessionId: opts.sessionId,
        clock: opts.clock,
        call: (tool, args) => opts.callTool(tool, args),
        randomBytes: () => crypto.getRandomValues(new Uint8Array(16)),
      });
    this.state = opened(opts.sessionId, opts.title, opts.clock.now(), this.runner.state);
    this.links = {
      changed: (actions) => this.change({ ...this.state, actions }),
      wake: () => {
        // The read it asks for goes out at once. Whoever changed the state tells the screen.
        this.state = acted(this.state, this.opts.clock.now());
        this.schedule();
      },
    };
  }

  /** Show the first state and begin reading. */
  start(): void {
    this.runner.attach(this.links);
    this.opts.onState(this.state);
    this.schedule();
  }

  /**
   * Stop for good: no more reads, and an answer under way is dropped. A call of the person's that
   * is under way is not: the runner keeps it, and the card shows it when the session is opened again.
   */
  close(): void {
    this.closed = true;
    this.runner.detach(this.links);
    // Leaving the session closes the delete: it is opened again by a person, never by a return.
    this.runner.disarmDelete();
    this.clear();
  }

  /** The state of the person's actions in this session. */
  get actions(): ActionsState {
    return this.runner.state;
  }

  /** The person chose Send with this text. True when a call was made. */
  send(text: string): boolean {
    return this.runner.send(text) === null;
  }

  /** The person chose Link, Unlink, Wait or Stop. True when a call was made. */
  pull(action: "link" | "unlink" | "wait" | "stop", pr: string): boolean {
    return this.runner.pull(action, pr) === null;
  }

  /** The person opened the line that deletes. True when it is open now. */
  armDelete(): boolean {
    const ignored = this.runner.armDelete();
    if (ignored === null) {
      // Opening the box reads the activity and the record at once: it speaks from nothing older.
      this.change(acted(this.state, this.opts.clock.now()));
    }
    return ignored === null || ignored === "duplicate";
  }

  /** The person closed it. */
  disarmDelete(): void {
    this.runner.disarmDelete();
  }

  /** The person chose Delete now. True when a call was made. */
  delete(): boolean {
    return this.runner.delete() === null;
  }

  /** The person chose Try again on a follow-up that was not confirmed. */
  retry(clickId: string): boolean {
    return this.runner.retry(clickId) === null;
  }

  /** The person chose Discard on a follow-up that was refused or not confirmed. */
  discard(clickId: string): boolean {
    return this.runner.discard(clickId) === null;
  }

  /** The person dismissed a follow-up that has ended. */
  dismiss(clickId: string): boolean {
    return this.runner.dismiss(clickId) === null;
  }

  /**
   * The person chose Send again on a follow-up that was refused or did not run: its text goes out
   * as a new click, with a key of its own, and the old entry goes once that is taken. False when
   * nothing was sent, and the old entry then stays with its text.
   */
  sendAgain(clickId: string): boolean {
    return this.runner.sendAgain(clickId) === null;
  }

  /** The result of the opening call came after the id did (the title is used only for a deleted session). */
  setTitle(title: string | null): void {
    this.change(titled(this.state, title));
  }

  setOnScreen(onScreen: boolean): void {
    this.change(screen(this.state, onScreen, this.opts.clock.now()));
  }

  /** The person touched the card. */
  touch(): void {
    const before = this.state;
    this.state = touched(before, this.opts.clock.now());
    if (this.state.readNow !== before.readNow) {
      this.opts.onState(this.state);
    }
    this.schedule();
  }

  /** The person chose Refresh. */
  refresh(): void {
    this.change(refreshed(this.state, this.opts.clock.now()));
  }

  private change(next: ViewState): void {
    if (next === this.state) {
      return;
    }
    this.state = next;
    this.opts.onState(next);
    this.schedule();
  }

  private clear(): void {
    if (this.timer !== undefined) {
      this.opts.clock.clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private schedule(): void {
    this.clear();
    if (this.closed) {
      return;
    }
    const now = this.opts.clock.now();
    const decision = nextRead(this.state, now);
    if (decision.read === null) {
      return;
    }
    this.timer = this.opts.clock.setTimeout(() => void this.run(), Math.max(0, decision.at - now));
  }

  private async run(): Promise<void> {
    this.timer = undefined;
    if (this.closed) {
      return;
    }
    const decision = nextRead(this.state, this.opts.clock.now());
    if (decision.read === null) {
      return;
    }
    if (decision.at > this.opts.clock.now()) {
      this.schedule();
      return;
    }
    const kind: ReadKind = decision.read;
    const sentAt = this.opts.clock.now();
    this.state = started(this.state, kind, sentAt);
    try {
      const outcome = await this.opts.callTool(
        kind === "activity" ? "kiro_view_activity" : "kiro_get_session",
        this.argsFor(kind),
      );
      if (this.closed) {
        return;
      }
      this.finish(kind, outcome, sentAt);
    } catch (err) {
      if (!this.closed) {
        this.fail(kind, err, sentAt);
      }
    }
  }

  private argsFor(kind: ReadKind): Record<string, unknown> {
    const { sessionId, cursor } = this.state;
    if (kind === "record") {
      return { sessionId };
    }
    const turns = askedIds(this.state);
    return {
      sessionId,
      ...(cursor !== null ? { after: cursor } : {}),
      ...(turns.length > 0 ? { turns } : {}),
    };
  }

  private finish(kind: ReadKind, outcome: ToolOutcome, sentAt: number): void {
    if (outcome.isError) {
      this.fail(kind, errorOf(outcome), sentAt);
      return;
    }
    const now = this.opts.clock.now();
    if (kind === "activity") {
      const activity = decodeActivity(outcome.payload);
      this.runner.read(
        { startedAt: sentAt, activity, deletes: hasDeleting(outcome.payload) },
        false,
      );
      this.change({ ...answered(this.state, activity, now), actions: this.runner.state });
      return;
    }
    const record = decodeSession(outcome.payload);
    if (record === undefined || record.id !== this.state.sessionId) {
      throw new ReadError("The answer is not the session's record");
    }
    this.runner.read({ startedAt: sentAt, record }, false);
    this.change({ ...recorded(this.state, record, now), actions: this.runner.state });
  }

  private fail(kind: ReadKind, err: unknown, sentAt: number): void {
    const notFound = err instanceof ReadError && err.notFound;
    const message = err instanceof Error ? err.message : String(err);
    // The record of a deleted session is "not found" too, and the activity says it is deleted.
    if (notFound && kind === "activity") {
      this.runner.read({ startedAt: sentAt, notFound: true }, false);
    } else {
      this.runner.readFailed(sentAt, false);
    }
    this.change({
      ...failed(this.state, kind, message, notFound, this.opts.clock.now()),
      actions: this.runner.state,
    });
  }
}
