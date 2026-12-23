/**
 * What each run (one walk of the view) knows, kept in memory and written to
 * results/<start>.runs.json at every change. The run id is the view's key: a
 * reloaded view asks for its state with it and carries on where it was.
 */

import { randomBytes } from "node:crypto";
import { makeWords, type Words } from "./words.ts";

export interface RunEvent {
  at: string;
  kind: string;
  step: string | undefined;
  data: Record<string, unknown>;
}

export interface Run {
  id: string;
  createdAt: string;
  words: Words;
  /** Made by the view and sent here with kind "note", so no tool result ever carries it. */
  noteWord: string | undefined;
  events: RunEvent[];
}

/** What the model said probe_report. */
export interface ModelReport {
  at: string;
  words: string[];
}

export interface Snapshot {
  startedAt: string;
  runs: Run[];
  reports: ModelReport[];
}

/** What the view gets back to carry on: no word in it. */
export interface RunState {
  step: string;
  answers: Record<string, string>;
  skipped: string[];
  /** The kinds of record the run has, so a reloaded view knows what it already did. */
  seen: string[];
}

export const FIRST_STEP = "label";

export class RunStore {
  readonly #runs = new Map<string, Run>();
  readonly #reports: ModelReport[] = [];
  readonly #startedAt: string;
  readonly #now: () => Date;
  readonly #onChange: (snapshot: Snapshot) => void;

  constructor(options: { now?: () => Date; onChange?: (snapshot: Snapshot) => void } = {}) {
    this.#now = options.now ?? (() => new Date());
    this.#onChange = options.onChange ?? (() => {});
    this.#startedAt = this.#now().toISOString();
  }

  /** A new run with its own words. */
  open(): Run {
    const taken = new Set<string>();
    for (const run of this.#runs.values()) {
      for (const word of Object.values(run.words)) {
        taken.add(word);
      }
      if (run.noteWord) {
        taken.add(run.noteWord);
      }
    }
    const run: Run = {
      id: randomBytes(9).toString("base64url"),
      createdAt: this.#now().toISOString(),
      words: makeWords(undefined, taken),
      noteWord: undefined,
      events: [],
    };
    this.#runs.set(run.id, run);
    this.#changed();
    return run;
  }

  get(id: string | undefined): Run | undefined {
    return id === undefined ? undefined : this.#runs.get(id);
  }

  /** Add what the view measured or the person answered. An unknown run is ignored. */
  record(
    runId: string,
    kind: string,
    step: string | undefined,
    data: Record<string, unknown>,
  ): boolean {
    const run = this.#runs.get(runId);
    if (!run) {
      return false;
    }
    if (kind === "resume") {
      // What the host did: it opened the view again. Keep the step the run had reached.
      data = { ...data, from: this.state(runId)?.step };
    }
    if (kind === "note" && typeof data.word === "string") {
      run.noteWord = data.word;
    }
    run.events.push({ at: this.#now().toISOString(), kind, step, data });
    this.#changed();
    return true;
  }

  state(runId: string): RunState | undefined {
    const run = this.#runs.get(runId);
    if (!run) {
      return undefined;
    }
    let step = FIRST_STEP;
    const answers: Record<string, string> = {};
    const skipped: string[] = [];
    for (const event of run.events) {
      const d = event.data;
      if (event.kind === "progress" && typeof d.step === "string") {
        step = d.step;
      } else if (event.kind === "answer" && typeof d.q === "string" && typeof d.a === "string") {
        answers[d.q] = d.a;
      } else if (event.kind === "skip" && typeof d.step === "string") {
        skipped.push(d.step);
      }
    }
    return { step, answers, skipped, seen: [...new Set(run.events.map((e) => e.kind))] };
  }

  addReport(words: string[]): void {
    this.#reports.push({ at: this.#now().toISOString(), words });
    this.#changed();
  }

  snapshot(): Snapshot {
    return { startedAt: this.#startedAt, runs: [...this.#runs.values()], reports: this.#reports };
  }

  #changed(): void {
    this.#onChange(this.snapshot());
  }
}
