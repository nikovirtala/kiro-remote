/**
 * The note for the model (task 2.3, SV-38 to SV-40): sent after each accepted action, from
 * `onAccepted`, with the last ten actions since the card was opened, until the host refuses one.
 * The words of each kind of action are `describe` in `actions/words.ts`; this holds when the
 * note goes and what it lists, with the real runner and with the rules' own driver.
 */

import { describe, expect, it } from "vitest";
import { type ActionKind, noteText } from "../src/view/actions/index.ts";
import { FakeClock, settle } from "../src/view/fake-clock.ts";
import { NoteSender } from "../src/view/note.ts";
import { ActionRunner } from "../src/view/runner.ts";
import type { ToolOutcome } from "../src/view/wire.ts";
import { activity, id, openCard, S1, T2, turn } from "./view-actions-helpers.ts";

const S2 = id(9);
const START = "In the Kiro sessions view, the person: ";

interface Out {
  text: string;
  ok(v?: object): void;
  fail(): void;
}

/** A host that takes notes and holds each answer until the test gives it. */
function host(available = () => true) {
  const out: Out[] = [];
  const notes = new NoteSender({
    available,
    send: (text) =>
      new Promise((resolve, reject) => {
        out.push({ text, ok: (v = {}) => resolve(v), fail: () => reject(new Error("refused")) });
      }),
  });
  return { notes, out, texts: () => out.map((o) => o.text) };
}

/** A host that takes every note it has been given when `answerAll` is called. */
function easy() {
  const h = host();
  const answerAll = async () => {
    for (const o of h.out) {
      o.ok();
    }
    await settle();
  };
  return { ...h, answerAll };
}

/** Random bytes that no two calls share, across every runner of a test, as a page's source would give. */
let drawn = 0;

function runner(notes: NoteSender, sessionId = S1) {
  const clock = new FakeClock();
  const calls: Array<{ tool: string; answer(o: ToolOutcome): void }> = [];
  const r = new ActionRunner({
    sessionId,
    clock,
    call: (tool) =>
      new Promise<ToolOutcome>((resolve) => {
        calls.push({ tool, answer: resolve });
      }),
    randomBytes: () => {
      drawn += 1;
      return Array.from({ length: 16 }, (_, i) =>
        i === 0 ? drawn & 0xff : i === 1 ? drawn >> 8 : i,
      );
    },
    onAccepted: (click, state) => notes.accepted(click, state),
    onChanged: (state) => notes.changed(state),
  });
  r.attach({ changed: () => undefined, wake: () => undefined });
  r.github("on");
  r.read({
    startedAt: clock.now(),
    activity: { session: { status: "idle", deleting: false }, turns: [], queue: { items: [] } },
    record: { links: [{ pr: "me/tool#1" }], waits: [{ pr: "me/tool#2" }] },
  });
  clock.t += 10;
  return { r, calls, clock };
}

const ok = (payload: unknown): ToolOutcome => ({ isError: false, payload, text: "" });

describe("what the note says after each kind of action", () => {
  it("has words for every kind of action, in one place", () => {
    // A new kind of action breaks this at compile time until it is listed, and the note until it has words.
    const kinds: Record<ActionKind, true> = {
      send: true,
      delete: true,
      link: true,
      unlink: true,
      wait: true,
      stop: true,
    };
    for (const action of Object.keys(kinds) as ActionKind[]) {
      const note = noteText([
        { clickId: "c", sessionId: S1, action, turnId: T2, ref: "me/tool#7" },
      ]);
      expect(note, action).toMatch(/^In the Kiro sessions view, the person: [a-z]/);
      expect(note, action).toContain(S1);
    }
  });

  it("is sent after a follow-up, a link, an unlink, a wait and a stop, from the runner", async () => {
    const h = easy();
    const { r, calls } = runner(h.notes);
    const steps: Array<[() => unknown, object, string]> = [
      [
        () => r.send("secret words from the person"),
        { turn: { id: T2 } },
        `sent a follow-up to session \`${S1}\` (turn \`${T2}\`)`,
      ],
      [
        () => r.pull("link", "me/tool#7"),
        { link: { pr: "me/tool#7" } },
        `linked pull request \`me/tool#7\` to session \`${S1}\``,
      ],
      [
        () => r.pull("unlink", "me/tool#1"),
        {},
        `unlinked pull request \`me/tool#1\` from session \`${S1}\``,
      ],
      [
        () => r.pull("wait", "me/tool#8"),
        { wait: { pr: "me/tool#8" } },
        `asked to wait for pull request \`me/tool#8\` in session \`${S1}\``,
      ],
      [
        () => r.pull("stop", "me/tool#2"),
        {},
        `stopped waiting for pull request \`me/tool#2\` in session \`${S1}\``,
      ],
    ];
    const seen: string[] = [];
    for (const [click, answer, words] of steps) {
      expect(click()).toBeNull();
      calls.at(-1)?.answer(ok(answer));
      await settle();
      seen.push(words);
      await h.answerAll();
      expect(h.out.at(-1)?.text).toBe(`${START}${seen.join("; ")}.`);
    }
    expect(h.out.map((o) => o.text)).not.toContain("secret words from the person");
    expect(h.texts().join("")).not.toContain("secret");
  });

  it("is sent after a delete, from the rules' own driver", async () => {
    const h = easy();
    const card = openCard({ status: "idle" });
    const a = card.deleteTwice();
    card.answer(a.clickId);
    const click = card.get(a.clickId);
    expect(click.stage).toBe("accepted");
    h.notes.accepted(click, card.state);
    expect(h.out.at(-1)?.text).toBe(`${START}asked to delete session \`${S1}\`.`);
  });
});

describe("what the note lists (SV-40)", () => {
  it("lists the last ten of eleven actions, oldest first, with a note after each", async () => {
    const h = easy();
    const { r, calls } = runner(h.notes);
    for (let i = 0; i < 11; i += 1) {
      expect(r.send(`go ${i}`)).toBeNull();
      calls.at(-1)?.answer(ok({ turn: { id: id(40 + i) } }));
      await settle();
      await h.answerAll();
    }
    expect(h.out).toHaveLength(11);
    const last = h.out.at(-1)?.text ?? "";
    expect(last.match(/sent a follow-up/g)).toHaveLength(10);
    expect(last).not.toContain(id(40));
    expect(last).toContain(id(41));
    expect(last).toContain(id(50));
    expect(h.out[9]?.text.match(/sent a follow-up/g)).toHaveLength(10);
    expect(h.out[0]?.text.match(/sent a follow-up/g)).toHaveLength(1);
  });

  it("lists the actions of every session the card was opened on, in the order they were accepted", async () => {
    const h = easy();
    const one = runner(h.notes, S1);
    const two = runner(h.notes, S2);
    one.r.send("a");
    one.calls[0]?.answer(ok({ turn: { id: id(20) } }));
    await settle();
    two.r.send("b");
    two.calls[0]?.answer(ok({ turn: { id: id(21) } }));
    await settle();
    one.r.pull("link", "me/tool#7");
    one.calls[1]?.answer(ok({ link: { pr: "me/tool#7" } }));
    await settle();
    await h.answerAll();
    const text = h.out.at(-1)?.text ?? "";
    expect(text.indexOf(S1)).toBeLessThan(text.indexOf(S2));
    expect(text.indexOf(S2)).toBeLessThan(text.lastIndexOf(S1));
  });
});

describe("a host that refuses, is slow or does not take notes (SV-38)", () => {
  it("sends no more after one refusal, and the action stands", async () => {
    const h = host();
    const { r, calls } = runner(h.notes);
    r.send("one");
    calls[0]?.answer(ok({ turn: { id: id(20) } }));
    await settle();
    expect(h.out).toHaveLength(1);
    h.out[0]?.fail();
    await settle();
    expect(h.notes.refused).toBe(true);
    r.send("two");
    calls[1]?.answer(ok({ turn: { id: id(21) } }));
    await settle();
    expect(h.out).toHaveLength(1);
    expect(r.state.clicks.map((c) => c.stage)).toEqual(["accepted", "accepted"]);
  });

  it("takes an answer with isError as a refusal", async () => {
    const h = host();
    const { r, calls } = runner(h.notes);
    r.send("one");
    calls[0]?.answer(ok({ turn: { id: id(20) } }));
    await settle();
    h.out[0]?.ok({ isError: true });
    await settle();
    expect(h.notes.refused).toBe(true);
  });

  it("holds a note that comes while one is still out, and sends the newest once when it answers", async () => {
    const h = host();
    const { r, calls } = runner(h.notes);
    for (let i = 0; i < 3; i += 1) {
      r.send(`go ${i}`);
      calls.at(-1)?.answer(ok({ turn: { id: id(20 + i) } }));
      await settle();
    }
    expect(h.out).toHaveLength(1);
    h.out[0]?.ok();
    await settle();
    expect(h.out).toHaveLength(2);
    expect(h.out[1]?.text.match(/sent a follow-up/g)).toHaveLength(3);
    // A refusal of the first note drops the one that waited.
    const g = host();
    const second = runner(g.notes);
    for (let i = 0; i < 2; i += 1) {
      second.r.send(`go ${i}`);
      second.calls.at(-1)?.answer(ok({ turn: { id: id(20 + i) } }));
      await settle();
    }
    g.out[0]?.fail();
    await settle();
    expect(g.out).toHaveLength(1);
  });

  it("sends none to a host that does not take notes, and the action stands", async () => {
    const h = host(() => false);
    const { r, calls } = runner(h.notes);
    r.send("one");
    calls[0]?.answer(ok({ turn: { id: id(20) } }));
    await settle();
    expect(h.out).toEqual([]);
    expect(r.state.clicks[0]?.stage).toBe("accepted");
  });
});

describe("a note is sent again when the turn id of an entry becomes known or changes (nsd7ar15)", () => {
  const readTurn = (t: ReturnType<typeof runner>, turnId: string, asked: string) => {
    t.clock.t += 10;
    t.r.read({
      startedAt: t.clock.now(),
      activity: activity({ status: "running", turns: [turn(turnId, asked)] }),
      record: { links: [{ pr: "me/tool#1" }], waits: [{ pr: "me/tool#2" }] },
    });
  };
  const idle = (t: ReturnType<typeof runner>) => {
    t.clock.t += 10;
    t.r.read({
      startedAt: t.clock.now(),
      activity: activity({ status: "idle" }),
      record: { links: [{ pr: "me/tool#1" }], waits: [{ pr: "me/tool#2" }] },
    });
  };

  it("sends it again once a read gives the turn id that the answer did not have, and then no more", async () => {
    const h = easy();
    const t = runner(h.notes);
    t.r.send("go");
    t.calls[0]?.answer(ok({}));
    await settle();
    await h.answerAll();
    expect(h.texts()).toEqual([`${START}sent a follow-up to session \`${S1}\`.`]);
    readTurn(t, T2, "go");
    await h.answerAll();
    expect(h.texts()).toEqual([
      `${START}sent a follow-up to session \`${S1}\`.`,
      `${START}sent a follow-up to session \`${S1}\` (turn \`${T2}\`).`,
    ]);
    // Reads that change nothing about the entry send nothing, and neither does a turn that ends.
    readTurn(t, T2, "go");
    readTurn(t, T2, "go");
    idle(t);
    await h.answerAll();
    expect(h.out).toHaveLength(2);
  });

  it("sends it again when a later answer corrects a guessed turn id", async () => {
    const h = easy();
    const t = runner(h.notes);
    t.r.send("go");
    readTurn(t, id(60), "go");
    await h.answerAll();
    expect(h.texts().at(-1)).toContain(id(60));
    const before = h.out.length;
    t.calls[0]?.answer(ok({ turn: { id: id(61) } }));
    await settle();
    await h.answerAll();
    expect(h.out.length).toBeGreaterThan(before);
    expect(h.texts().at(-1)).toContain(id(61));
    expect(h.texts().at(-1)).not.toContain(id(60));
    // Nothing else sends it a third time.
    const after = h.out.length;
    readTurn(t, id(61), "go");
    await h.answerAll();
    expect(h.out).toHaveLength(after);
  });

  it("does not send a note with the words of the one before, when an action is told of again", async () => {
    const h = easy();
    const t = runner(h.notes);
    t.r.send("go");
    t.calls[0]?.answer(ok({ turn: { id: T2 } }));
    await settle();
    await h.answerAll();
    expect(h.out).toHaveLength(1);
    // The runner tells `onAccepted` again of a click that was taken back and accepted anew.
    const click = t.r.state.clicks[0];
    if (click) {
      h.notes.accepted(click, t.r.state);
    }
    await h.answerAll();
    expect(h.out).toHaveLength(1);
  });

  it("never sends the same words twice in a row, and sends nothing after a refusal", async () => {
    const h = host();
    const t = runner(h.notes);
    t.r.send("go");
    t.calls[0]?.answer(ok({}));
    await settle();
    h.out[0]?.fail();
    await settle();
    readTurn(t, T2, "go");
    await settle();
    expect(h.out).toHaveLength(1);
  });
});
