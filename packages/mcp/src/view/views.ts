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

import type { ActionsState, Click, GithubFeature } from "./actions/index.ts";
import { type CallTool, type Clock, Follower } from "./follower.ts";
import type { ListState } from "./list.ts";
import { ListFollower } from "./list-follower.ts";
import { ActionRunner, type RunnerOptions } from "./runner.ts";
import type { ViewState } from "./state.ts";
import { decodeGithub } from "./wire.ts";

export type Screen = "none" | "list" | "session";

export interface ViewsOptions {
  clock: Clock;
  callTool: CallTool;
  onList: (state: ListState) => void;
  onSession: (state: ViewState) => void;
  /** Make a call for an action of the person's, giving the host this long to answer. Reads' `callTool` by default. */
  callAction?: RunnerOptions["call"];
  /** At least 16 random bytes. The page's own source (`crypto`) by default. */
  randomBytes?: RunnerOptions["randomBytes"];
  /** An action was accepted: the one place where that is known. See {@link RunnerOptions.onAccepted}. */
  onAccepted?: (click: Click, state: ActionsState) => void;
  /** The state of an action runner changed: see {@link RunnerOptions.onChanged}. */
  onChanged?: (state: ActionsState) => void;
}

export class Views {
  private screenNow: Screen = "none";
  private list: ListFollower | undefined;
  private session: Follower | undefined;
  private onScreen = true;
  /** Whether the session on screen was opened from the list, and so has a way back. */
  private fromList = false;
  private readonly opts: ViewsOptions;
  /**
   * What takes the person's actions, for each session they have acted in, for as long as the page
   * lives. A call that is under way when they leave the session is then still known when they
   * come back to it, and a second one cannot be made for the same click.
   */
  private readonly runners = new Map<string, ActionRunner>();
  /**
   * Whether the deployment has the GitHub feature, from `kiro_capabilities`. It is read when the
   * first session is shown, and not again unless that read failed and the person chooses Refresh:
   * the feature does not change while a card lives. Until it is known pull requests are not offered.
   */
  private githubNow: GithubFeature = "unknown";
  private githubReading = false;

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
   * This is the one place where a session's screen is left. The closing drops every read that
   * is still on its way. A call for an action of the person's is not dropped: its runner stays
   * with the page, takes the answer, and shows it when the session is opened again. What was typed
   * and not sent is lost, as the design accepts (section 5.5, "When the view goes away").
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
    // A card off screen makes no call (SV-18): the feature is asked for when it comes back.
    if (onScreen && this.githubNow === "unknown" && this.screenNow === "session") {
      void this.readGithub();
    }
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
      if (this.githubNow === "failed" && this.onScreen) {
        void this.readGithub();
      }
    }
  }

  /** What `kiro_capabilities` said about the GitHub feature. */
  get github(): GithubFeature {
    return this.githubNow;
  }

  /** Ask `kiro_capabilities` whether the GitHub feature is deployed, and tell every session's runner. */
  private async readGithub(): Promise<void> {
    if (this.githubReading || !this.onScreen) {
      return;
    }
    this.githubReading = true;
    let feature: GithubFeature = "failed";
    try {
      const outcome = await this.opts.callTool("kiro_capabilities", {});
      if (!outcome.isError) {
        const said = decodeGithub(outcome.payload);
        feature = said === "unknown" ? "failed" : said;
      }
    } catch {
      // Not known: the card then offers nothing for pull requests, and says so.
    }
    this.githubReading = false;
    this.githubNow = feature;
    for (const runner of this.runners.values()) {
      runner.github(feature);
    }
  }

  /** The person chose "Load more". */
  loadMore(): void {
    if (this.screenNow === "list") {
      this.list?.loadMore();
    }
  }

  /** The follower of the session on screen, which takes the person's actions in it. */
  get follower(): Follower | undefined {
    return this.screenNow === "session" ? this.session : undefined;
  }

  private runnerFor(sessionId: string): ActionRunner {
    let runner = this.runners.get(sessionId);
    if (!runner) {
      runner = new ActionRunner({
        sessionId,
        clock: this.opts.clock,
        call: this.opts.callAction ?? ((tool, args) => this.opts.callTool(tool, args)),
        randomBytes: this.opts.randomBytes ?? (() => crypto.getRandomValues(new Uint8Array(16))),
        ...(this.opts.onAccepted ? { onAccepted: this.opts.onAccepted } : {}),
        ...(this.opts.onChanged ? { onChanged: this.opts.onChanged } : {}),
      });
      this.runners.set(sessionId, runner);
      if (this.githubNow !== "unknown") {
        runner.github(this.githubNow);
      }
    }
    return runner;
  }

  private follow(sessionId: string, title: string | null): void {
    const runner = this.runnerFor(sessionId);
    const session = new Follower({
      sessionId,
      runner,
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
    if (this.githubNow === "unknown" && this.onScreen) {
      void this.readGithub();
    }
  }
}
