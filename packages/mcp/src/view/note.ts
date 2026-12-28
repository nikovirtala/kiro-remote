/**
 * The note for the model (design section 5.5, "Telling the model"): what the card leaves the host
 * with `ui/update-model-context` after an accepted action, so that the model can find out what
 * the person did here. It starts no turn.
 *
 * The words of each kind of action are in one place, `describe` in `actions/words.ts`, so a new
 * action adds its words there and nowhere else. This module only decides when a note goes:
 *
 * - after each accepted action, from the runner's `onAccepted` (SV-38);
 * - again when the turn id of an entry that is in the note becomes known or changes, from the
 *   runner's `onChanged`, and not otherwise. A note whose words are the last ones sent is not sent;
 * - listing the last ten actions since the card was opened, over all its sessions (SV-40);
 * - never with a word from a session or a person (SV-39), which `noteText` sees to;
 * - until the host refuses one: then no more are sent, and the action stands (SV-38). A host
 *   that does not take notes at all is never sent one.
 *
 * Each note replaces the one before, so only the newest matters. A note that is still on its way
 * (the host may be asking the person) is not overtaken by a second request: the second waits, and
 * when the first has answered the newest note is sent once.
 */

import {
  type ActionsState,
  type Click,
  NOTE_ACTIONS,
  type NoteEntry,
  noteText,
} from "./actions/index.ts";

export interface NoteOptions {
  /** Whether the host takes notes (`hostCapabilities.updateModelContext`). Asked at each action. */
  available(): boolean;
  /** Hand the host a note. Rejects, or answers `isError`, when the host refuses it. */
  send(text: string): Promise<object | undefined>;
}

export class NoteSender {
  /** Click ids in the order the actions were accepted, across every session of the card. */
  private order: string[] = [];
  /** The latest log of each session, from its rules. A later read may add a turn id to an entry. */
  private readonly logs = new Map<string, readonly NoteEntry[]>();
  private refusedNow = false;
  private sending = false;
  private waiting: string | null = null;
  /** The words of the note that was last handed over, so that the same words are not sent twice. */
  private last: string | null = null;
  /** The turn id of each entry in the note that was last handed over, by click id. */
  private told = new Map<string, string | null>();

  private readonly opts: NoteOptions;

  constructor(opts: NoteOptions) {
    this.opts = opts;
  }

  /** The host has refused a note: none is sent any more. */
  get refused(): boolean {
    return this.refusedNow;
  }

  /** The note as it stands now, or null when nothing was done. */
  text(): string | null {
    return noteText(this.entries());
  }

  /** An action was accepted. This is `RunnerOptions.onAccepted`. */
  accepted(click: Click, state: ActionsState): void {
    this.logs.set(state.sessionId, state.log);
    if (!this.order.includes(click.id)) {
      this.order.push(click.id);
    }
    const text = this.text();
    if (text === null || this.refusedNow || !this.opts.available()) {
      return;
    }
    this.offer(text);
  }

  /**
   * A read or an answer changed an action's state. The note is sent again only when an entry that
   * the last note carried has a turn id now that it did not have then, or a different one. This is
   * `RunnerOptions.onChanged`.
   */
  changed(state: ActionsState): void {
    this.logs.set(state.sessionId, state.log);
    if (this.refusedNow || !this.opts.available() || this.told.size === 0) {
      return;
    }
    const entries = this.entries();
    const moved = entries.some(
      (e) => e.turnId !== null && this.told.has(e.clickId) && this.told.get(e.clickId) !== e.turnId,
    );
    const text = noteText(entries);
    if (moved && text !== null) {
      this.offer(text);
    }
  }

  /** The entries in the order they were accepted, ten at most, with what each session's rules know now. */
  private entries(): NoteEntry[] {
    const byClick = new Map<string, NoteEntry>();
    for (const log of this.logs.values()) {
      for (const entry of log) {
        byClick.set(entry.clickId, entry);
      }
    }
    // An action that the rules took back is gone from its log, and from the order.
    this.order = this.order.filter((id) => byClick.has(id));
    return this.order.flatMap((id) => byClick.get(id) ?? []).slice(-NOTE_ACTIONS);
  }

  private offer(text: string): void {
    // The note replaces the one before: the same words say nothing new.
    if (text === this.last) {
      return;
    }
    this.last = text;
    this.told = new Map(this.entries().map((e) => [e.clickId, e.turnId]));
    this.send(text);
  }

  /** Hand the host this note, or keep it for when the one that is out has answered. */
  private send(text: string): void {
    if (this.sending) {
      this.waiting = text;
      return;
    }
    this.sending = true;
    let refused = false;
    this.opts
      .send(text)
      .then(
        (outcome) => {
          refused = (outcome as { isError?: unknown } | undefined)?.isError === true;
        },
        () => {
          refused = true;
        },
      )
      .then(() => {
        this.sending = false;
        if (refused) {
          this.refusedNow = true;
          this.waiting = null;
          return;
        }
        const next = this.waiting;
        this.waiting = null;
        if (next !== null) {
          this.send(next);
        }
      });
  }
}
