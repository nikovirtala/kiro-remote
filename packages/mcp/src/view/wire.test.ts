import { NOT_FOUND_WHY, SessionNotFoundError } from "@nikovirtala/kiro-remote-core";
import { describe, expect, it } from "vitest";
import {
  decodeActivity,
  decodeSession,
  decodeSessions,
  errorOf,
  hasDeleting,
  isNotFound,
  openingOf,
  outcomeOf,
  ReadError,
  sessionIdOf,
} from "./wire.ts";

const result = (structuredContent: unknown) => ({
  content: [{ type: "text", text: JSON.stringify(structuredContent) }],
  structuredContent,
});

describe("the session's id comes from the call that opened the page (SV-20)", () => {
  it("from the arguments", () => {
    expect(openingOf({ sessionId: "S1" }, undefined)).toEqual({ sessionId: "S1" });
  });

  it("from the result when the arguments have none", () => {
    expect(openingOf({}, result({ session: { id: "S2", title: "Fix" } }))).toEqual({
      sessionId: "S2",
      title: "Fix",
    });
  });

  it("from the text of the result when it has no structured content", () => {
    const text = {
      content: [{ type: "text", text: JSON.stringify({ session: { id: "S3", title: null } }) }],
    };
    expect(openingOf(undefined, text)).toEqual({ sessionId: "S3" });
  });

  it("the arguments win, and a title of another session is not taken", () => {
    expect(
      openingOf({ sessionId: "S1" }, result({ session: { id: "S9", title: "Other" } })),
    ).toEqual({
      sessionId: "S1",
    });
  });

  it("from the server's 'not found' for the session, when a host sends no arguments", () => {
    const failed = (text: string) => ({ isError: true, content: [{ type: "text", text }] });
    expect(openingOf(undefined, failed("session not found: S4"))).toEqual({ sessionId: "S4" });
    expect(openingOf({}, failed("REST API error 404: session not found: S5"))).toEqual({
      sessionId: "S5",
    });
    // Another failure names no session, and a text that only looks like it is not read.
    expect(openingOf({}, failed("Tool kiro_get_session not found"))).toEqual({});
    expect(openingOf({}, failed("session not found: ../x"))).toEqual({});
    expect(openingOf({}, failed("session not found: S4 and more"))).toEqual({});
    expect(openingOf({}, { content: [{ type: "text", text: "session not found: S6" }] })).toEqual(
      {},
    );
  });

  it("from every 'not found' that core makes, with the reason its owner is told, in process and over REST", () => {
    // core's own error and reasons; test/view-not-found.test.ts reads them from the real service.
    const texts = [
      new SessionNotFoundError("S7").message,
      new SessionNotFoundError("S7", NOT_FOUND_WHY.external).message,
      new SessionNotFoundError("S7", NOT_FOUND_WHY.unconfirmed).message,
    ];
    expect(texts[1]).toBe("session not found: S7 (deleted outside kiro-remote)");
    for (const text of [...texts, ...texts.map((t) => `REST API error 404: ${t}`)]) {
      expect(
        openingOf(undefined, { isError: true, content: [{ type: "text", text }] }),
        text,
      ).toEqual({ sessionId: "S7" });
    }
  });

  it("nothing else is read: not a list, not a nested id, not a url", () => {
    expect(openingOf({}, result({ sessions: [{ id: "S1" }] }))).toEqual({});
    expect(openingOf({ sessionId: 7 }, undefined)).toEqual({});
    expect(openingOf({ session: { id: "S1" }, id: "S1" }, undefined)).toEqual({});
    expect(openingOf({}, { isError: true, content: [{ type: "text", text: "S1" }] })).toEqual({});
  });

  it.each(["", "a b", "../x", "x/y", "<b>", "a".repeat(129), "S1\n"])("refuses the id %j", (id) => {
    expect(sessionIdOf(id)).toBeUndefined();
  });

  it.each(["01MAPK8QJBGEFEBDR25JSHGVB5", "9f1c2d3e-0000-4000-8000-000000000001", "s_1.a:b"])(
    "takes the id %j",
    (id) => {
      expect(sessionIdOf(id)).toBe(id);
    },
  );
});

describe("reading a tool result", () => {
  it("structured content first, then the text", () => {
    expect(
      outcomeOf({ structuredContent: { a: 1 }, content: [{ type: "text", text: '{"a":2}' }] })
        .payload,
    ).toEqual({ a: 1 });
    expect(outcomeOf({ content: [{ type: "text", text: '{"a":2}' }] }).payload).toEqual({ a: 2 });
    expect(outcomeOf({ content: [{ type: "text", text: "not json" }] }).payload).toBeUndefined();
  });

  it("an error keeps its text and no payload", () => {
    const o = outcomeOf({ isError: true, content: [{ type: "text", text: '{"a":1}' }] });
    expect(o).toMatchObject({ isError: true, payload: undefined, text: '{"a":1}' });
  });

  it("knows 'not found' in the words the server says for a session, in process and over REST", () => {
    for (const text of [
      "session not found: S1",
      "session not found: S1 (the session is gone)",
      "REST API error 404: session not found: S1",
      "Session Not Found",
    ]) {
      expect(isNotFound(text)).toBe(true);
    }
    expect(
      errorOf(
        outcomeOf({ isError: true, content: [{ type: "text", text: "session not found: S1" }] }),
      ),
    ).toMatchObject({ notFound: true });
  });

  it("does not take other failures that contain the words for a session that is not found", () => {
    for (const text of [
      "timeout",
      "getaddrinfo ENOTFOUND api.example.com",
      "Tool kiro_view_activity not found",
      "unknown tool: kiro_view_activity",
      "REST API error 404: not found",
      "REST API error 500: session not found: S1 in the logs",
      "not found",
      "",
    ]) {
      expect(isNotFound(text), text).toBe(false);
    }
  });
});

describe("decoding what the server sends", () => {
  const good = {
    session: { status: "running", deleting: false },
    rows: [
      {
        kind: "step",
        id: "a",
        turnId: "T1",
        title: "Run Command",
        status: "pending",
        command: "ls",
      },
      { kind: "said", turnId: null, text: "hi", cut: true },
      { kind: "other" },
      { kind: "step", turnId: "T1" },
      "junk",
    ],
    turns: [
      {
        id: "T1",
        status: "completed",
        startedBy: "github",
        asked: "x",
        reason: null,
        startedAt: null,
        endedAt: null,
      },
      { id: "T2", status: "weird" },
    ],
    queue: {
      items: [
        { turnId: "T3", status: "failed", asked: "y", reason: "r", queuedAt: "t" },
        { nope: 1 },
      ],
      omitted: 2,
    },
    nextCursor: 12,
    more: true,
    earlier: true,
  };

  it("keeps what fits and drops what does not", () => {
    const a = decodeActivity(good);
    expect(a.rows).toEqual([
      {
        kind: "step",
        id: "a",
        turnId: "T1",
        title: "Run Command",
        status: "pending",
        command: "ls",
      },
      { kind: "said", turnId: null, text: "hi", cut: true },
    ]);
    expect(a.turns).toHaveLength(1);
    expect(a.turns[0]).toMatchObject({ id: "T1", startedBy: "github" });
    expect(a.queue).toEqual({
      items: [{ turnId: "T3", status: "failed", asked: "y", reason: "r", queuedAt: "t" }],
      omitted: 2,
    });
    expect(a).toMatchObject({ nextCursor: 12, more: true, earlier: true });
  });

  it("an answer that is not an answer is an error", () => {
    for (const bad of [
      undefined,
      null,
      "x",
      {},
      { session: {} },
      { session: { status: "idle" } },
      { session: { status: "?" }, nextCursor: 1 },
    ]) {
      expect(() => decodeActivity(bad)).toThrow(ReadError);
    }
  });

  it("a record", () => {
    const rec = decodeSession({
      session: {
        id: "S1",
        title: "T",
        repos: ["a/b", 3],
        status: "idle",
        updatedAt: "t",
        links: [{ repo: "a/b", number: 1, prState: "open", pr: "a/b#1" }, { repo: "a/b" }],
        waits: [{ repo: "c/d", number: 2 }],
        closesOnMerge: true,
      },
    });
    expect(rec).toEqual({
      id: "S1",
      title: "T",
      repos: ["a/b"],
      status: "idle",
      updatedAt: "t",
      links: [{ pr: "a/b#1", repo: "a/b", number: 1, prState: "open" }],
      waits: [{ pr: "c/d#2", repo: "c/d", number: 2, prState: null }],
      closesOnMerge: true,
    });
    // A record that does not say is not one that closes on a merge.
    expect(decodeSession({ session: { id: "S1" } })?.closesOnMerge).toBe(false);
    expect(decodeSession({ session: { id: "S1", closesOnMerge: "yes" } })?.closesOnMerge).toBe(
      false,
    );
    expect(decodeSession({ session: { title: "x" } })).toBeUndefined();
    expect(decodeSession(null)).toBeUndefined();
  });
});

describe("decodeSessions: what kiro_list_sessions answered", () => {
  it("reads the sessions and the cursor, and keeps deleted ones for the list to drop", () => {
    const page = decodeSessions({
      sessions: [
        {
          id: "S1",
          title: "Fix",
          repos: ["me/tool", 7],
          status: "running",
          updatedAt: "2026-12-25T10:00:00Z",
          extra: 1,
        },
        { id: "S2", title: null, repos: "me/tool", status: "deleted" },
      ],
      cursor: "abc",
    });
    expect(page.cursor).toBe("abc");
    expect(page.sessions).toEqual([
      {
        id: "S1",
        title: "Fix",
        repos: ["me/tool"],
        status: "running",
        updatedAt: "2026-12-25T10:00:00Z",
      },
      { id: "S2", title: null, repos: [], status: "deleted", updatedAt: null },
    ]);
  });

  it("no cursor, or an empty one, is the end", () => {
    expect(decodeSessions({ sessions: [] }).cursor).toBeNull();
    expect(decodeSessions({ sessions: [], cursor: "" }).cursor).toBeNull();
    expect(decodeSessions({ sessions: [], cursor: 5 }).cursor).toBeNull();
  });

  it("leaves out a session that has no id the page could open", () => {
    const page = decodeSessions({
      sessions: [{ title: "No id" }, { id: "bad id!" }, { id: 4 }, null, "x", { id: "ok" }],
    });
    expect(page.sessions.map((s) => s.id)).toEqual(["ok"]);
  });

  it.each([undefined, null, "text", [], {}, { sessions: "x" }, { session: { id: "S1" } }])(
    "%j is not a list",
    (payload) => {
      expect(() => decodeSessions(payload)).toThrow("The answer is not a list of sessions");
    },
  );
});

describe("whether the activity says that a session is being deleted (SV-53)", () => {
  it("is so only for a `deleting` that is a boolean", () => {
    expect(hasDeleting({ session: { status: "idle", deleting: false } })).toBe(true);
    expect(hasDeleting({ session: { status: "idle", deleting: true } })).toBe(true);
    expect(hasDeleting({ session: { status: "idle" } })).toBe(false);
    expect(hasDeleting({ session: { status: "idle", deleting: "true" } })).toBe(false);
    expect(hasDeleting({ session: { status: "idle", deleting: null } })).toBe(false);
    expect(hasDeleting(null)).toBe(false);
    expect(hasDeleting({})).toBe(false);
  });
});
