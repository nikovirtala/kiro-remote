import { describe, expect, it } from "vitest";
import { activity, queued, record, said, step, turn } from "./fixtures.ts";
import { isBusy, nextRead } from "./schedule.ts";
import {
  answered,
  cardOf,
  opened,
  ROW_LIMIT,
  recorded,
  runningIds,
  started,
  titleOf,
  type ViewState,
} from "./state.ts";

const T0 = 1_000_000;
const first = (): ViewState => started(opened("S1", "Opened title", T0), "activity");

describe("merging rows", () => {
  it("a step that is sent again keeps its place and takes the new words", () => {
    let s = answered(
      first(),
      activity({
        rows: [step("a", { status: "pending" }), step("b", { status: "pending" })],
        nextCursor: 3,
      }),
      T0 + 1,
    );
    s = answered(
      started(s, "activity"),
      activity({
        rows: [step("a", { status: "completed", command: "npm test" }), step("c")],
        nextCursor: 6,
      }),
      T0 + 2,
    );
    expect(s.rows.map((r) => (r.kind === "step" ? `${r.id}:${r.status}` : "said"))).toEqual([
      "a:completed",
      "b:pending",
      "c:completed",
    ]);
    expect(s.rows[0]).toMatchObject({ command: "npm test" });
    expect(s.cursor).toBe(6);
  });

  it("an update that leaves out the title, the status or the command keeps what the page has", () => {
    let s = answered(
      first(),
      activity({
        rows: [step("a", { title: "Run Command", status: "pending", command: "npm test" })],
      }),
      T0 + 1,
    );
    s = answered(
      started(s, "activity"),
      activity({ rows: [step("a", { title: "", status: "completed" })] }),
      T0 + 2,
    );
    s = answered(started(s, "activity"), activity({ rows: [step("a", { status: "" })] }), T0 + 3);
    expect(s.rows).toHaveLength(1);
    expect(s.rows[0]).toMatchObject({
      title: "Run Command",
      status: "completed",
      command: "npm test",
    });
  });

  it("an update for a step the page never saw begin is shown as it is, with no title", () => {
    const s = answered(
      first(),
      activity({ rows: [step("z", { title: "", status: "completed" })] }),
      T0 + 1,
    );
    expect(s.rows[0]).toMatchObject({ id: "z", title: "", status: "completed" });
    expect(s.rows[0]).not.toHaveProperty("command");
  });

  it("texts stay in the order they came, and pieces of one turn join", () => {
    let s = answered(
      first(),
      activity({ rows: [said("I found "), said("no repository."), step("a"), said("Done.")] }),
      T0 + 1,
    );
    s = answered(started(s, "activity"), activity({ rows: [said(" Really.")] }), T0 + 2);
    expect(s.rows.map((r) => (r.kind === "said" ? r.text : r.kind))).toEqual([
      "I found no repository.",
      "step",
      "Done. Really.",
    ]);
  });

  it("texts of two turns do not join", () => {
    const s = answered(
      first(),
      activity({ rows: [said("one", { turnId: "T1" }), said("two", { turnId: "T2" })] }),
      T0 + 1,
    );
    expect(s.rows).toHaveLength(2);
  });

  it("a cut text stays marked as cut", () => {
    const s = answered(first(), activity({ rows: [said("a", { cut: true }), said("b")] }), T0 + 1);
    expect(s.rows).toEqual([{ kind: "said", turnId: "T1", text: "ab", cut: true }]);
  });

  it("keeps the newest rows when there are too many, and says that earlier ones exist", () => {
    const rows = Array.from({ length: ROW_LIMIT + 5 }, (_, i) => step(`s${i}`));
    const s = answered(first(), activity({ rows }), T0 + 1);
    expect(s.rows).toHaveLength(ROW_LIMIT);
    expect(s.rows[0]).toMatchObject({ id: "s5" });
    expect(s.earlier).toBe(true);
  });

  it("`earlier` is kept once it was said", () => {
    let s = answered(first(), activity({ earlier: true }), T0 + 1);
    s = answered(started(s, "activity"), activity({ earlier: false }), T0 + 2);
    expect(s.earlier).toBe(true);
  });
});

describe("turns", () => {
  it("a turn is replaced by its newer record", () => {
    let s = answered(
      first(),
      activity({ turns: [turn("T1", { status: "running", endedAt: null })] }),
      T0 + 1,
    );
    expect(runningIds(s)).toEqual(["T1"]);
    s = answered(started(s, "activity"), activity({ turns: [turn("T1")] }), T0 + 2);
    expect(runningIds(s)).toEqual([]);
    expect(s.turns).toHaveLength(1);
  });

  it("the entries are in the order the turns began, with a turn that has no rows", () => {
    const s = answered(
      first(),
      activity({
        turns: [
          turn("T2", { startedAt: "2026-12-25T11:00:00Z", startedBy: "github" }),
          turn("T1", { startedAt: "2026-12-25T10:00:00Z" }),
          turn("T3", { status: "queued", startedAt: null, endedAt: null }),
        ],
        rows: [step("a", { turnId: "T1" }), step("z", { turnId: null })],
      }),
      T0 + 1,
    );
    const card = cardOf(s);
    expect(card.orphans.map((r) => (r.kind === "step" ? r.id : ""))).toEqual(["z"]);
    expect(card.entries.map((e) => e.id)).toEqual(["T1", "T2", "T3"]);
    expect(card.entries[0]?.rows).toHaveLength(1);
    expect(card.entries[1]?.rows).toHaveLength(0);
  });
});

describe("a deleted session", () => {
  const deletedAnswer = activity({ session: { status: "deleted", deleting: false } });

  it("keeps no rows and shows the title it was read with", () => {
    let s = answered(first(), activity({ rows: [step("a")], turns: [turn("T1")] }), T0 + 1);
    s = recorded(
      started(s, "record"),
      record({
        title: "Fix the parser",
        links: [{ pr: "me/tool#7", repo: "me/tool", number: 7, prState: "open" }],
      }),
      T0 + 2,
    );
    expect(titleOf(s)).toBe("Fix the parser");
    s = answered(started(s, "activity"), deletedAnswer, T0 + 3);
    expect(s.rows).toEqual([]);
    expect(s.turns).toEqual([]);
    expect(s.record).toBeNull();
    expect(titleOf(s)).toBe("Fix the parser");
  });

  it("takes the title of the opening call when the record was never read (SV-20)", () => {
    const s = answered(first(), deletedAnswer, T0 + 1);
    expect(titleOf(s)).toBe("Opened title");
  });

  it("does not show the opening call's title for a session that exists", () => {
    const s = answered(first(), activity(), T0 + 1);
    expect(titleOf(s)).toBe("Kiro session");
    const read = recorded(started(s, "record"), record({ title: "From the record" }), T0 + 2);
    expect(titleOf(read)).toBe("From the record");
  });
});

describe("what counts as a change", () => {
  it("the first answer is not one, the next with new rows is", () => {
    let s = answered(first(), activity({ rows: [step("a")] }), T0 + 10);
    expect(s.lastChangeAt).toBe(T0);
    s = answered(started(s, "activity"), activity({ rows: [] }), T0 + 20);
    expect(s.lastChangeAt).toBe(T0);
    s = answered(started(s, "activity"), activity({ rows: [step("b")] }), T0 + 30);
    expect(s.lastChangeAt).toBe(T0 + 30);
  });

  it("a status change is one, a repeated answer is not", () => {
    let s = answered(first(), activity(), T0 + 10);
    s = answered(
      started(s, "activity"),
      activity({ session: { status: "running", deleting: false } }),
      T0 + 20,
    );
    expect(s.lastChangeAt).toBe(T0 + 20);
    s = answered(
      started(s, "activity"),
      activity({ session: { status: "running", deleting: false } }),
      T0 + 30,
    );
    expect(s.lastChangeAt).toBe(T0 + 20);
  });
});

/** A turn as core builds it from the queue while the turn has no record. */
const fromQueue = (id: string, over: Parameters<typeof turn>[1] = {}) =>
  turn(id, { status: "queued", startedAt: null, endedAt: null, ...over });

describe("each prompt once, from queued to ended", () => {
  const read = (s: ViewState, a: Parameters<typeof activity>[0], at: number) =>
    answered(started(s, "activity"), activity(a), at);

  it("a delivered prompt is on the card as starting, and the session is busy", () => {
    const s = read(
      first(),
      { queue: { items: [queued("T2", { status: "delivered" })], omitted: 0 } },
      T0 + 1,
    );
    expect(cardOf(s).entries.map((e) => [e.id, e.status, e.asked])).toEqual([
      ["T2", "starting", "Also update the changelog"],
    ]);
    expect(isBusy(s)).toBe(true);
    const next = nextRead(s, T0 + 1);
    expect(next).toEqual({ read: "record", at: T0 + 1 });
    const afterRecord = recorded(started(s, "record"), record(), T0 + 2);
    expect(nextRead(afterRecord, T0 + 2)).toEqual({ read: "activity", at: T0 + 1 + 3_000 });
  });

  it("the first prompt of a launch shows what was asked, not 'waiting for the first step'", () => {
    const s = read(
      first(),
      {
        session: { status: "provisioning", deleting: false },
        queue: {
          items: [queued("T1", { status: "delivered", asked: "Fix the parser" })],
          omitted: 0,
        },
      },
      T0 + 1,
    );
    expect(cardOf(s).entries.map((e) => [e.id, e.status, e.asked])).toEqual([
      ["T1", "starting", "Fix the parser"],
    ]);
  });

  it("a prompt that failed in the queue is one entry, though core sends it as a turn and as a queue item", () => {
    const s = read(
      first(),
      {
        turns: [
          fromQueue("T2", {
            status: "failed",
            reason: "not_sent",
            endedAt: "2026-12-25T10:00:05Z",
          }),
        ],
        queue: {
          items: [queued("T2", { status: "failed", reason: "not_sent" })],
          omitted: 0,
        },
      },
      T0 + 1,
    );
    const entries = cardOf(s).entries;
    expect(entries.map((e) => [e.id, e.status, e.reason, e.asked])).toEqual([
      ["T2", "failed", "not_sent", "Also update the changelog"],
    ]);
  });

  it("the turn's record wins once there is one, and the entry keeps its place", () => {
    let s = read(
      first(),
      { queue: { items: [queued("T2", { status: "delivered" })], omitted: 0 } },
      T0 + 1,
    );
    s = read(
      s,
      {
        turns: [
          turn("T2", { status: "running", endedAt: null, asked: "Also update the changelog" }),
        ],
        queue: { items: [], omitted: 0 },
      },
      T0 + 2,
    );
    expect(cardOf(s).entries.map((e) => [e.id, e.status, e.source])).toEqual([
      ["T2", "running", "record"],
    ]);
  });

  it("an entry that never began stands by the time it was queued, not after every later turn", () => {
    const s = read(
      first(),
      {
        turns: [
          turn("T1", { startedAt: "2026-12-25T10:00:00Z" }),
          turn("T3", { startedAt: "2026-12-25T10:05:00Z", startedBy: "github" }),
          fromQueue("T2", {
            status: "failed",
            reason: "session_busy",
            endedAt: "2026-12-25T10:06:00Z",
          }),
        ],
        queue: {
          items: [
            queued("T2", {
              status: "failed",
              reason: "session_busy",
              queuedAt: "2026-12-25T10:02:00Z",
            }),
            queued("T4", { queuedAt: "2026-12-25T10:03:00Z", asked: "Last" }),
          ],
          omitted: 0,
        },
      },
      T0 + 1,
    );
    // T4 waits and stays last, though it was queued before T3 began.
    expect(cardOf(s).entries.map((e) => e.id)).toEqual(["T1", "T2", "T3", "T4"]);
  });

  it("a failed prompt that the queue's answer no longer lists stays, with its reason", () => {
    let s = read(
      first(),
      {
        queue: {
          items: [
            queued("T2", { status: "failed", reason: "session_deleted", asked: "Add a test" }),
          ],
          omitted: 0,
        },
      },
      T0 + 1,
    );
    s = read(s, { queue: { items: [], omitted: 0 } }, T0 + 2);
    expect(cardOf(s).entries.map((e) => [e.id, e.status, e.reason, e.asked])).toEqual([
      ["T2", "failed", "session_deleted", "Add a test"],
    ]);
    // Read again, and it is neither twice nor changed.
    s = read(s, { queue: { items: [], omitted: 0 } }, T0 + 3);
    expect(cardOf(s).entries).toHaveLength(1);
  });

  it("a failed prompt that left the answer does not come back as waiting", () => {
    let s = read(
      first(),
      { queue: { items: [queued("T2", { status: "failed", reason: "not_sent" })], omitted: 0 } },
      T0 + 1,
    );
    s = read(s, { queue: { items: [queued("T3")], omitted: 0 } }, T0 + 2);
    expect(cardOf(s).entries.map((e) => [e.id, e.status])).toEqual([
      ["T2", "failed"],
      ["T3", "queued"],
    ]);
  });

  it("queue.omitted still adds up when an entry is shown as a turn", () => {
    // Three prompts were left out of the queue's items, and one of them is on the card as a turn.
    const s = read(
      first(),
      {
        turns: [fromQueue("T9", { status: "failed", reason: "not_sent" })],
        queue: { items: [queued("T2")], omitted: 3 },
      },
      T0 + 1,
    );
    const card = cardOf(s);
    expect(card.entries.map((e) => e.id)).toEqual(["T9", "T2"]);
    expect(card.omitted).toBe(2);
    // Counted once: an item that is also a turn is in the queue's items, so nothing is taken off.
    const both = read(
      first(),
      {
        turns: [fromQueue("T2", { status: "failed", reason: "not_sent" })],
        queue: { items: [queued("T2", { status: "failed", reason: "not_sent" })], omitted: 3 },
      },
      T0 + 1,
    );
    expect(cardOf(both).omitted).toBe(3);
  });

  it("a prompt keeps one identity, its turn id, from queued to ended", () => {
    let s = read(first(), { queue: { items: [queued("T2")], omitted: 0 } }, T0 + 1);
    const ids: string[][] = [cardOf(s).entries.map((e) => e.id)];
    s = read(s, { queue: { items: [queued("T2", { status: "delivered" })], omitted: 0 } }, T0 + 2);
    ids.push(cardOf(s).entries.map((e) => e.id));
    s = read(s, { turns: [turn("T2", { status: "running", endedAt: null })] }, T0 + 3);
    ids.push(cardOf(s).entries.map((e) => e.id));
    s = read(s, { turns: [turn("T2")] }, T0 + 4);
    ids.push(cardOf(s).entries.map((e) => e.id));
    expect(ids).toEqual([["T2"], ["T2"], ["T2"], ["T2"]]);
  });

  it("an entry has the rows of its turn", () => {
    const s = read(
      first(),
      { turns: [turn("T1")], rows: [step("a", { turnId: "T1" }), said("Done", { turnId: "T1" })] },
      T0 + 1,
    );
    expect(cardOf(s).entries[0]?.rows).toHaveLength(2);
  });
});

describe("when the card last saw rows", () => {
  it("is the time of the answer that carried rows, and not of one that did not", () => {
    let s = started(opened("S1", null, T0), "activity");
    expect(s.lastRowAt).toBeNull();
    s = answered(s, activity({ rows: [step("a")] }), T0 + 10);
    expect(s.lastRowAt).toBe(T0 + 10);
    s = answered(started(s, "activity"), activity(), T0 + 20);
    expect(s.lastRowAt).toBe(T0 + 10);
  });
});
