/**
 * A session Kiro no longer has (deleted outside kiro-remote): what the reconcile lists, and what its
 * owner reads afterwards (getSession, listSessions).
 */

import { describe, expect, it } from "vitest";
import {
  ConcurrencyLimitError,
  getSession,
  launchSession,
  listSessions,
  MAX_CLOUD_SESSIONS,
  type Principal,
  RECONCILE_MAX_SESSIONS,
  type ServiceDeps,
  SessionNotFoundError,
} from "../src/index.ts";
import { memoryRepository, sessionItem } from "../src/testing/memory-ddb.ts";

/** The cut-off for the marks the reconcile sends again: no session here is marked. */
const BEFORE = "2026-01-31T10:00:00.000Z";
const OWNER: Principal = { sub: "u1", clientId: "c", scopes: ["sessions:read"] };

async function setup() {
  const { repo, ddb } = await memoryRepository(() => Date.parse("2026-02-01T11:00:00.000Z"));
  const at = (id: string, over: Record<string, unknown>) =>
    ddb.put(sessionItem(id, { createdBy: "u1", GSI1PK: "USER#u1", ...over }));
  at("old", { status: "idle", updatedAt: "2026-01-01T00:00:00.000Z", kiroSessionId: "k-old" });
  at("new", { status: "idle", updatedAt: "2026-01-20T00:00:00.000Z", kiroSessionId: "k-new" });
  at("busy", { status: "running", kiroSessionId: "k-busy" });
  at("fresh", { status: "provisioning", kiroSessionId: null });
  at("noid", { status: "idle", kiroSessionId: null });
  at("gone", { status: "deleted", kiroSessionId: "k-gone", deletedReason: "external" });
  at("mine", { status: "deleted", kiroSessionId: "k-mine" });
  ddb.put(
    sessionItem("theirs", {
      createdBy: "u2",
      status: "idle",
      kiroSessionId: "k-theirs",
      updatedAt: "2026-01-25T00:00:00.000Z",
    }),
  );
  return { repo, deps: { repo } as unknown as ServiceDeps };
}

describe("the sessions a reconcile asks Kiro about", () => {
  it("are the idle ones that have a Kiro session, across accounts, least recently updated first", async () => {
    const { repo } = await setup();
    expect(
      (await repo.listSessionsToReconcile(RECONCILE_MAX_SESSIONS, BEFORE)).idle.map((s) => s.id),
    ).toEqual(["old", "new", "theirs"]);
  });

  it("are capped, the least recently updated kept", async () => {
    const { repo } = await setup();
    const two = (await repo.listSessionsToReconcile(2, BEFORE)).idle;
    expect(two.map((s) => s.id)).toEqual(["old", "new"]);
    expect(two[0]).toEqual({
      id: "old",
      createdBy: "u1",
      kiroSessionId: "k-old",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
  });
});

describe("what the owner reads after kiro-remote closed the record", () => {
  it("getSession answers not found and says why, to the owner only", async () => {
    const { deps } = await setup();
    await expect(getSession(deps, OWNER, "gone")).rejects.toThrow(
      "session not found: gone (deleted outside kiro-remote)",
    );
    // A session its owner deleted gives no reason, and nobody else learns anything.
    await expect(getSession(deps, OWNER, "mine")).rejects.toThrow(/^session not found: mine$/);
    await expect(getSession(deps, { ...OWNER, sub: "u2" }, "gone")).rejects.toThrow(
      /^session not found: gone$/,
    );
    await expect(getSession(deps, OWNER, "gone")).rejects.toBeInstanceOf(SessionNotFoundError);
  });

  it("listSessions shows it as deleted, with deletedReason", async () => {
    const { deps } = await setup();
    const { sessions } = await listSessions(deps, OWNER, { limit: 50, status: "deleted" });
    expect(sessions.map((s) => [s.id, s.status, s.deletedReason])).toEqual(
      expect.arrayContaining([
        ["gone", "deleted", "external"],
        ["mine", "deleted", undefined],
      ]),
    );
  });
});

describe("the 10-session cap", () => {
  it("does not count a session Kiro no longer has", async () => {
    const { repo, ddb } = await memoryRepository(() => Date.parse("2026-02-01T11:00:00.000Z"));
    for (let i = 0; i < MAX_CLOUD_SESSIONS; i++) {
      ddb.put(
        sessionItem(`S${i}`, {
          status: "idle",
          createdBy: "u1",
          GSI1PK: "USER#u1",
          GSI1SK: `2026-01-${String(i + 1).padStart(2, "0")}`,
        }),
      );
    }
    const sent: unknown[] = [];
    const deps = {
      repo,
      queue: { enqueue: async (c: unknown) => void sent.push(c) },
      allowedRepos: ["*/*"],
    } as unknown as ServiceDeps;
    const args = { prompt: "go", repos: ["octo/repo"] };
    const launcher: Principal = { ...OWNER, scopes: ["sessions:write"] };

    await expect(launchSession(deps, launcher, args)).rejects.toBeInstanceOf(ConcurrencyLimitError);

    // The bridge closes one of them because Kiro says it is gone: the launch now fits.
    await repo.patchSession("S3", { status: "deleted", deletedReason: "external" });
    await expect(launchSession(deps, launcher, args)).resolves.toMatchObject({
      status: "provisioning",
    });
    expect(sent).toHaveLength(1);
  });
});
