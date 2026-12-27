/** Small builders of the page's data, for tests. */

import type {
  ListedSession,
  Queued,
  Said,
  SessionRecord,
  SessionsPage,
  Step,
  Turn,
  ViewActivity,
} from "./wire.ts";

export const activity = (over: Partial<ViewActivity> = {}): ViewActivity => ({
  session: { status: "idle", deleting: false },
  rows: [],
  turns: [],
  queue: { items: [], omitted: 0 },
  nextCursor: 0,
  more: false,
  earlier: false,
  ...over,
});

export const step = (id: string, over: Partial<Step> = {}): Step => ({
  kind: "step",
  id,
  turnId: "T1",
  title: "Run Command",
  status: "completed",
  ...over,
});

export const said = (text: string, over: Partial<Said> = {}): Said => ({
  kind: "said",
  turnId: "T1",
  text,
  ...over,
});

export const turn = (id: string, over: Partial<Turn> = {}): Turn => ({
  id,
  status: "completed",
  startedBy: "person",
  asked: "Fix the parser",
  reason: null,
  startedAt: "2026-12-25T10:00:00Z",
  endedAt: "2026-12-25T10:00:07Z",
  ...over,
});

export const queued = (turnId: string, over: Partial<Queued> = {}): Queued => ({
  turnId,
  status: "queued",
  asked: "Also update the changelog",
  reason: null,
  queuedAt: "2026-12-25T10:00:01Z",
  ...over,
});

export const record = (over: Partial<SessionRecord> = {}): SessionRecord => ({
  id: "S1",
  title: "Fix the parser",
  repos: ["me/tool"],
  status: "idle",
  updatedAt: "2026-12-25T10:00:00Z",
  links: [],
  waits: [],
  closesOnMerge: false,
  ...over,
});

/** A session of the list. Its time is a minute after the start of the world, minus its number, so a higher number is older. */
export const listed = (id: string, over: Partial<ListedSession> = {}): ListedSession => ({
  id,
  title: `Session ${id}`,
  repos: ["me/tool"],
  status: "idle",
  updatedAt: "2026-12-25T10:00:00.000Z",
  ...over,
});

/** `count` sessions, newest first, named `${prefix}1`, `${prefix}2`, ... */
export const sessionsAt = (
  prefix: string,
  count: number,
  over: (n: number) => Partial<ListedSession> = () => ({}),
  from = 0,
): ListedSession[] =>
  Array.from({ length: count }, (_, i) => {
    const n = from + i;
    return listed(`${prefix}${n + 1}`, {
      updatedAt: new Date(Date.parse("2026-12-25T10:00:00.000Z") - n * 60_000).toISOString(),
      ...over(n),
    });
  });

export const page = (sessions: ListedSession[], cursor: string | null = null): SessionsPage => ({
  sessions,
  cursor,
});
