/**
 * A delete that Kiro never confirmed (ADR 25z69sk5, design 5.5, 5.6 and 5.1, issues 4v8fxyc0 and
 * bjqrpym6): what its owner reads (`deletedReason: "unconfirmed"`, and a "not found" that says to look
 * in Kiro Web), that a retry of the delete with its key answers success for it and not for
 * `external`, and which marked sessions the reconcile's scan hands back.
 */

import { describe, expect, it } from "vitest";
import {
  DELETE_RESEND_AFTER_MS,
  deleteSession,
  getSession,
  getSessionState,
  listSessions,
  type Principal,
  RECONCILE_MAX_SESSIONS,
  type ServiceDeps,
  SessionNotFoundError,
  SessionSchema,
} from "../src/index.ts";
import { memoryRepository, sessionItem } from "../src/testing/memory-ddb.ts";

const NOW = Date.parse("2026-02-10T12:00:00.000Z");
const OWNER: Principal = {
  sub: "u1",
  clientId: "c",
  scopes: ["sessions:read", "sessions:write", "sessions:delete"],
};
const iso = (ms: number) => new Date(ms).toISOString();

async function setup() {
  const { repo, ddb } = await memoryRepository(() => NOW);
  const at = (id: string, over: Record<string, unknown>) =>
    ddb.put(sessionItem(id, { createdBy: "u1", GSI1PK: "USER#u1", ...over }));
  at("unconfirmed", { status: "deleted", kiroSessionId: "k-u", deletedReason: "unconfirmed" });
  at("external", { status: "deleted", kiroSessionId: "k-e", deletedReason: "external" });
  at("plain", { status: "deleted", kiroSessionId: "k-p" });
  const sent: unknown[] = [];
  const deps = {
    repo,
    queue: { enqueue: async (c: unknown) => void sent.push(c) },
    allowedRepos: ["*/*"],
  } as unknown as ServiceDeps;
  return { repo, ddb, deps, sent, at };
}

describe("a session whose delete Kiro never confirmed", () => {
  it("answers `not found` to its owner with the text that says to look in Kiro Web, and to nobody else", async () => {
    const { deps } = await setup();

    await expect(getSession(deps, OWNER, "unconfirmed")).rejects.toThrow(
      /^session not found: unconfirmed \(its delete was not confirmed by Kiro: look for the session in Kiro Web/,
    );
    await expect(getSession(deps, { ...OWNER, sub: "u2" }, "unconfirmed")).rejects.toThrow(
      /^session not found: unconfirmed$/,
    );
    // The other reasons keep their own words.
    await expect(getSession(deps, OWNER, "external")).rejects.toThrow(
      "session not found: external (deleted outside kiro-remote)",
    );
    await expect(getSession(deps, OWNER, "plain")).rejects.toThrow(/^session not found: plain$/);
  });

  it("is listed as deleted with `deletedReason: unconfirmed`, and the schema takes it", async () => {
    const { deps } = await setup();

    const { sessions } = await listSessions(deps, OWNER, { limit: 50, status: "deleted" });

    const reasons = Object.fromEntries(sessions.map((s) => [s.id, s.deletedReason]));
    expect(reasons).toMatchObject({ unconfirmed: "unconfirmed", external: "external" });
    expect(reasons.plain).toBeUndefined();
    for (const s of sessions) {
      expect(SessionSchema.safeParse(s).success).toBe(true);
    }
  });

  it("its state says so, for the delete task, and a plain delete says nothing", async () => {
    const { deps } = await setup();

    expect(await getSessionState(deps, OWNER, "unconfirmed")).toMatchObject({
      status: "deleted",
      deletedReason: "unconfirmed",
    });
    expect(await getSessionState(deps, OWNER, "plain")).not.toHaveProperty("deletedReason");
  });

  it("a retry of the delete with its key answers success: the delete was ours", async () => {
    const { deps, sent } = await setup();
    const run = { ids: ["cmd-1"], recovered: true };

    await expect(deleteSession(deps, OWNER, "unconfirmed", { run })).resolves.toBeUndefined();
    await expect(deleteSession(deps, OWNER, "plain", { run })).resolves.toBeUndefined();
    // Not for a session that Kiro's own deletion closed: that one was never ours.
    await expect(deleteSession(deps, OWNER, "external", { run })).rejects.toBeInstanceOf(
      SessionNotFoundError,
    );
    expect(sent).toEqual([]);
  });
});

describe("what the reconcile's scan hands back (DL-21)", () => {
  const BEFORE = iso(NOW - DELETE_RESEND_AFTER_MS);

  async function scan() {
    const { repo, at } = await setup();
    const marked = (id: string, ageMs: number, over: Record<string, unknown> = {}) =>
      at(id, { deleteRequestedAt: iso(NOW - ageMs), kiroSessionId: `k-${id}`, ...over });
    return { repo, at, marked };
  }
  const HOUR = 60 * 60 * 1000;

  it("a marked session of any status older than the cut-off, oldest first, and none that is younger or deleted", async () => {
    const { repo, marked } = await scan();
    marked("running-old", 26 * HOUR, { status: "running", activeTurnId: "T1" });
    marked("idle-old", 30 * HOUR, { status: "idle" });
    marked("failed-old", 26 * HOUR, { status: "failed" });
    marked("provisioning-old", 26 * HOUR, { status: "provisioning", kiroSessionId: null });
    marked("running-24h", 24 * HOUR, { status: "running", activeTurnId: "T2" });
    marked("exactly-25h", DELETE_RESEND_AFTER_MS, { status: "running", activeTurnId: "T3" });
    marked("just-over-25h", DELETE_RESEND_AFTER_MS + 1, { status: "running", activeTurnId: "T4" });
    marked("deleted-old", 40 * HOUR, { status: "deleted" });

    const { lostDeletes } = await repo.listSessionsToReconcile(RECONCILE_MAX_SESSIONS, BEFORE);

    expect(lostDeletes.map((s) => s.id)).toEqual([
      "idle-old",
      "failed-old",
      "provisioning-old",
      "running-old",
      "just-over-25h",
    ]);
    expect(lostDeletes[0]).toEqual({
      id: "idle-old",
      createdBy: "u1",
      deleteRequestedAt: iso(NOW - 30 * HOUR),
    });
  });

  it("is not limited like the idle list, and a marked idle session is only in the first", async () => {
    const { repo, at, marked } = await scan();
    for (let i = 0; i < 5; i++) {
      at(`idle-${i}`, {
        status: "idle",
        kiroSessionId: `k-${i}`,
        updatedAt: `2026-01-0${i + 1}T00:00:00.000Z`,
      });
    }
    marked("lost-1", 26 * HOUR, { status: "running", activeTurnId: "T1" });
    marked("lost-2", 27 * HOUR, { status: "idle" });
    marked("lost-3", 28 * HOUR, { status: "failed" });

    const { idle, lostDeletes } = await repo.listSessionsToReconcile(2, BEFORE);

    expect(idle.map((s) => s.id)).toEqual(["idle-0", "idle-1"]);
    expect(lostDeletes.map((s) => s.id).sort()).toEqual(["lost-1", "lost-2", "lost-3"]);
  });

  it("reads the table in one scan, as it did for the idle list alone", async () => {
    const { repo, ddb } = await memoryRepository(() => NOW);
    for (let i = 0; i < 3; i++) {
      ddb.put(sessionItem(`s${i}`, { createdBy: "u1", status: "idle", kiroSessionId: `k${i}` }));
    }
    const seen: string[] = [];
    const original = (repo as unknown as { ddb: { send: (c: unknown) => unknown } }).ddb.send.bind(
      (repo as unknown as { ddb: unknown }).ddb,
    );
    (repo as unknown as { ddb: { send: unknown } }).ddb.send = (c: {
      constructor: { name: string };
    }) => {
      seen.push(c.constructor.name);
      return original(c);
    };

    await repo.listSessionsToReconcile(RECONCILE_MAX_SESSIONS, BEFORE);

    expect(seen).toEqual(["ScanCommand"]);
  });
});
