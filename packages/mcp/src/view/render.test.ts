import { describe, expect, it } from "vitest";
import { listed, page, sessionsAt } from "./fixtures.ts";
import {
  type ListState,
  listOpened,
  listRefreshed,
  loadedMore,
  pageFailed,
  pageRead,
  pageStarted,
  rowTitle,
} from "./list.ts";
import {
  growText,
  noticeFor,
  noticeTone,
  setLive,
  showsAsked,
  statusGlyph,
  stepLabel,
  WORKING,
  WORKING_NOT_LIVE,
} from "./render.ts";
import {
  followList,
  listFreshness,
  listNotice,
  listNoticeTone,
  orbFor,
  rowAge,
  rowAgeName,
} from "./render-list.ts";
import { opened } from "./state.ts";

/** The part of a DOM text node and element that growText touches. */
function fakeNode(initial: string) {
  const text = { nodeType: 3, data: initial, appended: [] as string[] } as {
    nodeType: number;
    data: string;
    appended: string[];
    appendData(s: string): void;
  };
  text.appendData = (s: string) => {
    text.data += s;
    text.appended.push(s);
  };
  const node = {
    firstChild: text as unknown,
    lastChild: text as unknown,
    get textContent() {
      return (node.firstChild as typeof text | null)?.data ?? "";
    },
    set textContent(v: string) {
      const fresh = { ...text, data: v, appended: [] as string[] };
      fresh.appendData = (s: string) => {
        fresh.data += s;
        fresh.appended.push(s);
      };
      node.firstChild = fresh;
      node.lastChild = fresh;
      replaced++;
    },
  };
  let replaced = 0;
  return { node, text, replaced: () => replaced };
}

describe("a text that grows in the log", () => {
  it("adds what is new to the text node and does not replace it", () => {
    const { node, text, replaced } = fakeNode("Hello");
    growText(node as never, "Hello, wor");
    growText(node as never, "Hello, world");
    expect(text.appended).toEqual([", wor", "ld"]);
    expect(node.textContent).toBe("Hello, world");
    expect(node.firstChild).toBe(text);
    expect(replaced()).toBe(0);
  });

  it("says nothing again when the text did not change", () => {
    const { node, text } = fakeNode("Same");
    growText(node as never, "Same");
    expect(text.appended).toEqual([]);
  });

  it("replaces the text when it is not a continuation", () => {
    const { node, replaced } = fakeNode("Hello");
    growText(node as never, "Goodbye");
    expect(node.textContent).toBe("Goodbye");
    expect(replaced()).toBe(1);
  });
});

describe("what the list tells a person", () => {
  const T0 = 1_000_000;
  const ids = (l: ListState) => l.rows.map((r) => r.id);
  const shown = (n: number, from = 0) => sessionsAt("s", n, () => ({}), from);

  function loaded(n: number, cursor: string | null): ListState {
    return pageRead(pageStarted(listOpened(T0), T0), page(shown(n), cursor), T0 + 1);
  }

  it("when the last page has loaded the focus goes to the first new row, and the line says how many", () => {
    const before = loaded(12, "c1");
    let out = followList({ moreFrom: null, known: null }, before, ids(before));
    expect(out.focus).toBeUndefined();
    const clicked = loadedMore(before, T0 + 2);
    out = followList(out, clicked, ids(clicked));
    expect(out.moreFrom?.size).toBe(12);
    const reading = pageStarted(clicked, T0 + 2);
    out = followList(out, reading, ids(reading));
    expect(out.focus).toBeUndefined();
    // The last page: no cursor, so the button goes away.
    const done = pageRead(reading, page(shown(5, 12), null), T0 + 3);
    out = followList(out, done, ids(done));
    expect(out.focus).toBe("s13");
    expect(out.announce).toBe("5 sessions loaded.");
    expect(out.moreFrom).toBeNull();
    // Nothing more is said at the next draw.
    const again = followList(out, done, ids(done));
    expect(again.focus).toBeUndefined();
    expect(again.announce).toBeUndefined();
  });

  it("when nothing came the focus goes to the last row and the line says so", () => {
    const before = loaded(12, "c1");
    let out = followList({ moreFrom: null, known: new Set(ids(before)) }, before, ids(before));
    const clicked = loadedMore(before, T0 + 2);
    out = followList(out, clicked, ids(clicked));
    const done = pageRead(pageStarted(clicked, T0 + 2), page([], null), T0 + 3);
    out = followList(out, done, ids(done));
    expect(out.focus).toBe("s12");
    expect(out.announce).toBe("No more sessions.");
  });

  it("a Load more that waits for a refresh is one that is under way", () => {
    const before = loaded(12, "c1");
    const refreshing = pageStarted(listRefreshed(before, T0 + 2), T0 + 2);
    const clicked = loadedMore(refreshing, T0 + 2);
    const out = followList({ moreFrom: null, known: new Set(ids(before)) }, clicked, ids(clicked));
    expect(out.moreFrom?.size).toBe(12);
  });

  it("new rows at the top are announced once, and the first draw says nothing", () => {
    const before = loaded(12, "c1");
    let out = followList({ moreFrom: null, known: null }, before, ids(before));
    expect(out.announce).toBeUndefined();
    const refreshed = pageRead(
      pageStarted(listRefreshed(before, T0 + 5), T0 + 5),
      page([listed("new1"), ...shown(12)], "c1"),
      T0 + 6,
    );
    out = followList(out, refreshed, ids(refreshed));
    expect(out.announce).toBe("1 new session.");
    out = followList(out, refreshed, ids(refreshed));
    expect(out.announce).toBeUndefined();
  });

  it("a row opens its session with its own title", () => {
    const l = loaded(3, null);
    expect(rowTitle(l, "s2")).toBe("Session s2");
    expect(rowTitle(l, "nope")).toBeNull();
    expect(rowTitle(undefined, "s2")).toBeNull();
    const untitled = pageRead(
      pageStarted(listOpened(T0), T0),
      page([listed("u1", { title: "  " }), listed("u2", { title: null })], null),
      T0 + 1,
    );
    expect(rowTitle(untitled, "u1")).toBeNull();
    expect(rowTitle(untitled, "u2")).toBeNull();
  });
});

describe("the line at the bottom of the list", () => {
  const T0 = 1_000_000;
  it("counts from the last answer, and a failed read neither moves it nor goes unsaid", () => {
    let l = pageRead(pageStarted(listOpened(T0), T0), page(sessionsAt("a", 3), null), T0 + 1_000);
    expect(listFreshness(l, T0 + 2_000)).toBe("Read just now");
    l = pageFailed(pageStarted(listRefreshed(l, T0 + 40_000), T0 + 40_000), "x", T0 + 41_000);
    expect(listFreshness(l, T0 + 42_000)).toBe("Read 41 seconds ago, the last read failed");
    expect(listFreshness(listOpened(T0), T0)).toBe("Reading\u2026");
  });

  it("says when it does not read now", () => {
    const l = pageRead(pageStarted(listOpened(T0), T0), page(sessionsAt("a", 3), null), T0);
    expect(listFreshness(l, T0 + 61 * 60_000)).toBe("Read an hour ago, not reading now");
  });
});

describe("what the list tells a person, in the cases a review found", () => {
  const T0 = 1_000_000;
  const ids = (l: ListState) => l.rows.map((r) => r.id);
  const shown = (n: number, from = 0) => sessionsAt("s", n, () => ({}), from);
  const loaded = (n: number, cursor: string | null): ListState =>
    pageRead(pageStarted(listOpened(T0), T0), page(shown(n), cursor), T0 + 1);

  it("a refresh of 100 rows that brings one new session and a second page announces the one", () => {
    const l = loaded(100, "c1");
    const known = new Set(ids(l));
    // A refresh reads whole pages: the new session on top, and the older rows of the next page below.
    const after = ["new1", ...shown(199).map((r) => r.id)];
    const out = followList({ moreFrom: null, known }, l, after);
    expect(out.announce).toBe("1 new session.");
  });

  it("a Load more that fails leaves the focus on the button, and says nothing of rows", () => {
    const before = loaded(12, "c1");
    let out = followList({ moreFrom: null, known: new Set(ids(before)) }, before, ids(before));
    const clicked = loadedMore(before, T0 + 2);
    out = followList(out, clicked, ids(clicked));
    const reading = pageStarted(clicked, T0 + 2);
    out = followList(out, reading, ids(reading));
    const failedOnce = pageFailed(reading, "boom", T0 + 3);
    out = followList(out, failedOnce, ids(failedOnce));
    expect(out.focus).toBeUndefined();
    expect(out.announce).toBeUndefined();
    expect(out.moreFrom).toBeNull();
  });

  it("a Load more whose failure stops the list sends the focus to Refresh, since the button goes", () => {
    const before = pageFailed(pageStarted(loaded(12, "c1"), T0 + 1), "boom", T0 + 2);
    let out = followList({ moreFrom: null, known: new Set(ids(before)) }, before, ids(before));
    const clicked = loadedMore(before, T0 + 3);
    out = followList(out, clicked, ids(clicked));
    const stopped = pageFailed(pageStarted(clicked, T0 + 3), "boom", T0 + 4);
    out = followList(out, stopped, ids(stopped));
    expect(out.focus).toBe("refresh");
  });

  it("a Load more chosen during a refresh that brings a new session counts only what it loaded", () => {
    const before = loaded(12, "c1");
    let out = followList({ moreFrom: null, known: new Set(ids(before)) }, before, ids(before));
    const clicked = loadedMore(pageStarted(listRefreshed(before, T0 + 2), T0 + 2), T0 + 2);
    out = followList(out, clicked, ids(clicked));
    // The refresh ends with a new session on top, and the round of Load more is about to start.
    const refreshed = pageRead(clicked, page([listed("new1"), ...shown(12)], "c1"), T0 + 3);
    expect(refreshed.moreNow).toBe(true);
    out = followList(out, refreshed, ids(refreshed));
    expect(out.announce).toBe("1 new session.");
    expect(out.focus).toBeUndefined();
    const reading = pageStarted(refreshed, T0 + 3);
    out = followList(out, reading, ids(reading));
    const done = pageRead(reading, page(shown(5, 12), null), T0 + 4);
    out = followList(out, done, ids(done));
    expect(out.focus).toBe("s13");
    expect(out.announce).toBe("5 sessions loaded.");
  });

  it("a Load more chosen during a refresh that reads to the end of 101 to 199 sessions counts only what it loaded", () => {
    // Pages are 100 sessions: the first round holds 100 rows and a cursor.
    const first = loaded(100, "c1");
    let out = followList({ moreFrom: null, known: new Set(ids(first)) }, first, ids(first));
    const refreshing = pageStarted(listRefreshed(first, T0 + 2), T0 + 2);
    const clicked = loadedMore(refreshing, T0 + 2);
    expect(clicked.moreAfter).toBe(true);
    out = followList(out, clicked, ids(clicked));
    // The refresh brings one new session on top, and its page 1 ends before the old last row, so
    // it reads page 2, which is the last: no cursor, and so no round of Load more follows it.
    const page1 = pageRead(clicked, page([listed("new1"), ...shown(99)], "c1"), T0 + 3);
    expect(page1.round).not.toBeNull();
    const done = pageRead(
      pageStarted(page1, T0 + 3),
      page([...shown(1, 99), ...shown(50, 100)], null),
      T0 + 4,
    );
    expect(done.moreNow).toBe(false);
    expect(done.rows).toHaveLength(151);
    out = followList(out, done, ids(done));
    // The new session is news and is not counted as loaded, and the focus does not go to the top.
    expect(out.announce).toBe("1 new session. 50 sessions loaded.");
    expect(out.focus).toBe("s101");
  });

  it("a row's accessible name has no seconds, so it does not change at every draw", () => {
    const now = Date.parse("2026-12-25T10:00:00.000Z");
    const row = (msAgo: number) => listed("x", { updatedAt: new Date(now - msAgo).toISOString() });
    expect(rowAgeName(row(3_000), now)).toBe("Updated less than a minute ago");
    expect(rowAgeName(row(47_000), now)).toBe("Updated less than a minute ago");
    expect(rowAgeName(row(5 * 60_000), now)).toBe("Updated 5 minutes ago");
    expect(rowAgeName(listed("y", { updatedAt: null }), now)).toBe("");
  });
});

describe("what a row says of its time", () => {
  const now = Date.parse("2026-12-25T10:00:00.000Z");
  const at = new Date(now - 20 * 60_000).toISOString();

  it("a running session says no time, so that one that works all the time does not look stuck", () => {
    const row = listed("r", { status: "running", updatedAt: at });
    expect(rowAge(row, now)).toBe("");
    expect(rowAgeName(row, now)).toBe("");
  });

  it("the other states keep theirs", () => {
    for (const status of ["idle", "provisioning", "awaiting_permission", "failed", "deleted"]) {
      const row = listed("r", { status, updatedAt: at });
      expect(rowAge(row, now)).toBe("Updated 20 minutes ago");
      expect(rowAgeName(row, now)).toBe("Updated 20 minutes ago");
    }
  });
});

describe("orbFor", () => {
  it("gives each status of a session its glyph and the class that draws its row", () => {
    expect(orbFor("running")).toEqual({ icon: "spark", tone: "srow-running" });
    expect(orbFor("awaiting_permission")).toEqual({ icon: "shield", tone: "srow-urgent-warn" });
    expect(orbFor("failed")).toEqual({ icon: "cross", tone: "srow-urgent-bad" });
    expect(orbFor("provisioning")).toEqual({ icon: "spinner", tone: "srow-starting" });
    expect(orbFor("idle")).toEqual({ icon: "dot", tone: "srow-idle" });
  });

  it("shows a status that it does not know, or a deleted one, as the quiet dot", () => {
    for (const status of ["deleted", "", "something_new"]) {
      expect(orbFor(status)).toEqual({ icon: "dot", tone: "srow-other" });
    }
  });
});

describe("the tone of a notice (spec section 7.1: info, warn and bad on the page)", () => {
  const list = listOpened(1_000_000);

  it("a list that is only quiet is info: no class", () => {
    const stop = { kind: "quiet" } as const;
    expect(listNotice(list, stop)).toContain("Stopped reading");
    expect(listNoticeTone(list, stop)).toBe("");
    expect(listNoticeTone(list, undefined)).toBe("");
  });

  it("a failed read that is tried again is warn", () => {
    const retrying = { ...list, failures: 1 };
    expect(listNotice(retrying, undefined)).toBe("The last read failed. Trying again.");
    expect(listNoticeTone(retrying, undefined)).toBe("warn");
  });

  it("a list that stopped after failures is bad, also with failures counted", () => {
    const failed = { ...list, failures: 2, error: "no" };
    const stop = { kind: "failed" } as const;
    expect(listNotice(failed, stop)).toContain("could not be read");
    expect(listNoticeTone(failed, stop)).toBe("bad");
  });

  it("a session: retrying is warn, stopped, not found and deleted are bad, quiet is info", () => {
    const s = opened("s1", null, 1_000_000);
    expect(noticeTone(s, undefined)).toBe("");
    expect(noticeTone(s, { kind: "quiet" })).toBe("");
    const retrying = { ...s, failures: 1 };
    expect(noticeFor(retrying, undefined)).toBe("The last read failed. Trying again.");
    expect(noticeTone(retrying, undefined)).toBe("warn");
    expect(noticeTone(retrying, { kind: "failed" })).toBe("bad");
    expect(noticeTone({ ...s, notFound: true }, undefined)).toBe("bad");
    expect(noticeTone({ ...s, notFound: true, failures: 3 }, undefined)).toBe("bad");
  });
});

describe("the glyph of a step and the status in the header", () => {
  it("names the glyph of a step without a parenthesis or words after the title", () => {
    expect(stepLabel("completed")).toBe("completed");
    expect(stepLabel("failed")).toBe("failed");
    expect(stepLabel("in_progress")).toBe("running");
    expect(stepLabel("waiting_for_input")).toBe("waiting for input");
    for (const status of ["completed", "failed", "in_progress", "pending"]) {
      expect(stepLabel(status)).not.toMatch(/[()]|\.\.\./);
    }
  });

  it("gives each status of a session one glyph in the header, and the cross to a delete under way", () => {
    expect(statusGlyph("running", false)).toBe("spark");
    expect(statusGlyph("awaiting_permission", false)).toBe("shield");
    expect(statusGlyph("failed", false)).toBe("cross");
    expect(statusGlyph("deleted", false)).toBe("cross");
    expect(statusGlyph("idle", true)).toBe("cross");
    expect(statusGlyph("provisioning", false)).toBe("spinner");
    expect(statusGlyph("idle", false)).toBe("dot");
    expect(statusGlyph("something new", false)).toBe("dot");
  });
});

describe("Kiro is working, at the end of a running turn", () => {
  /** The part of the badge that setLive reads and writes: the badge and its text, which is its second child. */
  function badge() {
    const text = { textContent: "", className: "live-text" };
    const node = { hidden: true, className: "live", children: [{}, text] };
    return { node: node as never, text, state: node };
  }

  it("says Kiro is working while it is live, and the dots may move", () => {
    const b = badge();
    setLive(b.node, true, "live");
    expect(b.text.textContent).toBe(WORKING);
    expect(b.state.className).toBe("live");
    expect(b.state.hidden).toBe(false);
  });

  it("keeps the words and stills the dots when the turn is quiet or long", () => {
    const b = badge();
    setLive(b.node, true, "still");
    expect(b.text.textContent).toBe("Kiro is working");
    expect(b.state.className).toBe("live still");
  });

  it("says that it may be out of date when the reads are late or failed", () => {
    const b = badge();
    setLive(b.node, true, "stale");
    expect(b.text.textContent).toBe(WORKING_NOT_LIVE);
    expect(WORKING_NOT_LIVE).toBe("Running, may be out of date");
    expect(b.state.className).toBe("live stale");
  });

  it("is hidden and empty when the turn is not running", () => {
    const b = badge();
    setLive(b.node, true, "live");
    setLive(b.node, false, "live");
    expect(b.state.hidden).toBe(true);
    expect(b.text.textContent).toBe("");
  });
});

describe("the words of a prompt in the thread", () => {
  const follow = {} as never;

  it("shows them when there is something to say, for a person's turn and GitHub's", () => {
    expect(showsAsked("Fix the parser", null)).toBe(true);
  });

  it("hides an empty or blank prompt, so that no empty bubble or gap is left", () => {
    expect(showsAsked("", null)).toBe(false);
    expect(showsAsked("  \n\t ", null)).toBe(false);
  });

  it("hides them while a follow-up that is kept shows its whole text below", () => {
    expect(showsAsked("Fix the parser", follow)).toBe(false);
  });
});
