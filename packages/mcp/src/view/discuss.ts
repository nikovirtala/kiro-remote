/**
 * **Discuss in chat** (design section 5.5): what a click on a turn sends to the conversation, and
 * what the one button says afterwards.
 *
 * The message is built by `discussMessage` from two ids and fixed words, and by nothing else
 * (SV-23). It goes only for a click (SV-22), one for each click (SV-59).
 *
 * The host answers almost at once, before the person has approved the message, so the answer
 * alone cannot keep a second press out. The button is inert for {@link HOLD_MS} after each press,
 * however fast the host answered, and for as long as the host has not answered. A double click, a
 * double tap and a held key then send one message. The button never says that the message was
 * sent or approved (SV-60): "Passed to Claude" is all it says of a message that the host took.
 * The host has {@link MESSAGE_TIMEOUT_MS} to answer, as for the card's other calls. When that is
 * up the card does not know whether the message arrived, and says "Not confirmed".
 *
 * This is state without DOM. It is kept by the page for as long as the page lives, so the button
 * stays as it was when a read redraws the turn and when the person leaves the session and comes
 * back. A page that is loaded anew has forgotten it, which the design accepts.
 */

import { CALL_TIMEOUT_MS, discussMessage } from "./actions/index.ts";
import type { Clock } from "./follower.ts";

/** How long the button is inert after a press, and says "Passed to Claude". */
export const HOLD_MS = 3_000;

/** What the one button says. Every word is drawn, one visible, so that the button keeps the size of the longest. */
export const DISCUSS_WORDS = {
  ask: "Discuss in chat",
  passed: "Passed to Claude",
  again: "Ask again",
  refused: "Claude didn\u2019t take it. Try again",
  /** The host has not answered within the limit: the message may have arrived. */
  unknown: "Not confirmed. Ask again",
} as const;

/**
 * The code of the SDK's `RequestTimeout`, the host not answering within the limit given to the
 * call: `SdkErrorCode.RequestTimeout` of `@modelcontextprotocol/client` 2, which ext-apps is built
 * on and which throws every timeout as an `SdkError` with it. The JSON-RPC number -32001 of the
 * 1.x SDK is not a timeout here: it can only be an error that the host answered with (2025 servers
 * use it for "Session not found"), and that is a message the host did not take.
 */
const REQUEST_TIMEOUT_CODE = "REQUEST_TIMEOUT";

/** How long the host has to answer a message: a host may first ask the person, as for the card's other calls. */
export const MESSAGE_TIMEOUT_MS = CALL_TIMEOUT_MS;

export type DiscussWord = keyof typeof DISCUSS_WORDS;

/** What the button of one turn shows now. */
export interface DiscussView {
  readonly word: DiscussWord;
  /** A press does nothing now. */
  readonly inert: boolean;
}

export interface DiscussOptions {
  clock: Clock;
  /**
   * Hand a message to the host: a user message with this text, and this long to answer. Rejects
   * when the host or the connection fails, and with the SDK's timeout error (code
   * `REQUEST_TIMEOUT`) when the time is up.
   */
  send(text: string, timeoutMs: number): Promise<object | undefined>;
  /** What the person sees may have changed: redraw. `taken`, `not-taken` and `unknown` are the outcome. */
  changed(event: "pressed" | "ready" | "taken" | "not-taken" | "unknown"): void;
}

interface Stage {
  /** The host has not answered the last message. */
  pending: boolean;
  /** How the last message ended: taken, or not. Null before the first answer, and when the time was up. */
  taken: boolean | null;
  /** The time was up with no answer: whether the message arrived is not known. */
  unknown: boolean;
  /** A press does nothing before this time. */
  until: number;
}

export class Discuss {
  private readonly stages = new Map<string, Stage>();
  private readonly opts: DiscussOptions;

  constructor(opts: DiscussOptions) {
    this.opts = opts;
  }

  /** What the button of this turn shows at `now`. */
  view(sessionId: string, turnId: string, now = this.opts.clock.now()): DiscussView {
    const stage = this.stages.get(`${sessionId}/${turnId}`);
    if (!stage) {
      return { word: "ask", inert: false };
    }
    const inert = stage.pending || now < stage.until;
    if (stage.pending) {
      return { word: "passed", inert };
    }
    if (stage.unknown) {
      return { word: "unknown", inert };
    }
    if (stage.taken === false) {
      // The refusal is said at once, and the button waits out its time before it tries again.
      return { word: "refused", inert };
    }
    return { word: now < stage.until ? "passed" : "again", inert };
  }

  /**
   * The person pressed the button. True when a message was handed to the host. The stage is set
   * before the call, so a second press that comes before the first has answered finds it inert.
   */
  click(sessionId: string, turnId: string): boolean {
    const message = discussMessage(sessionId, turnId);
    const key = `${sessionId}/${turnId}`;
    const now = this.opts.clock.now();
    if (message === null || this.view(sessionId, turnId, now).inert) {
      return false;
    }
    const stage: Stage = { pending: true, taken: null, unknown: false, until: now + HOLD_MS };
    this.stages.set(key, stage);
    this.opts.changed("pressed");
    this.opts.clock.setTimeout(() => this.opts.changed("ready"), HOLD_MS);
    this.opts.send(message, MESSAGE_TIMEOUT_MS).then(
      (outcome) =>
        this.settle(stage, (outcome as { isError?: unknown } | undefined)?.isError !== true),
      (thrown: unknown) =>
        thrown !== null &&
        typeof thrown === "object" &&
        (thrown as { code?: unknown }).code === REQUEST_TIMEOUT_CODE
          ? this.settleUnknown(stage)
          : this.settle(stage, false),
    );
    return true;
  }

  /** No answer within the limit. The message may have arrived, so the button does not say that it did not. */
  private settleUnknown(stage: Stage): void {
    stage.pending = false;
    stage.unknown = true;
    this.opts.changed("unknown");
  }

  private settle(stage: Stage, taken: boolean): void {
    stage.pending = false;
    stage.taken = taken;
    this.opts.changed(taken ? "taken" : "not-taken");
  }
}
