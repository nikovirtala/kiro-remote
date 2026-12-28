import { describe, expect, it } from "vitest";
import { turn } from "./fixtures.ts";
import {
  ago,
  askedWords,
  entryEnding,
  pullUrl,
  reasonWords,
  span,
  spanWords,
  statusWords,
  turnSpan,
} from "./format.ts";
import type { Turn } from "./wire.ts";

/** How a turn that has a record is shown. */
const turnEnding = (t: Turn, sessionStatus: string) =>
  entryEnding({ status: t.status, source: "record", reason: t.reason }, sessionStatus);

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

describe("words instead of codes", () => {
  // Every reason that core and the bridge write for a prompt that did not run (PromptFailReason,
  // packages/core/src/schemas/feed.ts) and for a turn's stopReason (settle.ts, lambda-consumer.ts).
  const CODES = [
    "not_sent",
    "session_failed",
    "session_deleted",
    "session_deleted_externally",
    "session_busy",
    "kiro_key_unavailable",
    "refusal",
    "cancelled",
  ];

  it("each code has a sentence of its own, with no underscore", () => {
    const words = CODES.map((c) => reasonWords(c));
    for (const [i, w] of words.entries()) {
      expect(w, CODES[i]).toBeDefined();
      expect(w, CODES[i]).not.toMatch(/_/);
      expect(w, CODES[i]).not.toBe(CODES[i]);
    }
    expect(new Set(words).size).toBe(CODES.length);
  });

  it("a prompt that failed in the queue says so in words", () => {
    expect(
      entryEnding({ status: "failed", source: "queue", reason: "session_deleted" }, "idle").words,
    ).toBe("Did not run: the session was deleted");
    expect(
      entryEnding({ status: "failed", source: "queue", reason: "not_sent" }, "idle").words,
    ).toBe("Did not run: the prompt could not be sent to the session");
    expect(entryEnding({ status: "failed", source: "queue", reason: null }, "idle").words).toBe(
      "Did not run. No reason was recorded.",
    );
  });

  it("a failed turn and a refused turn say the reason in words", () => {
    expect(
      entryEnding(
        { status: "failed", source: "record", reason: "session_deleted_externally" },
        "idle",
      ).words,
    ).toBe("Failed: the session was deleted in Kiro, outside kiro-remote");
    expect(
      entryEnding({ status: "refused", source: "record", reason: "refusal" }, "idle").words,
    ).toBe("Refused: Kiro refused the request");
  });

  it("a code that is not known and a free text are shown as they are", () => {
    expect(reasonWords("something_new")).toBe("something_new");
    const text = "no Kiro key could be read for this login. Connect the assistant again";
    expect(reasonWords(text)).toBe(text);
    expect(reasonWords("  spaced  ")).toBe("spaced");
    expect(reasonWords("toString")).toBe("toString");
    expect(reasonWords("__proto__")).toBe("__proto__");
    expect(reasonWords(null)).toBeUndefined();
    expect(reasonWords(" ")).toBeUndefined();
  });

  it("a prompt that waits or starts has words of its own", () => {
    expect(entryEnding({ status: "queued", source: "queue", reason: null }, "running").words).toBe(
      "Waiting in the queue",
    );
    expect(entryEnding({ status: "starting", source: "queue", reason: null }, "idle")).toEqual({
      tone: "neutral",
      over: false,
      words: "Starting",
    });
  });
});

describe("how long, in words", () => {
  it("rounds down, so that it never says more than is known", () => {
    expect(spanWords(59_000)).toBe("less than a minute");
    expect(spanWords(60_000)).toBe("1 minute");
    expect(spanWords(179_000)).toBe("2 minutes");
    expect(spanWords(59 * 60_000 + 59_000)).toBe("59 minutes");
    expect(spanWords(60 * 60_000)).toBe("1 hour");
    expect(spanWords(3 * 60 * 60_000 + 59 * 60_000)).toBe("3 hours");
  });
});

describe("what a turn was asked, when the server has cut it", () => {
  const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(" ");

  it("a text under 200 characters is shown as it is", () => {
    expect(askedWords("Fix the parser")).toBe("Fix the parser");
    expect(askedWords("")).toBe("");
    expect(askedWords("a".repeat(199))).toBe("a".repeat(199));
  });

  it("a text of 200 characters is a cut one: it ends at a whole word and says that there is more", () => {
    const cut = Array.from(words(60)).slice(0, 200).join("");
    const out = askedWords(cut);
    expect(out.endsWith("\u2026")).toBe(true);
    const body = out.slice(0, -1);
    expect(cut.startsWith(body)).toBe(true);
    // What is left is whole words: the next character of the cut text is a space.
    expect(cut[body.length]).toBe(" ");
    expect(body).toMatch(/word\d+$/);
  });

  it("a cut at a space does not lose the word before it", () => {
    const head = `${"a".repeat(194)} bbbb`;
    expect(head).toHaveLength(199);
    const out = askedWords(`${head} `);
    expect(out).toBe(`${head}\u2026`);
  });

  it("a text with no space is kept to its characters, with the ellipsis", () => {
    expect(askedWords("x".repeat(200))).toBe(`${"x".repeat(200)}\u2026`);
  });

  it("never leaves half a character or a replacement character at the end", () => {
    const pairs = "\u{1F600}".repeat(200);
    expect(askedWords(pairs)).toBe(`${pairs}\u2026`);
    expect(askedWords(`${"a".repeat(199)}\uD83D`)).toBe(`${"a".repeat(199)}\u2026`);
    expect(askedWords(`${"a".repeat(199)}\uFFFD`)).toBe(`${"a".repeat(199)}\u2026`);
  });
});
