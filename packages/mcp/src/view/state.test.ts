import { describe, expect, it } from "vitest";
import { activity, queued, record, said, step, turn } from "./fixtures.ts";
import {
  answered,
  opened,
  pendingPrompts,
  ROW_LIMIT,
  recorded,
  runningIds,
  started,
  titleOf,
  turnGroups,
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

  it("the groups are in the order the turns began, with a turn that has no rows", () => {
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
    const groups = turnGroups(s);
    expect(groups.map((g) => g.turn?.id ?? "none")).toEqual(["none", "T1", "T2", "T3"]);
    expect(groups[1]?.rows).toHaveLength(1);
    expect(groups[2]?.rows).toHaveLength(0);
  });

  it("only prompts that wait or failed are shown apart from the turns", () => {
    const s = answered(
      first(),
      activity({
        queue: {
          items: [
            queued("T2"),
            queued("T3", { status: "delivered" }),
            queued("T4", { status: "failed", reason: "x" }),
          ],
          omitted: 2,
        },
      }),
      T0 + 1,
    );
    expect(pendingPrompts(s).map((q) => q.turnId)).toEqual(["T2", "T4"]);
  });
});

describe("a deleted session", () => {
  const deletedAnswer = activity({ session: { status: "deleted", deleting: false } });

  it("keeps no rows and shows the title it was read with", () => {
    let s = answered(first(), activity({ rows: [step("a")], turns: [turn("T1")] }), T0 + 1);
    s = recorded(
      started(s, "record"),
      record({ title: "Fix the parser", links: [{ repo: "me/tool", number: 7, prState: "open" }] }),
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
