/**
 * A driver for the rules of an action: it holds the state and a clock, feeds events to `step`
 * and keeps every call and every result, so that a test reads as a sequence of clicks, answers
 * and reads.
 */

import {
  type ActionEvent,
  type ActionsState,
  type ActivityFacts,
  type ActivityQueued,
  type ActivityTurn,
  type Call,
  type CallFailure,
  type Click,
  createState,
  type RecordFacts,
  type StepResult,
  step,
} from "../src/view/actions/index.ts";

const BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A valid id (a ULID) for a number. */
export function id(n: number): string {
  const a = BASE32[Math.floor(n / 32) % 32] as string;
  const b = BASE32[n % 32] as string;
  return `01MAPK8SH6V2AHZ7HHZQ9E${"W"}${"Z"}${a}${b}`;
}

export const S1 = id(1);
export const T1 = id(2);
export const T2 = id(3);
export const T3 = id(4);

export function turn(
  turnId: string,
  asked: string,
  extra: Partial<ActivityTurn> = {},
): ActivityTurn {
  return {
    id: turnId,
    status: "running",
    startedBy: "person",
    asked,
    reason: null,
    startedAt: "2026-12-25T12:00:00.000Z",
    ...extra,
  };
}

export function queued(
  turnId: string,
  asked: string,
  extra: Partial<ActivityQueued> = {},
): ActivityQueued {
  return {
    turnId,
    status: "queued",
    asked,
    reason: null,
    queuedAt: "2026-12-25T12:00:00.000Z",
    ...extra,
  };
}

export function activity(
  parts: {
    status?: string;
    deleting?: boolean;
    turns?: ActivityTurn[];
    queue?: ActivityQueued[];
  } = {},
): ActivityFacts {
  return {
    session: { status: parts.status ?? "idle", deleting: parts.deleting ?? false },
    turns: parts.turns ?? [],
    queue: { items: parts.queue ?? [] },
  };
}

export function record(links: string[] = [], waits: string[] = []): RecordFacts {
  return { links: links.map((pr) => ({ pr })), waits: waits.map((pr) => ({ pr })) };
}

export const lost: CallFailure = { kind: "lost" };
export function toolError(text: string): CallFailure {
  return { kind: "tool-error", text };
}

export class Card {
  state: ActionsState;
  now = 1_000_000;
  readonly calls: Call[] = [];
  readonly results: StepResult[] = [];
  private n = 0;

  /** A card of a deployment with the GitHub feature, as `kiro_capabilities` said; `github` says otherwise. */
  constructor(sessionId: string = S1, github: "on" | "off" | "failed" | "unknown" = "on") {
    this.state = createState(sessionId);
    if (github !== "unknown") {
      this.send({ type: "github", feature: github });
    }
  }

  /** Move the clock. */
  advance(ms: number): this {
    this.now += ms;
    return this;
  }

  send(event: ActionEvent): StepResult {
    const result = step(this.state, event);
    this.state = result.state;
    this.calls.push(...result.calls);
    this.results.push(result);
    return result;
  }

  /** The next click's id and key. */
  private ids(): { clickId: string; key: string } {
    this.n += 1;
    return { clickId: `click-${this.n}`, key: `key-${this.n}` };
  }

  click(
    action: "send" | "delete" | "link" | "unlink" | "wait" | "stop",
    arg?: string,
    ids: { clickId?: string; key?: string } = {},
  ): StepResult & { clickId: string; key: string } {
    const made = this.ids();
    const clickId = ids.clickId ?? made.clickId;
    const key = ids.key ?? made.key;
    const base = { type: "click" as const, clickId, key, now: this.now };
    const result =
      action === "send"
        ? this.send({ ...base, action, text: arg as string })
        : action === "delete"
          ? this.send({ ...base, action })
          : this.send({ ...base, action, pr: arg as string });
    return { ...result, clickId, key };
  }

  /** The two clicks of a delete. */
  deleteTwice(): StepResult & { clickId: string; key: string } {
    this.send({ type: "arm-delete" });
    return this.click("delete");
  }

  /** The call answered, now: the runner stamps an answer with its clock. */
  answer(clickId: string, turnId?: string | null, pr?: string | null): StepResult {
    return this.send({ type: "answered", clickId, turnId, pr, now: this.now });
  }

  fail(clickId: string, failure: CallFailure, attempt?: number): StepResult {
    return this.send({
      type: "failed",
      clickId,
      failure,
      ...(attempt !== undefined ? { attempt } : {}),
    });
  }

  /** A read that was sent at the clock's time. */
  read(parts: { activity?: ActivityFacts; record?: RecordFacts; notFound?: boolean }, at?: number) {
    return this.send({ type: "read", startedAt: at ?? this.now, ...parts });
  }

  tick(): StepResult {
    return this.send({ type: "tick", now: this.now });
  }

  retry(clickId: string): StepResult {
    return this.send({ type: "retry", clickId, now: this.now });
  }

  discard(clickId: string): StepResult {
    return this.send({ type: "discard", clickId, now: this.now });
  }

  dismiss(clickId: string): StepResult {
    return this.send({ type: "dismiss", clickId });
  }

  get(clickId: string): Click {
    const c = this.state.clicks.find((x) => x.id === clickId);
    if (!c) {
      throw new Error(`no click ${clickId}`);
    }
    return c;
  }
}

/** The state after the first read: an idle session that the card may act on. */
export function openCard(parts: Parameters<typeof activity>[0] = {}, rec = record()): Card {
  const card = new Card();
  card.read({ activity: activity(parts), record: rec });
  card.advance(10);
  return card;
}

/** Freeze a value and everything in it, so that a step that changes its input throws. */
export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) {
      deepFreeze(v);
    }
  }
  return value;
}
