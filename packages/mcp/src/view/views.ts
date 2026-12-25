/**
 * Which screen the page shows, and the moves between them: the list of sessions, and one
 * session. Only one screen reads at a time.
 *
 * A card opened with a session id stays on that session ({@link Views.pin}) and has no
 * way back. A card opened without one shows the list ({@link Views.showList}), opens a session
 * from it ({@link Views.open}) and comes back ({@link Views.leave}).
 *
 * Like the followers it knows neither the DOM nor the host: it is given the clock, a way to
 * call a tool, and a function for each screen that draws a state.
 */

import { type CallTool, type Clock, Follower } from "./follower.ts";
import type { ListState } from "./list.ts";
import { ListFollower } from "./list-follower.ts";
import type { ViewState } from "./state.ts";

export type Screen = "none" | "list" | "session";

export interface ViewsOptions {
  clock: Clock;
  callTool: CallTool;
  onList: (state: ListState) => void;
  onSession: (state: ViewState) => void;
}

export class Views {
  private screenNow: Screen = "none";
  private list: ListFollower | undefined;
  private session: Follower | undefined;
  private onScreen = true;
  /** Whether the session on screen was opened from the list, and so has a way back. */
  private fromList = false;
  private readonly opts: ViewsOptions;

  constructor(opts: ViewsOptions) {
    this.opts = opts;
  }

  /** Which screen is shown. */
  get screen(): Screen {
    return this.screenNow;
  }

  /** Whether there is a way back from the screen on show. */
  get canLeave(): boolean {
    return this.screenNow === "session" && this.fromList;
  }

  /** The state of the session on screen, for the page's clock. */
  get sessionState(): ViewState | undefined {
    return this.screenNow === "session" ? this.session?.state : undefined;
  }

  /** The state of the list on screen, for the page's clock. */
  get listState(): ListState | undefined {
    return this.screenNow === "list" ? this.list?.state : undefined;
  }

  /** Show the list and begin reading it. */
  showList(): void {
    if (this.screenNow !== "none") {
      return;
    }
    const list = new ListFollower({
      clock: this.opts.clock,
      callTool: this.opts.callTool,
      onState: (state) => {
        if (this.list === list && this.screenNow === "list") {
          this.opts.onList(state);
        }
      },
    });
    this.list = list;
    this.screenNow = "list";
    list.setOnScreen(this.onScreen);
    list.start();
  }

  /** Follow one session, for a card that was opened on it: it stays there. */
  pin(sessionId: string, title: string | null): void {
    if (this.screenNow !== "none") {
      return;
    }
    this.fromList = false;
    this.follow(sessionId, title);
  }

  /** Open a session from the list. The list stops reading and keeps its rows. */
  open(sessionId: string, title: string | null): void {
    if (this.screenNow !== "list" || !this.list) {
      return;
    }
    this.list.suspend();
    this.fromList = true;
    this.follow(sessionId, title);
  }

  /**
   * Go back from a session to the list.
   *
   * This is the one place where a session's screen is left. What must be done when a person
   * leaves a session (an action that is under way, a follow-up that is typed and not sent)
   * is done here, before the follower is closed: the closing drops every answer that is
   * still on its way, so what depended on one has to be taken in hand first.
   */
  leave(): void {
    if (!this.canLeave) {
      return;
    }
    this.session?.close();
    this.session = undefined;
    this.screenNow = "list";
    this.fromList = false;
    this.list?.resume();
  }

  /** The title arrived after the id did: it is kept for a deleted session. */
  setTitle(title: string | null): void {
    this.session?.setTitle(title);
  }

  setOnScreen(onScreen: boolean): void {
    this.onScreen = onScreen;
    this.list?.setOnScreen(onScreen);
    this.session?.setOnScreen(onScreen);
  }

  /** The person touched the card. */
  touch(): void {
    if (this.screenNow === "list") {
      this.list?.touch();
    } else if (this.screenNow === "session") {
      this.session?.touch();
    }
  }

  /** The person chose Refresh. */
  refresh(): void {
    if (this.screenNow === "list") {
      this.list?.refresh();
    } else if (this.screenNow === "session") {
      this.session?.refresh();
    }
  }

  /** The person chose "Load more". */
  loadMore(): void {
    if (this.screenNow === "list") {
      this.list?.loadMore();
    }
  }

  private follow(sessionId: string, title: string | null): void {
    const session = new Follower({
      sessionId,
      title,
      clock: this.opts.clock,
      callTool: this.opts.callTool,
      onState: (state) => {
        if (this.session === session && this.screenNow === "session") {
          this.opts.onSession(state);
        }
      },
    });
    this.session = session;
    this.screenNow = "session";
    session.setOnScreen(this.onScreen);
    session.start();
  }
}
