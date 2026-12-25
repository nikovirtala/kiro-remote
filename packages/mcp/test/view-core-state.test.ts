/**
 * Core's real answers through the page's state.
 *
 * `readActivity` (core, over the in-memory table and the real Repository) answers for a session
 * through the life of its prompts, and each answer goes through the page's own steps: JSON, then
 * `decodeActivity`, then `answered`. After every read the card must hold each turn id exactly once,
 * in its place, with the words that say where it stands (docs/design/session-views.md 5.3, SV-14,
 * SV-44, SV-46).
 *
 * Every scenario is run with every choice of the moments at which the card reads, so that a prompt
 * that is queued, claimed, started and finished between two reads is met as often as one that is
 * read at each step. Each run is also read by a card that was opened at that moment, with no
 * cursor. A real card reads while its turn runs, and a prompt that is in the queue's answer when
 * the card reads is on the card whatever it was when it was last read.
 */

import {
  failQueuedPrompt,
  type Principal,
  queuedPromptSk,
  Repository,
  readActivity,
  type ServiceDeps,
  sessionPk,
  turnSk,
} from "@nikovirtala/kiro-remote-core";
import { MemoryDdb, MemoryS3, sessionItem } from "@nikovirtala/kiro-remote-core/testing";
import { describe, expect, it } from "vitest";
import { entryEnding } from "../src/view/format.ts";
import { isBusy } from "../src/view/schedule.ts";
import {
  answered,
  cardOf,
  opened,
  runningIds,
  started,
  type ViewState,
} from "../src/view/state.ts";
import { decodeActivity } from "../src/view/wire.ts";

const OWNER: Principal = { sub: "u1", clientId: "c", scopes: ["sessions:read"] };
const SESSION = "S1";

type Session = "provisioning" | "idle" | "running";

/** A session in the table, and the things that happen to its prompts, in the order the service and the bridge do them. */
class World {
  /** The clock of the table and of the card, in milliseconds. */
  t = Date.parse("2026-12-25T10:00:00.000Z");
  readonly ddb = new MemoryDdb();
  readonly repo: Repository;
  readonly deps: ServiceDeps;

  constructor(status: Session = "idle") {
    this.repo = new Repository({
      ddb: this.ddb as never,
      s3: new MemoryS3() as never,
      tableName: "t",
      bucketName: "b",
      now: () => this.t,
    });
    this.ddb.put(sessionItem(SESSION, { createdBy: "u1", status }));
    this.deps = {
      repo: this.repo,
      queue: { enqueue: async () => {} },
      allowedRepos: [],
      now: () => this.t,
    } as unknown as ServiceDeps;
  }

  /** Time passes. */
  tick(seconds = 5): void {
    this.t += seconds * 1000;
  }

  private patch(fields: Record<string, unknown>): void {
    const key = `${sessionPk(SESSION)}\u0000META`;
    this.ddb.store.set(key, { ...(this.ddb.store.get(key) as Record<string, unknown>), ...fields });
  }

  private iso(): string {
    return new Date(this.t).toISOString();
  }

  /** The caller sends a prompt: queued behind a turn, or claimed (`delivered`) for an idle session or a launch. */
  async prompt(id: string, claimed = false): Promise<void> {
    this.tick();
    await this.repo.putQueuedPrompt({ sessionId: SESSION, id, prompt: `Do ${id}`, claimed });
  }

  /** A drain claims the oldest queued prompt. */
  async claim(id: string): Promise<void> {
    this.tick();
    await this.repo.claimQueuedPrompt(SESSION, id);
  }

  /** The prompt cannot run: the service writes it failed, and the event that says so. */
  async fail(id: string, reason: "not_sent" | "session_failed" | "session_busy"): Promise<void> {
    this.tick();
    await failQueuedPrompt({ repo: this.repo, now: () => this.t } as never, SESSION, id, {
      reason,
      source: "bridge",
    });
  }

  /** A turn begins: from a prompt (it was claimed first), or from GitHub. */
  async start(id: string, by: "person" | "github" = "person"): Promise<void> {
    this.tick();
    await this.repo.putTurn({
      PK: sessionPk(SESSION),
      SK: turnSk(id),
      id,
      sessionId: SESSION,
      prompt: `Do ${id}`,
      status: "running",
      stopReason: null,
      startedAt: this.iso(),
      endedAt: null,
      metering: null,
      ...(by === "github" ? { trigger: { source: "github" as const, deliveryIds: ["d1"] } } : {}),
    });
    if (by === "person") {
      await this.repo.startQueuedPrompt(SESSION, id);
    }
    this.patch({ status: "running", activeTurnId: id });
    await this.repo.appendEvent(SESSION, {
      turnId: id,
      ts: this.iso(),
      type: "tool.call",
      rawType: "tool_call",
      replay: false,
      payload: {
        type: "tool.call",
        toolCallId: `call-${id}`,
        title: "Run Command",
        status: "pending",
      },
    });
  }

  /** The turn ends, and the session is idle again. */
  async finish(id: string): Promise<void> {
    this.tick();
    await this.repo.finishTurn(SESSION, id, { status: "completed", stopReason: "end_turn" });
    this.patch({ status: "idle", activeTurnId: null });
  }

  /** The session came up. */
  provisioned(): void {
    this.patch({ status: "idle" });
  }

  /** The queue's item is gone (its time to live ran out). */
  forget(id: string): void {
    this.ddb.store.delete(`${sessionPk(SESSION)}\u0000${queuedPromptSk(id)}`);
  }
}

/** One answer of the service, as the card gets it. */
async function answerFor(w: World, state: ViewState) {
  const raw = await readActivity(w.deps, OWNER, SESSION, {
    ...(state.cursor !== null ? { after: state.cursor } : {}),
    ...(runningIds(state).length > 0 ? { turns: runningIds(state) } : {}),
  });
  return decodeActivity(JSON.parse(JSON.stringify(raw)));
}

async function read(w: World, state: ViewState): Promise<ViewState> {
  const answer = await answerFor(w, state);
  return answered(started(state, "activity", w.t), answer, w.t);
}

/** What the card holds, for a person: each entry once, in order, with its words. */
function cardOfState(s: ViewState) {
  const status = s.session?.status ?? "";
  return cardOf(s).entries.map((e) => ({
    id: e.id,
    words: entryEnding(e, status).words,
    asked: e.asked,
  }));
}

interface Expect {
  id: string;
  words: string;
  /** Kept on a card that has seen it, and gone from one that has not (it left the queue's answer). */
  onlyIfSeen?: true;
}

interface Step {
  name: string;
  run(w: World): Promise<void>;
  /** What the card holds after it, in order. */
  card: Expect[];
  /** Whether the card reads often (SV-19: the 3 second row of design 5.4). */
  busy: boolean;
}

const e = (id: string, words: string, more: Partial<Expect> = {}): Expect => ({
  id,
  words,
  ...more,
});

const SCENARIOS: Array<{ name: string; start: Session; steps: Step[] }> = [
  {
    name: "a prompt that is queued, claimed, started and completed",
    start: "idle",
    steps: [
      {
        name: "a first turn runs",
        run: async (w) => {
          await w.prompt("T0", true);
          await w.start("T0");
        },
        card: [e("T0", "Running")],
        busy: true,
      },
      {
        name: "a prompt is queued behind it",
        run: (w) => w.prompt("P1"),
        card: [e("T0", "Running"), e("P1", "Waiting in the queue")],
        busy: true,
      },
      {
        name: "the first turn completes",
        run: (w) => w.finish("T0"),
        card: [e("T0", "Finished"), e("P1", "Waiting in the queue")],
        busy: true,
      },
      {
        name: "the prompt is claimed: its turn has no record yet",
        run: (w) => w.claim("P1"),
        card: [e("T0", "Finished"), e("P1", "Starting")],
        busy: true,
      },
      {
        name: "its turn starts",
        run: (w) => w.start("P1"),
        card: [e("T0", "Finished"), e("P1", "Running")],
        busy: true,
      },
      {
        name: "its turn completes",
        run: (w) => w.finish("P1"),
        card: [e("T0", "Finished"), e("P1", "Finished")],
        busy: false,
      },
    ],
  },
  {
    name: "a prompt that is queued and fails, and leaves the queue's answer",
    start: "idle",
    steps: [
      {
        name: "an earlier turn ended",
        run: async (w) => {
          await w.prompt("T0", true);
          await w.start("T0");
          await w.finish("T0");
        },
        card: [e("T0", "Finished")],
        busy: false,
      },
      {
        name: "a turn runs and a prompt is queued behind it",
        run: async (w) => {
          await w.prompt("T1", true);
          await w.start("T1");
          await w.prompt("P1");
        },
        card: [e("T0", "Finished"), e("T1", "Running"), e("P1", "Waiting in the queue")],
        busy: true,
      },
      {
        name: "the prompt fails in the queue",
        run: (w) => w.fail("P1", "not_sent"),
        card: [
          e("T0", "Finished"),
          e("T1", "Running"),
          e("P1", "Did not run: the prompt could not be sent to the session"),
        ],
        busy: true,
      },
      {
        name: "the running turn completes",
        run: (w) => w.finish("T1"),
        card: [
          e("T0", "Finished"),
          e("T1", "Finished"),
          e("P1", "Did not run: the prompt could not be sent to the session"),
        ],
        busy: false,
      },
      {
        name: "the failed prompt leaves the queue's answer",
        run: async (w) => w.forget("P1"),
        card: [
          e("T0", "Finished"),
          e("T1", "Finished"),
          e("P1", "Did not run: the prompt could not be sent to the session", {
            onlyIfSeen: true,
          }),
        ],
        busy: false,
      },
    ],
  },
  {
    name: "the first prompt of a launch",
    start: "provisioning",
    steps: [
      {
        name: "the launch stores its first prompt as delivered",
        run: (w) => w.prompt("T1", true),
        card: [e("T1", "Starting")],
        busy: true,
      },
      {
        name: "the session is up and its turn has not started",
        run: async (w) => w.provisioned(),
        card: [e("T1", "Starting")],
        busy: true,
      },
      {
        name: "the turn starts",
        run: (w) => w.start("T1"),
        card: [e("T1", "Running")],
        busy: true,
      },
      {
        name: "the turn completes",
        run: (w) => w.finish("T1"),
        card: [e("T1", "Finished")],
        busy: false,
      },
    ],
  },
  {
    name: "two prompts, the first of which fails, and a later turn from GitHub",
    start: "idle",
    steps: [
      {
        name: "a turn runs",
        run: async (w) => {
          await w.prompt("T0", true);
          await w.start("T0");
        },
        card: [e("T0", "Running")],
        busy: true,
      },
      {
        name: "two prompts are queued behind it",
        run: async (w) => {
          await w.prompt("P1");
          await w.prompt("P2");
        },
        card: [
          e("T0", "Running"),
          e("P1", "Waiting in the queue"),
          e("P2", "Waiting in the queue"),
        ],
        busy: true,
      },
      {
        name: "the first fails",
        run: (w) => w.fail("P1", "session_busy"),
        card: [
          e("T0", "Running"),
          e("P1", "Did not run: the session was busy when the prompt was about to start"),
          e("P2", "Waiting in the queue"),
        ],
        busy: true,
      },
      {
        name: "the turn completes and GitHub starts one before the second prompt is claimed",
        run: async (w) => {
          await w.finish("T0");
          await w.start("G1", "github");
        },
        card: [
          e("T0", "Finished"),
          e("P1", "Did not run: the session was busy when the prompt was about to start"),
          e("G1", "Running"),
          e("P2", "Waiting in the queue"),
        ],
        busy: true,
      },
      {
        name: "the GitHub turn completes",
        run: (w) => w.finish("G1"),
        card: [
          e("T0", "Finished"),
          e("P1", "Did not run: the session was busy when the prompt was about to start"),
          e("G1", "Finished"),
          e("P2", "Waiting in the queue"),
        ],
        busy: true,
      },
      {
        name: "the second prompt is claimed, starts and completes",
        run: async (w) => {
          await w.claim("P2");
        },
        card: [
          e("T0", "Finished"),
          e("P1", "Did not run: the session was busy when the prompt was about to start"),
          e("G1", "Finished"),
          e("P2", "Starting"),
        ],
        busy: true,
      },
      {
        name: "its turn runs",
        run: (w) => w.start("P2"),
        card: [
          e("T0", "Finished"),
          e("P1", "Did not run: the session was busy when the prompt was about to start"),
          e("G1", "Finished"),
          e("P2", "Running"),
        ],
        busy: true,
      },
      {
        name: "its turn completes",
        run: (w) => w.finish("P2"),
        card: [
          e("T0", "Finished"),
          e("P1", "Did not run: the session was busy when the prompt was about to start"),
          e("G1", "Finished"),
          e("P2", "Finished"),
        ],
        busy: false,
      },
    ],
  },
];

/** Every non-empty choice of the steps after which the card reads. */
function plans(n: number): number[][] {
  const out: number[][] = [];
  for (let mask = 1; mask < 1 << n; mask++) {
    out.push(Array.from({ length: n }, (_, i) => i).filter((i) => mask & (1 << i)));
  }
  return out;
}

describe("core's answers through the page's state", () => {
  for (const scenario of SCENARIOS) {
    it(`${scenario.name}: each turn id once, in its place, with the right words after every read`, async () => {
      for (const plan of plans(scenario.steps.length)) {
        const w = new World(scenario.start);
        let card = opened(SESSION, null, w.t);
        /** Ids that the continuing card has seen in an answer. */
        const seen = new Set<string>();
        for (const [index, step] of scenario.steps.entries()) {
          await step.run(w);
          if (!plan.includes(index)) {
            continue;
          }
          const where = `plan ${JSON.stringify(plan)}, after "${step.name}"`;

          // The card that has been reading, at this moment.
          card = await read(w, card);
          const wanted = (known: boolean) =>
            step.card.filter((x) => !x.onlyIfSeen || known || seen.has(x.id));
          // A failed prompt that the card saw in the queue is kept after the queue forgets it.
          const continuing = wanted(false);
          const shown = cardOfState(card);
          expect(
            shown.map((x) => [x.id, x.words]),
            `the card that reads: ${where}`,
          ).toEqual(continuing.map((x) => [x.id, x.words]));
          expect(new Set(shown.map((x) => x.id)).size, `each id once: ${where}`).toBe(shown.length);
          for (const x of shown) {
            expect(x.asked, `what ${x.id} was asked: ${where}`).toBe(`Do ${x.id}`);
          }
          expect(isBusy(card), `busy: ${where}`).toBe(step.busy);
          expect(cardOf(card).omitted, `nothing is left out: ${where}`).toBe(0);
          for (const x of shown) {
            if (x.words.startsWith("Did not run")) {
              seen.add(x.id);
            }
          }

          // A card that is opened now, with no cursor, sees what the table holds now.
          const fresh = await read(w, opened(SESSION, null, w.t));
          const freshShown = cardOfState(fresh);
          expect(
            freshShown.map((x) => [x.id, x.words]),
            `a reopened card: ${where}`,
          ).toEqual(
            wanted(false)
              .filter((x) => !x.onlyIfSeen)
              .map((x) => [x.id, x.words]),
          );
          expect(
            new Set(freshShown.map((x) => x.id)).size,
            `each id once, reopened: ${where}`,
          ).toBe(freshShown.length);
          expect(isBusy(fresh), `busy, reopened: ${where}`).toBe(step.busy);
        }
      }
    }, 120_000);
  }
});
