import { describe, expect, it } from "vitest";
import { listed, page, sessionsAt } from "./fixtures.ts";
import {
  LIST_ROWS,
  type ListState,
  listLeft,
  listOpened,
  listRefreshed,
  listReturned,
  listScreen,
  listTouched,
  loadedMore,
  MAX_PAGES,
  PAGE_LIMIT,
  pageArgs,
  pageFailed,
  pageRead,
  pageStarted,
} from "./list.ts";
import { listNoteFor } from "./render-list.ts";
import {
  FAST_MS,
  listStopFor,
  nextListRead,
  QUIET_MS,
  SLOW_MS,
  SLOWER_AFTER_MS,
  SLOWER_MS,
} from "./schedule.ts";
import type { SessionsPage } from "./wire.ts";

const T0 = 1_000_000;
const deleted = (_n?: number) => ({ status: "deleted" });

/** Read the pages one after the other, as the follower does, and return what was asked for. */
function feed(l: ListState, pages: SessionsPage[], now = T0) {
  const asked: Array<{ limit: number; cursor?: string }> = [];
  let s = l;
  for (const p of pages) {
    s = pageStarted(s);
    asked.push(pageArgs(s));
    s = pageRead(s, p, now);
  }
  return { s, asked };
}

const ids = (l: ListState) => l.rows.map((r) => r.id);

describe("a round of the list", () => {
  it("asks for the most the tool gives, and has ten rows after one page of live sessions", () => {
    const { s, asked } = feed(listOpened(T0), [page(sessionsAt("a", 30), "c1")]);
    expect(PAGE_LIMIT).toBe(100);
    expect(asked).toEqual([{ limit: 100 }]);
    expect(s.rows).toHaveLength(30);
    expect(s.cursor).toBe("c1");
    expect(s.loaded).toBe(true);
    expect(s.round).toBeNull();
  });

  it("a page that is mostly deleted sessions: reads on until it has ten rows", () => {
    // 95 of 100 are deleted, so the first page gives 5 rows, which is not ten.
    const first = page(
      sessionsAt("a", 100, (n) => (n < 95 ? deleted(n) : {})),
      "c1",
    );
    const second = page(
      sessionsAt("b", 100, (n) => (n < 90 ? deleted(n) : {})),
      "c2",
    );
    let s = pageRead(pageStarted(listOpened(T0)), first, T0);
    // Nothing is shown yet and the round goes on at once, not after 30 seconds.
    expect(s.rows).toEqual([]);
    expect(s.loaded).toBe(false);
    expect(s.round?.rows).toHaveLength(5);
    expect(nextListRead(s, T0)).toEqual({ read: "list", at: T0 });
    s = pageRead(pageStarted(s), second, T0);
    expect(s.rows).toHaveLength(15);
    expect(s.rows.every((r) => r.status !== "deleted")).toBe(true);
    expect(s.cursor).toBe("c2");
    expect(s.round).toBeNull();
    expect(s.cutShort).toBe(false);
  });

  it("the second call carries the cursor of the first", () => {
    const first = page(sessionsAt("a", 3, deleted), "c1");
    const { asked } = feed(listOpened(T0), [first, page([listed("x")], null)]);
    expect(asked).toEqual([{ limit: 100 }, { limit: 100, cursor: "c1" }]);
  });

  it("only deleted sessions over several pages, down to the end: says that there are none", () => {
    const gone = (prefix: string) => page(sessionsAt(prefix, 100, deleted));
    const { s } = feed(listOpened(T0), [
      { ...gone("a"), cursor: "c1" },
      { ...gone("b"), cursor: "c2" },
      gone("c"),
    ]);
    expect(s.rows).toEqual([]);
    expect(s.loaded).toBe(true);
    expect(s.cursor).toBeNull();
    expect(s.cutShort).toBe(false);
    expect(listNoteFor(s)).toBe(
      "No Kiro sessions yet. Ask your assistant to launch one, and it will show up here.",
    );
  });

  it("only deleted sessions, and the bound is reached first: does not say that there are none", () => {
    const pages = Array.from({ length: MAX_PAGES }, (_, i) =>
      page(sessionsAt(`p${i}-`, 100, deleted), `c${i + 1}`),
    );
    const { s, asked } = feed(listOpened(T0), pages);
    expect(asked).toHaveLength(MAX_PAGES);
    expect(s.rows).toEqual([]);
    expect(s.cutShort).toBe(true);
    expect(s.cursor).toBe(`c${MAX_PAGES}`);
    expect(s.scanned).toBe(500);
    const note = listNoteFor(s);
    expect(note).toBe("No sessions among the newest 500. Choose Load more to look further.");
    expect(note).not.toMatch(/no sessions\.$/i);
  });

  it("stops at the bound with some rows, says so, and Load more goes on from the cursor", () => {
    // One live session in each page, so the bound comes before ten rows.
    const live = (i: number) =>
      page(
        sessionsAt(`p${i}-`, 100, (n) => (n === 0 ? {} : deleted(n))).map((x, k) => ({
          ...x,
          updatedAt: new Date(
            Date.parse("2026-12-25T10:00:00Z") - (i * 100 + k) * 1000,
          ).toISOString(),
        })),
        `c${i + 1}`,
      );
    const { s } = feed(
      listOpened(T0),
      Array.from({ length: MAX_PAGES }, (_, i) => live(i)),
    );
    expect(s.rows).toHaveLength(MAX_PAGES);
    expect(s.cutShort).toBe(true);
    expect(listNoteFor(s)).toBe(
      "Stopped after looking through 500 sessions. Choose Load more to go on.",
    );

    const more = loadedMore(s, T0 + 10);
    expect(more.moreNow).toBe(true);
    expect(nextListRead(more, T0 + 10)).toEqual({ read: "list", at: T0 + 10 });
    const started = pageStarted(more);
    expect(pageArgs(started)).toEqual({ limit: 100, cursor: `c${MAX_PAGES}` });
    // The rows shown stay while the round reads, and the new ones are added at its end.
    expect(started.rows).toEqual(s.rows);
    const done = pageRead(started, page(sessionsAt("z", 20), null), T0 + 20);
    expect(done.rows).toHaveLength(MAX_PAGES + 20);
    expect(ids(done).slice(0, MAX_PAGES)).toEqual(ids(s));
    expect(done.cursor).toBeNull();
    expect(done.cutShort).toBe(false);
    expect(done.pages).toBe(MAX_PAGES + 1);
  });

  it("Load more reads for ten more rows and no more", () => {
    const first = feed(listOpened(T0), [page(sessionsAt("a", 12), "c1")]).s;
    const m = pageStarted(loadedMore(first, T0 + 5));
    expect(m.round?.want).toBe(12 + LIST_ROWS);
    // A page of 3 does not make ten: the round asks for the next one at once.
    const part = pageRead(m, page(sessionsAt("b", 3), "c2"), T0 + 6);
    expect(part.round).not.toBeNull();
    expect(part.rows).toHaveLength(12);
    const done = pageRead(
      pageStarted(part),
      page(
        sessionsAt("c", 9, () => ({}), 3),
        "c3",
      ),
      T0 + 7,
    );
    expect(done.rows).toHaveLength(24);
    expect(done.cursor).toBe("c3");
  });

  it("Load more does nothing without a cursor or when stopped for failures", () => {
    const end = feed(listOpened(T0), [page(sessionsAt("a", 3), null)]).s;
    expect(loadedMore(end, T0)).toBe(end);
    const more = feed(listOpened(T0), [page(sessionsAt("a", 12), "c1")]).s;
    const failed = pageFailed(pageFailed(more, "x", T0), "x", T0);
    expect(loadedMore(failed, T0)).toBe(failed);
  });

  it("Load more during a refresh is remembered and done when the refresh ends", () => {
    const all = sessionsAt("s", 40);
    const loaded = feed(listOpened(T0), [page(all.slice(0, 12), "c1")]).s;
    // A refresh is under way: its first page has been asked for.
    const refreshing = pageStarted(listRefreshed(loaded, T0 + 1), T0 + 1);
    const clicked = loadedMore(refreshing, T0 + 2);
    expect(clicked.moreAfter).toBe(true);
    expect(clicked.moreNow).toBe(false);
    // A second click asks for what is already asked: nothing changes.
    expect(loadedMore(clicked, T0 + 2)).toBe(clicked);
    const ended = pageRead(clicked, page(all.slice(0, 12), "c1"), T0 + 3);
    expect(ended.moreNow).toBe(true);
    expect(ended.moreAfter).toBe(false);
    // It reads from the cursor the refresh left, and the rows add up.
    const more = pageRead(pageStarted(ended, T0 + 3), page(all.slice(12, 24), "c2"), T0 + 4);
    expect(more.rows).toHaveLength(24);
    expect(more.moreNow).toBe(false);
  });

  it("Load more during a refresh is dropped when the refresh finds the end of the list", () => {
    const loaded = feed(listOpened(T0), [page(sessionsAt("s", 12), "c1")]).s;
    const clicked = loadedMore(pageStarted(listRefreshed(loaded, T0 + 1), T0 + 1), T0 + 2);
    const ended = pageRead(clicked, page(sessionsAt("s", 12), null), T0 + 3);
    expect(ended.moreNow).toBe(false);
    expect(ended.moreAfter).toBe(false);
  });

  it("Load more during a refresh that fails is forgotten", () => {
    const loaded = feed(listOpened(T0), [page(sessionsAt("s", 12), "c1")]).s;
    const clicked = loadedMore(pageStarted(listRefreshed(loaded, T0 + 1), T0 + 1), T0 + 2);
    const failed = pageFailed(clicked, "boom", T0 + 3);
    expect(failed.moreAfter).toBe(false);
    expect(failed.moreNow).toBe(false);
  });

  it("a second click on Load more while it loads does nothing", () => {
    const loaded = feed(listOpened(T0), [page(sessionsAt("s", 12), "c1")]).s;
    const loading = pageStarted(loadedMore(loaded, T0 + 1), T0 + 1);
    expect(loadedMore(loading, T0 + 2)).toBe(loading);
  });

  it("says when a read has been under way, for the screen", () => {
    const s = pageStarted(listOpened(T0), T0 + 5);
    expect(s.readSince).toBe(T0 + 5);
    expect(pageRead(s, page(sessionsAt("a", 12), null), T0 + 9).readSince).toBeNull();
    expect(pageFailed(s, "x", T0 + 9).readSince).toBeNull();
  });

  it("a session that is on two pages is shown once", () => {
    const dup = listed("a1");
    const { s } = feed(listOpened(T0), [
      page([dup, ...sessionsAt("b", 4)], "c1"),
      page([dup, ...sessionsAt("c", 8)], null),
    ]);
    expect(ids(s).filter((i) => i === "a1")).toHaveLength(1);
  });

  it("an answer for a round that is gone changes nothing", () => {
    const s = listOpened(T0);
    expect(pageRead(s, page(sessionsAt("a", 3)), T0)).toBe(s);
  });
});

describe("a refresh of a list where more was loaded", () => {
  /** 24 sessions shown, from two pages. */
  function loaded() {
    const all = sessionsAt("s", 40);
    let s = feed(listOpened(T0), [page(all.slice(0, 12), "c1")]).s;
    s = pageRead(pageStarted(loadedMore(s, T0 + 1)), page(all.slice(12, 24), "c2"), T0 + 2);
    return { s, all };
  }

  it("keeps every row once, puts the new session on top, drops the deleted one, and does not move until it is done", () => {
    const { s, all } = loaded();
    expect(s.rows).toHaveLength(24);
    expect(s.pages).toBe(2);

    // Since then: a new session, and s5 was deleted (a delete is a write, so it is the newest).
    const fresh = listed("new", { updatedAt: "2026-12-25T10:05:00.000Z" });
    const gone = { ...all[4], status: "deleted", updatedAt: "2026-12-25T10:06:00.000Z" };
    const now = [gone, fresh, ...all.filter((x) => x.id !== "s5")];

    let r = listRefreshed(s, T0 + 100);
    r = pageStarted(r);
    expect(r.round?.kind).toBe("again");
    expect(pageArgs(r)).toEqual({ limit: 100 });
    r = pageRead(r, page(now.slice(0, 12), "d1"), T0 + 101);
    // The first page ends well above the last row shown: the round goes on, and the screen is as it was.
    expect(r.round).not.toBeNull();
    expect(r.rows).toBe(s.rows);
    r = pageStarted(r);
    expect(pageArgs(r)).toEqual({ limit: 100, cursor: "d1" });
    r = pageRead(r, page(now.slice(12, 24), "d2"), T0 + 102);
    expect(r.round).not.toBeNull();
    expect(r.rows).toBe(s.rows);
    r = pageRead(pageStarted(r), page(now.slice(24, 36), "d3"), T0 + 103);

    expect(r.round).toBeNull();
    expect(ids(r)[0]).toBe("new");
    expect(ids(r)).not.toContain("s5");
    // Every row that was shown and still exists is there, once, in the order of the server.
    const expected = ["new", ...all.filter((x) => x.id !== "s5").map((x) => x.id)].slice(
      0,
      ids(r).length,
    );
    expect(ids(r)).toEqual(expected);
    expect(new Set(ids(r)).size).toBe(ids(r).length);
    for (const row of s.rows) {
      if (row.id !== "s5") {
        expect(ids(r)).toContain(row.id);
      }
    }
    // The cursor is the one of the last page read, so Load more goes on from there.
    expect(r.cursor).toBe("d3");
    expect(r.pages).toBe(3);
    // Something changed, so the quiet clock starts again.
    expect(r.lastChangeAt).toBe(T0 + 103);
  });

  it("a refresh that finds the same list reads one page and changes nothing", () => {
    const first = page(sessionsAt("a", 30), "c1");
    const s = feed(listOpened(T0), [first]).s;
    const r = feed(listRefreshed(s, T0 + 5), [first], T0 + 6).s;
    expect(r.rows).toEqual(s.rows);
    expect(r.round).toBeNull();
    expect(r.pages).toBe(1);
    expect(r.lastChangeAt).toBe(s.lastChangeAt);
  });

  it("reads back as far as the person had loaded, past the bound of a first round", () => {
    // 7 full pages of live sessions, loaded by Load more again and again.
    const all = sessionsAt("s", 700);
    let s = feed(listOpened(T0), [page(all.slice(0, 100), "c1")]).s;
    for (let i = 1; i < 7; i++) {
      s = pageRead(
        pageStarted(loadedMore(s, T0)),
        page(all.slice(i * 100, (i + 1) * 100), `c${i + 1}`),
        T0,
      );
    }
    expect(s.pages).toBe(7);
    expect(pageStarted(listRefreshed(s, T0)).round?.bound).toBe(7);
  });

  it("a failed read keeps the rows and drops the round", () => {
    const { s } = loaded();
    const r = pageFailed(pageStarted(listRefreshed(s, T0 + 9)), "boom", T0 + 10);
    expect(r.rows).toBe(s.rows);
    expect(r.round).toBeNull();
    expect(r.failures).toBe(1);
    expect(r.error).toBe("boom");
  });
});

describe("leaving the list and coming back", () => {
  it("drops the round and the call under way, and keeps the rows", () => {
    const s = pageStarted(feed(listOpened(T0), [page(sessionsAt("a", 12), "c1")]).s);
    expect(s.reading).toBe(true);
    const left = listLeft(s);
    expect(left.rows).toBe(s.rows);
    expect(left.round).toBeNull();
    expect(left.reading).toBe(false);
    expect(left.cursor).toBe("c1");
  });

  it("returning reads at once, and forgets earlier failures", () => {
    const base = feed(listOpened(T0), [page(sessionsAt("a", 12), "c1")]).s;
    const back = listReturned(pageFailed(pageFailed(base, "x", T0 + 1), "x", T0 + 2), T0 + 50);
    expect(back.failures).toBe(0);
    expect(nextListRead(back, T0 + 50)).toEqual({ read: "list", at: T0 + 50 });
    expect(back.rows).toBe(base.rows);
  });
});

describe("nextListRead: the rows of the table (design 5.4)", () => {
  const settled = (): ListState => feed(listOpened(T0), [page(sessionsAt("a", 12), "c1")], T0).s;

  it("opened: at once", () => {
    expect(nextListRead(listOpened(T0), T0)).toEqual({ read: "list", at: T0 });
  });

  it("while a call is under way: nothing, because only one runs at a time", () => {
    expect(nextListRead(pageStarted(listOpened(T0)), T0)).toEqual({
      read: null,
      why: { kind: "reading" },
    });
  });

  it("at rest: every 30 seconds after the last round, and not every 3", () => {
    expect(SLOW_MS).toBe(30_000);
    expect(FAST_MS).toBeLessThan(SLOW_MS);
    expect(nextListRead(settled(), T0 + 1_000)).toEqual({ read: "list", at: T0 + SLOW_MS });
  });

  it("after 10 minutes without a change: every 60 seconds", () => {
    const s = { ...settled(), lastReadEndAt: T0 + SLOWER_AFTER_MS };
    expect(nextListRead(s, T0 + SLOWER_AFTER_MS + 1)).toEqual({
      read: "list",
      at: T0 + SLOWER_AFTER_MS + SLOWER_MS,
    });
    // Just before the ten minutes it is still every 30 seconds.
    const before = { ...settled(), lastReadEndAt: T0 + SLOWER_AFTER_MS - 1_000 };
    expect(nextListRead(before, T0 + SLOWER_AFTER_MS - 500)).toEqual({
      read: "list",
      at: T0 + SLOWER_AFTER_MS - 1_000 + SLOW_MS,
    });
  });

  it("a change in the rows brings the 30 seconds back", () => {
    let s = settled();
    s = listRefreshed(s, T0 + SLOWER_AFTER_MS);
    const other = page([listed("new"), ...sessionsAt("a", 12)], "c1");
    s = pageRead(pageStarted(s), other, T0 + SLOWER_AFTER_MS + 1);
    expect(nextListRead(s, T0 + SLOWER_AFTER_MS + 2)).toEqual({
      read: "list",
      at: T0 + SLOWER_AFTER_MS + 1 + SLOW_MS,
    });
  });

  it("after an hour without a change or a touch: nothing, until a touch or back on screen", () => {
    const s = settled();
    expect(nextListRead(s, T0 + QUIET_MS)).toEqual({ read: null, why: { kind: "quiet" } });
    const touched = listTouched(s, T0 + QUIET_MS);
    expect(nextListRead(touched, T0 + QUIET_MS)).toEqual({ read: "list", at: T0 + QUIET_MS });
    // A touch that is not at the end of a quiet hour only moves the clock.
    const early = listTouched(s, T0 + 10);
    expect(early.readNow).toBe(false);
    // Back on screen counts as a touch.
    const off = listScreen(s, false, T0 + QUIET_MS - 5);
    const on = listScreen(off, true, T0 + QUIET_MS + 5);
    expect(nextListRead(on, T0 + QUIET_MS + 5)).toEqual({ read: "list", at: T0 + QUIET_MS + 5 });
  });

  it("off screen: nothing, at any time and in any state", () => {
    const off = listScreen(settled(), false, T0 + 1);
    expect(nextListRead(off, T0 + 1)).toEqual({ read: null, why: { kind: "offscreen" } });
    expect(nextListRead(off, T0 + SLOW_MS * 3)).toEqual({ read: null, why: { kind: "offscreen" } });
    const midRound = listScreen(
      pageRead(pageStarted(listOpened(T0)), page(sessionsAt("a", 3, deleted), "c1"), T0),
      false,
      T0 + 1,
    );
    expect(nextListRead(midRound, T0 + 1)).toEqual({ read: null, why: { kind: "offscreen" } });
  });

  it("back on screen: at once", () => {
    const off = listScreen(settled(), false, T0 + 1);
    const on = listScreen(off, true, T0 + 5_000);
    expect(nextListRead(on, T0 + 5_000)).toEqual({ read: "list", at: T0 + 5_000 });
  });

  it("two failed reads in a row: nothing, until Refresh; one is tried again at the slow pace", () => {
    const one = pageFailed(pageStarted(settled()), "boom", T0 + 100);
    expect(nextListRead(one, T0 + 100)).toEqual({ read: "list", at: T0 + 100 + SLOW_MS });
    const two = pageFailed(pageStarted(one), "boom", T0 + 200);
    expect(nextListRead(two, T0 + 200)).toEqual({ read: null, why: { kind: "failed" } });
    expect(listStopFor(two, T0 + SLOW_MS * 10)?.kind).toBe("failed");
    const refreshed = listRefreshed(two, T0 + 300);
    expect(nextListRead(refreshed, T0 + 300)).toEqual({ read: "list", at: T0 + 300 });
  });

  it("Load more: at once", () => {
    expect(nextListRead(loadedMore(settled(), T0 + 5), T0 + 5)).toEqual({
      read: "list",
      at: T0 + 5,
    });
  });

  it("a round with a page to read: the next page at once, not 30 seconds later", () => {
    const mid = pageRead(
      pageStarted(listOpened(T0)),
      page(sessionsAt("a", 3, deleted), "c1"),
      T0 + 7,
    );
    expect(nextListRead(mid, T0 + 7)).toEqual({ read: "list", at: T0 + 7 });
  });
});
