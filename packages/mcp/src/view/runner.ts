/**
 * What runs a click: the one module that takes an action from the person's click to its end.
 *
 * The rules of an action (`actions/`) decide what a click becomes, what counts as its effect and
 * what an error means. This module carries them out: it makes the key and the click's id, makes
 * the call and gives it its time, turns the answer or the rejection into an event, offers Try
 * again and Discard, and asks the follower to read the session at once after a call is sent and
 * again when the action is accepted (SV-45). It is the same for every action: a follow-up now,
 * pull requests (task 2.4) and a delete (task 3.3) differ in what the page lets the person click
 * and in nothing here.
 *
 * It makes a call only for a click or a retry (SV-29), one call for each (SV-36, SV-47), and
 * never touches the DOM. A runner lives as long as the page does, one for each session, so that a
 * call that is under way when the person leaves the session is still known when they come back.
 */

import {
  type ActionEvent,
  type ActionsState,
  CALL_TIMEOUT_MS,
  type Call,
  type Click,
  createState,
  failureOf,
  type GithubFeature,
  type Ignored,
  newIdempotencyKey,
  outcomeEvent,
  step,
} from "./actions/index.ts";
import type { Clock } from "./follower.ts";
import type { ToolOutcome } from "./wire.ts";

/** What a read tells the rules: when it was sent, and what it answered. */
export type ReadParts = Omit<Extract<ActionEvent, { type: "read" }>, "type">;

export interface RunnerOptions {
  sessionId: string;
  clock: Clock;
  /** Make a call, giving the host this long to answer. Rejects when the host or the connection fails. */
  call(tool: string, args: Record<string, unknown>, timeoutMs: number): Promise<ToolOutcome>;
  /** At least 16 random bytes, from the page's own source. A new key and a new click id use 16 each. */
  randomBytes(): ArrayLike<number>;
  /**
   * Where an accepted action is known: called once when a click becomes accepted, and again if it
   * was accepted on a guess that a later answer took back and it is then accepted anew. The note
   * for the model (task 2.3) is sent from here.
   */
  onAccepted?(click: Click, state: ActionsState): void;
  /**
   * Called after every event, once `onAccepted` has been told what it is to be told, with the state
   * as it is. The note for the model hears here that a turn id became known or changed.
   */
  onChanged?(state: ActionsState): void;
}

/** What the follower that shows the session gives the runner, while there is one. */
export interface RunnerLinks {
  /** The state changed. */
  changed(state: ActionsState): void;
  /** Read the session at once: an action was sent, or accepted. */
  wake(why: "sent" | "accepted"): void;
}

export class ActionRunner {
  private current: ActionsState;
  private links: RunnerLinks | null = null;
  private timer: unknown;
  /** The clicks that `onAccepted` has been told of and that are still accepted. */
  private readonly told = new Set<string>();
  private readonly opts: RunnerOptions;

  constructor(opts: RunnerOptions) {
    this.opts = opts;
    this.current = createState(opts.sessionId);
  }

  get state(): ActionsState {
    return this.current;
  }

  /** Let a follower show this runner's state and hear what it asks for. */
  attach(links: RunnerLinks): void {
    this.links = links;
  }

  /** The follower has gone: calls that are under way go on, and their answers are kept. */
  detach(links: RunnerLinks): void {
    if (this.links === links) {
      this.links = null;
    }
  }

  /** The person chose Send, with this text as it was typed. Null when a call was made. */
  send(text: string): Ignored | null {
    const now = this.opts.clock.now();
    const clickId = this.fresh("click.");
    const key = newIdempotencyKey(this.opts.randomBytes());
    return this.apply({ type: "click", clickId, key, action: "send", text, now }, true);
  }

  /**
   * The person chose Link, Unlink, Wait or Stop for this pull request, as an address or as
   * `owner/repo#n`. Null when a call was made. Each click has a key of its own (SV-36), and the
   * same button for the same pull request does nothing until its click has ended (SV-47).
   */
  pull(action: "link" | "unlink" | "wait" | "stop", pr: string): Ignored | null {
    const now = this.opts.clock.now();
    const clickId = this.fresh("click.");
    const key = newIdempotencyKey(this.opts.randomBytes());
    return this.apply({ type: "click", clickId, key, action, pr, now }, true);
  }

  /** The person opened the delete: what would be lost is held until it is closed or changes. */
  armDelete(): Ignored | null {
    return this.apply({ type: "arm-delete", now: this.opts.clock.now() }, false);
  }

  /** The person closed the delete, or left the session. */
  disarmDelete(): Ignored | null {
    return this.apply({ type: "disarm-delete" }, false);
  }

  /**
   * The person chose Delete now. It goes only while the delete is open (armed), and makes one call
   * with a key of its own (SV-35, SV-36). Null when a call was made.
   */
  delete(): Ignored | null {
    const now = this.opts.clock.now();
    const clickId = this.fresh("click.");
    const key = newIdempotencyKey(this.opts.randomBytes());
    return this.apply({ type: "click", clickId, key, action: "delete", now }, true);
  }

  /** What `kiro_capabilities` said about the GitHub feature. It is read once, by the page, for every session. */
  github(feature: GithubFeature): void {
    this.apply({ type: "github", feature }, false);
  }

  /** The person chose Try again: the same call with the same key and text. */
  retry(clickId: string): Ignored | null {
    return this.apply({ type: "retry", clickId, now: this.opts.clock.now() }, true);
  }

  /**
   * The person chose Send again on a follow-up that was refused or did not run: its text goes out
   * as a new click with a key of its own. The old click stays, with its text, until the new one
   * is taken: when the new send is refused (another click is still out) nothing is lost.
   */
  sendAgain(clickId: string): Ignored | null {
    const text = this.current.clicks.find((c) => c.id === clickId)?.text;
    if (typeof text !== "string") {
      return "unknown-click";
    }
    const ignored = this.send(text);
    if (ignored === null) {
      this.dismiss(clickId);
    }
    return ignored;
  }

  /** The person chose Discard on a click that was refused or is not confirmed. */
  discard(clickId: string): Ignored | null {
    return this.apply({ type: "discard", clickId, now: this.opts.clock.now() }, false);
  }

  /** The person has seen how a click ended and dismisses it. */
  dismiss(clickId: string): Ignored | null {
    return this.apply({ type: "dismiss", clickId }, false);
  }

  /**
   * A read of the session was answered. `startedAt` is when it was sent. The follower that made the
   * read puts the state in what it draws itself when it passes `notify` as false.
   */
  read(parts: ReadParts, notify = true): void {
    this.apply({ type: "tick", now: this.opts.clock.now() }, false, notify);
    this.apply({ type: "read", ...parts }, false, notify);
  }

  /** A read of the session, sent at `startedAt`, failed: a box that is reading says so. */
  readFailed(startedAt: number, notify = true): void {
    this.apply({ type: "read-failed", startedAt }, false, notify);
  }

  private fresh(prefix: string): string {
    return newIdempotencyKey(this.opts.randomBytes()).replace(/^view\./, prefix);
  }

  /** Give the rules one event and carry out what comes of it. Null when it changed something. */
  private apply(event: ActionEvent, sends: boolean, notify = true): Ignored | null {
    const result = step(this.current, event);
    if (result.state !== this.current) {
      this.current = result.state;
      if (notify) {
        this.links?.changed(this.current);
      }
    }
    for (const call of result.calls) {
      this.dispatch(call);
    }
    this.report();
    this.arm();
    if (sends && result.calls.length > 0) {
      this.links?.wake("sent");
    }
    return result.ignored ?? null;
  }

  /** Make the call, and give its answer or its rejection to the rules. */
  private dispatch(call: Call): void {
    const attempt = this.current.clicks.find((c) => c.id === call.clickId)?.attempts ?? 1;
    this.opts
      .call(call.tool, { ...call.arguments }, CALL_TIMEOUT_MS)
      .then(
        (outcome) => outcomeEvent(call.clickId, outcome),
        (thrown: unknown): ActionEvent => ({
          type: "failed",
          clickId: call.clickId,
          failure: failureOf(thrown),
        }),
      )
      .then((event) =>
        this.apply(
          event.type === "failed"
            ? { ...event, attempt }
            : event.type === "answered"
              ? { ...event, now: this.opts.clock.now() }
              : event,
          false,
        ),
      );
  }

  /** Tell what became accepted since the last event: the one place it is known. */
  private report(): void {
    let accepted = false;
    for (const click of this.current.clicks) {
      if (click.stage === "accepted") {
        if (!this.told.has(click.id)) {
          this.told.add(click.id);
          accepted = true;
          this.opts.onAccepted?.(click, this.current);
        }
      } else {
        this.told.delete(click.id);
      }
    }
    this.opts.onChanged?.(this.current);
    if (accepted) {
      this.links?.wake("accepted");
    }
  }

  /** Wake for the earliest call that will have gone unanswered for too long. */
  private arm(): void {
    if (this.timer !== undefined) {
      this.opts.clock.clearTimeout(this.timer);
      this.timer = undefined;
    }
    let due = Number.POSITIVE_INFINITY;
    for (const c of this.current.clicks) {
      if (c.stage === "sending") {
        due = Math.min(due, c.attemptAt + CALL_TIMEOUT_MS);
      }
    }
    if (due === Number.POSITIVE_INFINITY) {
      return;
    }
    const wait = Math.max(0, due - this.opts.clock.now());
    this.timer = this.opts.clock.setTimeout(() => {
      this.timer = undefined;
      this.apply({ type: "tick", now: this.opts.clock.now() }, false);
    }, wait);
  }
}
