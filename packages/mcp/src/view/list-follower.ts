/**
 * Reads the list of sessions on the schedule of schedule.ts and keeps the state.
 *
 * Like the follower of one session it knows neither the DOM nor the host. It can be
 * suspended while the person looks at one session, and resumed when they come back. An
 * answer that arrives after a suspend, or after the close, is dropped and changes nothing.
 */

import type { CallTool, Clock } from "./follower.ts";
import {
  type ListState,
  listLeft,
  listOpened,
  listRefreshed,
  listReturned,
  listScreen,
  listTouched,
  loadedMore,
  pageArgs,
  pageFailed,
  pageRead,
  pageStarted,
} from "./list.ts";
import { nextListRead } from "./schedule.ts";
import { decodeSessions, errorOf } from "./wire.ts";

export interface ListFollowerOptions {
  clock: Clock;
  callTool: CallTool;
  /** Called with each new state that the screen should show. */
  onState: (state: ListState) => void;
}

export class ListFollower {
  state: ListState;
  private timer: unknown;
  private closed = false;
  private suspended = false;
  /** Changes whenever the answers under way stop counting: a suspend or the close. */
  private epoch = 0;
  private readonly opts: ListFollowerOptions;

  constructor(opts: ListFollowerOptions) {
    this.opts = opts;
    this.state = listOpened(opts.clock.now());
  }

  /** Show the first state and begin reading. */
  start(): void {
    this.opts.onState(this.state);
    this.schedule();
  }

  /** Stop for good. */
  close(): void {
    this.closed = true;
    this.epoch++;
    this.clear();
  }

  /** The person went to a session: no reads, and the answer under way will change nothing. */
  suspend(): void {
    if (this.suspended || this.closed) {
      return;
    }
    this.suspended = true;
    this.epoch++;
    this.clear();
    this.state = listLeft(this.state);
  }

  /** The person came back: the rows are as they left them, and a round reads at once. */
  resume(): void {
    if (!this.suspended || this.closed) {
      return;
    }
    this.suspended = false;
    this.change(listReturned(this.state, this.opts.clock.now()), true);
  }

  setOnScreen(onScreen: boolean): void {
    this.change(listScreen(this.state, onScreen, this.opts.clock.now()));
  }

  touch(): void {
    const before = this.state;
    this.state = listTouched(before, this.opts.clock.now());
    if (this.state.readNow !== before.readNow) {
      this.notify(this.state);
    }
    this.schedule();
  }

  refresh(): void {
    this.change(listRefreshed(this.state, this.opts.clock.now()));
  }

  loadMore(): void {
    this.change(loadedMore(this.state, this.opts.clock.now()));
  }

  private notify(state: ListState): void {
    if (!this.suspended && !this.closed) {
      this.opts.onState(state);
    }
  }

  private change(next: ListState, force = false): void {
    if (next === this.state && !force) {
      return;
    }
    this.state = next;
    this.notify(next);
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
    if (this.closed || this.suspended) {
      return;
    }
    const now = this.opts.clock.now();
    const decision = nextListRead(this.state, now);
    if (decision.read === null) {
      return;
    }
    this.timer = this.opts.clock.setTimeout(() => void this.run(), Math.max(0, decision.at - now));
  }

  private async run(): Promise<void> {
    this.timer = undefined;
    if (this.closed || this.suspended) {
      return;
    }
    const decision = nextListRead(this.state, this.opts.clock.now());
    if (decision.read === null) {
      return;
    }
    if (decision.at > this.opts.clock.now()) {
      this.schedule();
      return;
    }
    this.state = pageStarted(this.state, this.opts.clock.now());
    const epoch = this.epoch;
    try {
      const outcome = await this.opts.callTool("kiro_list_sessions", { ...pageArgs(this.state) });
      if (epoch !== this.epoch) {
        return;
      }
      if (outcome.isError) {
        throw errorOf(outcome);
      }
      this.change(pageRead(this.state, decodeSessions(outcome.payload), this.opts.clock.now()));
    } catch (err) {
      if (epoch === this.epoch) {
        this.change(
          pageFailed(
            this.state,
            err instanceof Error ? err.message : String(err),
            this.opts.clock.now(),
          ),
        );
      }
    }
  }
}
