/**
 * The values the rules of an action work on.
 *
 * This folder runs inside the page, from one bundled file: it imports nothing from the other
 * packages or from Node, uses no DOM, and reads no clock, id source or random source of its own.
 * The page passes the time, the click ids and the keys in with each event.
 *
 * The facts it needs from a read are declared here as small types of their own. The page's full
 * types (task 1.2) satisfy them structurally, so nothing here has to change when they land.
 */

/* -------------------------------------------------------------------------- */
/* What a read shows (design section 5.3, only the fields the rules use)      */
/* -------------------------------------------------------------------------- */

/** A turn as `kiro_view_activity` lists it. */
export interface ActivityTurn {
  readonly id: string;
  /** As the record says: queued, running, completed, failed, refused or cancelled. */
  readonly status: string;
  /** "person" or "github". Only a turn that a person started can be the effect of a follow-up. */
  readonly startedBy: string;
  /** The first 200 characters of what it was asked. */
  readonly asked: string;
  readonly reason: string | null;
  readonly startedAt: string | null;
}

/** A prompt on the session's queue. */
export interface ActivityQueued {
  readonly turnId: string;
  /** queued, delivered or failed. */
  readonly status: string;
  /** The first 200 characters of what it was asked. */
  readonly asked: string;
  readonly reason: string | null;
  readonly queuedAt: string;
}

/** The part of a `kiro_view_activity` answer that the rules read. */
export interface ActivityFacts {
  readonly session: { readonly status: string; readonly deleting: boolean };
  readonly turns: readonly ActivityTurn[];
  /** `omitted`: prompts that wait and are not listed. A prompt that is not listed is lost by a delete too. */
  readonly queue: { readonly items: readonly ActivityQueued[]; readonly omitted?: number };
}

/** The part of the session's record (`kiro_get_session`) that the rules read. */
export interface RecordFacts {
  readonly links?: ReadonlyArray<{ readonly pr: string }>;
  readonly waits?: ReadonlyArray<{ readonly pr: string }>;
}

/* -------------------------------------------------------------------------- */
/* Actions and calls                                                          */
/* -------------------------------------------------------------------------- */

/** The six actions: send a follow-up, delete the session, link, unlink, wait, stop waiting. */
export type ActionKind = "send" | "delete" | "link" | "unlink" | "wait" | "stop";

export type ToolName =
  | "kiro_send_prompt"
  | "kiro_delete_session"
  | "kiro_link_pull_request"
  | "kiro_unlink_pull_request"
  | "kiro_wait_for_pull_request"
  | "kiro_stop_waiting_for_pull_request";

/** The arguments of a call. `prompt` and `whenBusy` are for a follow-up, `pr` for the others. */
export interface CallArguments {
  readonly sessionId: string;
  readonly idempotencyKey: string;
  readonly prompt?: string;
  readonly whenBusy?: "queue";
  readonly pr?: string;
}

/** A call the page has to make. It is made on a click or a retry, never otherwise. */
export interface Call {
  readonly clickId: string;
  readonly tool: ToolName;
  readonly arguments: CallArguments;
}

/** How a call failed, as the page saw it. */
export type CallFailure =
  /** The tool answered with `isError`: the text of its content. */
  | { readonly kind: "tool-error"; readonly text: string }
  /** A JSON-RPC error, for instance `insufficient_scope`: its message. */
  | { readonly kind: "protocol-error"; readonly message: string }
  /** The connection dropped, or the host removed the call, before an answer. */
  | { readonly kind: "lost" };

/* -------------------------------------------------------------------------- */
/* The state                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Where a click stands.
 * - `sending`: the call is out. The same button does nothing (SV-47).
 * - `accepted`: the call answered or a read shows the effect. Final (SV-57).
 * - `refused`: an error that says the call was not carried out. Final unless the call answers.
 * - `unconfirmed`: no answer, a lost connection, or a call still running on the server. Also a
 *   retry that was refused: it does not say what became of the first attempt.
 */
export type ClickStage = "sending" | "accepted" | "refused" | "unconfirmed";

/** How an accepted click was accepted. */
export type AcceptedBy = "answer" | "read";

/**
 * Where an accepted follow-up stands. `waiting`: queued or about to start, so the text is kept.
 * `started`: its turn runs, the text is dropped. `failed`: it will not run, `reason` says why
 * and the text is kept so that it can be offered again.
 */
export type FollowUpPhase = "waiting" | "started" | "failed";

export interface Click {
  readonly id: string;
  /** The idempotency key of this click, used by every retry of it and by nothing else. */
  readonly key: string;
  readonly action: ActionKind;
  /** What the same button means: action and target. At most one click per slot is in flight. */
  readonly slot: string;
  /** A follow-up's text, exactly as typed. Null once its turn started, and for other actions. */
  readonly text: string | null;
  /** The pull request as it is sent, `owner/repo#n` in the case it was typed. */
  readonly pr: string | null;
  /** The pull request compared as `owner/repo#n` in lower case. */
  readonly prKey: string | null;
  /** The pull request as the server's record or answer spells it, for the note. */
  readonly ref: string | null;
  readonly clickedAt: number;
  /**
   * When the click became accepted, on the page's clock: the time of the read that showed its
   * effect, or the time the answer came (the answer's event says so). Null before, and for an
   * answer that did not say when. The card needs it to tell a wait that is over from one that a
   * read has not shown yet.
   */
  readonly acceptedAt: number | null;
  /**
   * A click on a pull request that has nothing more to say: a record read after it was accepted
   * showed its effect, two such reads in a row showed the opposite (the record decides), or a
   * newer click on pull requests was made. Final. Always false for a follow-up and a delete.
   */
  readonly finished: boolean;
  /**
   * An accepted click on a pull request that a record read sent after it was accepted has decided:
   * the read showed its effect, or two such reads in a row showed the opposite. Until then an
   * Unlink or a Stop waiting of the same pull request does nothing (SV-47): the record still lists
   * it, and a second press would be a second call. Unlike `finished`, a newer click does not set it.
   */
  readonly decided: boolean;
  /**
   * When a record read, sent after the click was accepted, first showed the opposite of its
   * effect. The card reads once more before it believes it (a read may not see a write yet).
   */
  readonly doubtedAt: number | null;
  /**
   * An accepted wait that two record reads in a row did not list: the pull request had likely
   * merged or closed already, which woke the session at once. Said until dismissed.
   */
  readonly notListed: boolean;
  /** When the latest attempt (the click or a retry) was sent. */
  readonly attemptAt: number;
  readonly attempts: number;
  readonly stage: ClickStage;
  /** The stage before an unconfirmed guess made this click accepted, to go back to. */
  readonly beforeGuess: "sending" | "unconfirmed" | null;
  readonly by: AcceptedBy | null;
  /** The turn this follow-up became. */
  readonly turnId: string | null;
  /** `answer`: the call named it. `guess`: a read showed a turn that looks like it. */
  readonly turnBy: "answer" | "guess" | null;
  readonly followUp: FollowUpPhase | null;
  /** Why it was refused or is not confirmed, or why the follow-up failed: a short code. */
  readonly reason: string | null;
  /** The server's own words for a refusal, cut to 300 characters. Shown as text, never in a note. */
  readonly detail: string | null;
}

/** A follow-up that was discarded while its effect was not known. See `discard`. */
export interface Ghost {
  readonly id: string;
  readonly text: string;
  readonly clickedAt: number;
  readonly discardedAt: number;
}

/** One accepted action, as the note lists it. */
export interface NoteEntry {
  readonly clickId: string;
  readonly sessionId: string;
  readonly action: ActionKind;
  /** From the server's record or answer; null while not known. */
  readonly turnId: string | null;
  readonly ref: string | null;
}

/**
 * What a delete would end, as the card knows it: the work of a running turn (Kiro stops at once),
 * the prompts that wait in the queue, and the waits for pull requests. The transcript is always
 * lost. A link is not: it stays tied to the session.
 */
export interface Lost {
  readonly turn: boolean;
  readonly prompts: number;
  readonly waits: number;
}

export interface SessionFacts {
  /** The session's status, or `not-found`. */
  readonly status: string;
  readonly deleting: boolean;
  /**
   * The server's activity says whether the session is being deleted (SV-53). False for a server
   * whose answer has no `deleting`: it cannot show a delete that was accepted, so none is offered.
   */
  readonly deletes: boolean;
  /** The prompts that wait in the queue, listed or not. */
  readonly prompts: number;
  /** The start time of the read that said so. */
  readonly at: number;
}

/**
 * Whether the deployment has the GitHub feature, as `kiro_capabilities` said when the card opened.
 * `unknown`: not read yet. `failed`: the read failed. Pull requests are offered only when `on`: a
 * link on a deployment without it is accepted and wakes nothing, so a card that was not told
 * must not say that it does.
 */
export type GithubFeature = "unknown" | "on" | "off" | "failed";

export interface ActionsState {
  readonly sessionId: string;
  readonly github: GithubFeature;
  /** Null until the first read says. Nothing is offered until then. */
  readonly session: SessionFacts | null;
  /** The pull requests of the latest record, compared keys. Null until a record is read. */
  readonly record: {
    readonly links: readonly string[];
    readonly waits: readonly string[];
    readonly at: number;
  } | null;
  /** For each turn id any read has named, the start time of the earliest read that did. */
  readonly seen: ReadonlyArray<{ readonly id: string; readonly at: number }>;
  /** Oldest first. */
  readonly clicks: readonly Click[];
  readonly ghosts: readonly Ghost[];
  /** Which click (or ghost) each turn is taken as the effect of, and on what ground. */
  readonly claims: ReadonlyArray<{
    readonly turnId: string;
    readonly by: string;
    readonly source: "answer" | "guess";
  }>;
  /** Every click id and key ever used, so that none is used twice. */
  readonly usedClickIds: readonly string[];
  readonly usedKeys: readonly string[];
  /** The line that opens the delete is open: the click on Delete now may go. */
  readonly deleteArmed: boolean;
  /**
   * What the person is shown: what would be lost, from an activity read and a record read that
   * were both sent after the line was opened. Null while it is not open, and while those reads
   * have not both answered: the box then says that it is reading, and offers no Delete now.
   */
  readonly deleteLost: Lost | null;
  /** When the line was opened, on the page's clock. Null when it is not open. */
  readonly deleteSince: number | null;
  /** A read sent after the line was opened failed, and what would be lost is not known yet. */
  readonly deleteFailed: boolean;
  /**
   * The line was closed by the card, because what would be lost changed while it was open. Said
   * until the person opens or closes it. False otherwise.
   */
  readonly deleteChanged: boolean;
  /** The last ten accepted actions, oldest first. */
  readonly log: readonly NoteEntry[];
}

/* -------------------------------------------------------------------------- */
/* What the card says                                                         */
/* -------------------------------------------------------------------------- */

/** What the session does with a follow-up: runs it now, or after what is in front of it. */
export type SendTiming = "now" | "after-turn" | "after-queue";

/** A button a follow-up that has not started may offer. */
export type Offer = "retry" | "discard" | "send-again" | "copy" | "dismiss";

/** How a click stands, in words for a person, and what the card then offers for its text. */
export interface ClickWords {
  /** One sentence or two. They carry the meaning alone: the tone only colours them. */
  readonly words: string;
  readonly tone: "neutral" | "ok" | "warn" | "bad";
  readonly offers: readonly Offer[];
  /** The offers that are shown and do nothing now (they wait for another click to end): a button that says why in `note`. */
  readonly held: readonly Offer[];
  /** A second line that says what a button does, or null. */
  readonly note: string | null;
  /** The server's own words for a refusal, to show as text under `words`. */
  readonly detail: string | null;
}

/** What a tool call gave back, as far as the rules read it: see `outcomeEvent`. */
export interface CallOutcome {
  readonly isError: boolean;
  /** `structuredContent`, or the JSON of the first text block, or undefined. */
  readonly payload: unknown;
  /** The first text block: an error's message. */
  readonly text: string;
}

/* -------------------------------------------------------------------------- */
/* Events and results                                                         */
/* -------------------------------------------------------------------------- */

interface ClickBase {
  readonly type: "click";
  readonly clickId: string;
  /** A key that no other click has, see {@link isValidKey}. */
  readonly key: string;
  readonly now: number;
}

export type ClickEvent =
  | (ClickBase & { readonly action: "send"; readonly text: string })
  | (ClickBase & { readonly action: "delete" })
  | (ClickBase & {
      readonly action: "link" | "unlink" | "wait" | "stop";
      /** `owner/repo#n` or a github.com pull request address. */
      readonly pr: string;
    });

export type ActionEvent =
  | ClickEvent
  | { readonly type: "github"; readonly feature: GithubFeature }
  | {
      readonly type: "arm-delete";
      /**
       * When the line was opened. What would be lost is then taken only from reads sent after it.
       * Without it, from the reads the card has (a test of the rules alone).
       */
      readonly now?: number;
    }
  /** A read of the session, sent at `startedAt`, failed. */
  | { readonly type: "read-failed"; readonly startedAt: number }
  | { readonly type: "disarm-delete" }
  | {
      readonly type: "answered";
      readonly clickId: string;
      /** The turn the answer names. Null for an answer without one, and for a raw task handle. */
      readonly turnId?: string | null;
      /** The pull request as the answer's `link` or `wait` spells it. */
      readonly pr?: string | null;
      /** When the answer came, on the page's clock. */
      readonly now?: number;
    }
  | {
      readonly type: "failed";
      readonly clickId: string;
      readonly failure: CallFailure;
      /**
       * Which attempt of the click the call was (`Click.attempts` when it was sent). An error of
       * an attempt that Try again has since replaced says nothing about the new one.
       */
      readonly attempt?: number;
    }
  | {
      readonly type: "read";
      /** When the read was sent, not when it answered. */
      readonly startedAt: number;
      readonly activity?: ActivityFacts;
      readonly record?: RecordFacts;
      /** The read was answered "not found". */
      readonly notFound?: boolean;
      /** The activity had a `deleting` field. Absent means that it had. */
      readonly deletes?: boolean;
    }
  | { readonly type: "tick"; readonly now: number }
  | { readonly type: "retry"; readonly clickId: string; readonly now: number }
  | { readonly type: "discard"; readonly clickId: string; readonly now: number }
  | { readonly type: "dismiss"; readonly clickId: string };

/** Why an event changed nothing. */
export type Ignored =
  | "duplicate"
  | "bad-key"
  | "busy"
  | "not-offered"
  | "not-armed"
  | "empty-text"
  | "bad-pr"
  | "unknown-click"
  | "not-retryable"
  | "not-discardable"
  | "not-dismissable"
  /** The error is of an attempt that a retry has replaced. */
  | "stale"
  /** The click is already accepted or refused: a later answer or error changes nothing. */
  | "settled";

export interface StepResult {
  readonly state: ActionsState;
  /** The calls to make now. At most one, and only for a click or a retry. */
  readonly calls: readonly Call[];
  readonly ignored?: Ignored;
}
