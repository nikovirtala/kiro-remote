/**
 * Follows one session: reads on the schedule of schedule.ts and keeps the state.
 *
 * It knows neither the DOM nor the host. It gets a clock and a way to call a tool,
 * and tells its owner each new state, so a test drives it with a fake clock and fake
 * answers, and the page gives it the real ones.
 */

import { nextRead } from "./schedule.ts";
import {
  answered,
  failed,
  opened,
  type ReadKind,
  recorded,
  refreshed,
  runningIds,
  screen,
  started,
  titled,
  touched,
  type ViewState,
} from "./state.ts";
import { decodeActivity, decodeSession, errorOf, ReadError, type ToolOutcome } from "./wire.ts";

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
}

export class Follower {
  state: ViewState;
  private timer: unknown;
  private closed = false;
  private readonly opts: FollowerOptions;

  constructor(opts: FollowerOptions) {
    this.opts = opts;
    this.state = opened(opts.sessionId, opts.title, opts.clock.now());
  }

  /** Show the first state and begin reading. */
  start(): void {
    this.opts.onState(this.state);
    this.schedule();
  }

  /** Stop for good: no more reads, and an answer under way is dropped. */
  close(): void {
    this.closed = true;
    this.clear();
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
    this.state = started(this.state, kind, this.opts.clock.now());
    try {
      const outcome = await this.opts.callTool(
        kind === "activity" ? "kiro_view_activity" : "kiro_get_session",
        this.argsFor(kind),
      );
      if (this.closed) {
        return;
      }
      this.finish(kind, outcome);
    } catch (err) {
      if (!this.closed) {
        this.fail(kind, err);
      }
    }
  }

  private argsFor(kind: ReadKind): Record<string, unknown> {
    const { sessionId, cursor } = this.state;
    if (kind === "record") {
      return { sessionId };
    }
    const turns = runningIds(this.state);
    return {
      sessionId,
      ...(cursor !== null ? { after: cursor } : {}),
      ...(turns.length > 0 ? { turns } : {}),
    };
  }

  private finish(kind: ReadKind, outcome: ToolOutcome): void {
    if (outcome.isError) {
      this.fail(kind, errorOf(outcome));
      return;
    }
    const now = this.opts.clock.now();
    if (kind === "activity") {
      this.change(answered(this.state, decodeActivity(outcome.payload), now));
      return;
    }
    const record = decodeSession(outcome.payload);
    if (record === undefined || record.id !== this.state.sessionId) {
      throw new ReadError("The answer is not the session's record");
    }
    this.change(recorded(this.state, record, now));
  }

  private fail(kind: ReadKind, err: unknown): void {
    const notFound = err instanceof ReadError && err.notFound;
    const message = err instanceof Error ? err.message : String(err);
    this.change(failed(this.state, kind, message, notFound, this.opts.clock.now()));
  }
}
