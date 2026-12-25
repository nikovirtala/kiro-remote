import { describe, expect, it } from "vitest";
import { turn } from "./fixtures.ts";
import { ago, pullUrl, span, statusWords, turnEnding, turnSpan } from "./format.ts";

describe("how a turn ended (SV-17, SV-28)", () => {
  it("running", () => {
    expect(turnEnding(turn("T", { status: "running", endedAt: null }), "running")).toEqual({
      tone: "running",
      over: false,
      words: "Running",
    });
  });

  it("completed", () => {
    expect(turnEnding(turn("T"), "idle")).toEqual({ tone: "ok", over: true, words: "Finished" });
  });

  it("failed, with its reason in the words", () => {
    expect(
      turnEnding(turn("T", { status: "failed", reason: "No Kiro key for this login" }), "idle"),
    ).toEqual({
      tone: "bad",
      over: true,
      words: "Failed: No Kiro key for this login",
    });
  });

  it("failed with no reason says so", () => {
    expect(turnEnding(turn("T", { status: "failed", reason: " " }), "idle").words).toBe(
      "Failed. No reason was recorded.",
    );
  });

  it("refused", () => {
    expect(turnEnding(turn("T", { status: "refused", reason: "busy" }), "idle").words).toBe(
      "Refused: busy",
    );
    expect(turnEnding(turn("T", { status: "refused" }), "idle").tone).toBe("bad");
  });

  it("cancelled", () => {
    expect(turnEnding(turn("T", { status: "cancelled" }), "idle")).toEqual({
      tone: "neutral",
      over: true,
      words: "Cancelled",
    });
  });

  it("queued", () => {
    expect(turnEnding(turn("T", { status: "queued" }), "running")).toEqual({
      tone: "neutral",
      over: false,
      words: "Waiting to start",
    });
  });

  it.each(["idle", "deleted", "failed"])(
    "a turn that the record says runs, in a session that is %s, ended with an unknown result",
    (status) => {
      expect(turnEnding(turn("T", { status: "running" }), status)).toEqual({
        tone: "neutral",
        over: true,
        words: "Ended. The result is not known.",
      });
    },
  );

  it.each(["provisioning", "running", "awaiting_permission", ""])(
    "a running turn in a session that is '%s' is running",
    (status) => {
      expect(turnEnding(turn("T", { status: "running" }), status).tone).toBe("running");
    },
  );

  it("the time a turn took", () => {
    expect(turnSpan(turn("T"))).toBe("7 s");
    expect(turnSpan(turn("T", { endedAt: null }))).toBeUndefined();
    expect(turnSpan(turn("T", { endedAt: "2026-12-25T09:00:00Z" }))).toBeUndefined();
  });
});

describe("addresses of pull requests (SV-24)", () => {
  it("is built from the repository and the number", () => {
    expect(pullUrl({ repo: "me/tool", number: 7 })).toBe("https://github.com/me/tool/pull/7");
    expect(pullUrl({ repo: "a-b/c.d_e", number: 12345 })).toBe(
      "https://github.com/a-b/c.d_e/pull/12345",
    );
  });

  it.each([
    ["javascript:alert(1)//x/y", 1],
    ["me/tool/../../evil", 1],
    ["me/tool?x=1", 1],
    ["me/tool#frag", 1],
    ["me/tool", 0],
    ["me/tool", -2],
    ["me/tool", 1.5],
    ["../x", 1],
    ["./x", 1],
    ["me/..", 1],
    ["", 1],
    ["https://evil.test/a", 1],
  ])("is refused for %s #%s", (repo, number) => {
    expect(pullUrl({ repo, number })).toBeUndefined();
  });
});

describe("words", () => {
  it("how long ago", () => {
    expect(ago(0)).toBe("just now");
    expect(ago(4_000)).toBe("just now");
    expect(ago(12_000)).toBe("12 seconds ago");
    expect(ago(60_000)).toBe("a minute ago");
    expect(ago(89_000)).toBe("a minute ago");
    expect(ago(5 * 60_000)).toBe("5 minutes ago");
    expect(ago(60 * 60_000)).toBe("an hour ago");
    expect(ago(3 * 3_600_000)).toBe("3 hours ago");
    expect(ago(72 * 3_600_000)).toBe("3 days ago");
    expect(ago(-5)).toBe("just now");
  });

  it("how long it took", () => {
    expect(span(7_000)).toBe("7 s");
    expect(span(125_000)).toBe("2 min 5 s");
    expect(span(120_000)).toBe("2 min");
    expect(span(3_780_000)).toBe("1 h 3 min");
  });

  it("the status of a session", () => {
    expect(statusWords("running", false)).toBe("Running");
    expect(statusWords("provisioning", false)).toBe("Starting");
    expect(statusWords("idle", true)).toBe("Being deleted");
    expect(statusWords("deleted", true)).toBe("Deleted");
    expect(statusWords("something-new", false)).toBe("something-new");
  });
});
