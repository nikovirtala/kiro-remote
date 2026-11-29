/**
 * getWaitState: where a session's wait for a pull request stands, as its owner sees it, from the
 * wait row to the wake it fired and the wake's turn. On the real Repository over the in-memory
 * DynamoDB, through the repository writes the GitHub consumer and the drain use.
 */

import { describe, expect, it } from "vitest";
import {
  ForbiddenError,
  getWaitState,
  type InboxItem,
  InvalidStateError,
  type Principal,
  type ServiceDeps,
  WAIT_WAKE_OUTCOMES,
} from "../src/index.ts";
import { memoryRepository, sessionItem } from "../src/testing/memory-ddb.ts";

const P: Principal = { sub: "user-sub-1", clientId: "c", scopes: ["sessions:read"] };
const PR = "octo/repo#7";
const T0 = Date.parse("2026-11-29T20:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

const wake = (id: string, createdAtMs: number, over: Partial<InboxItem> = {}): InboxItem => ({
  PK: "SESSION#S1",
  SK: `INBOX#${id}`,
  id,
  sessionId: "S1",
  source: "github",
  deliveryId: "",
  deliveryIds: [],
  kind: "pr_wait_merged",
  key: PR,
  prompt: "[GitHub webhook] the PR merged",
  data: null,
  createdAt: iso(createdAtMs),
  notBefore: iso(createdAtMs),
  status: "pending",
  dropReason: null,
  deliveredTurnId: null,
  autoClose: false,
  ttl: 9_999_999_999,
  ...over,
});

async function setup() {
  let now = T0;
  const { repo, ddb } = await memoryRepository(() => now);
  ddb.put(sessionItem("S1"));
  const deps = { repo } as unknown as ServiceDeps;
  const read = (since = iso(T0), who = P, input = PR) =>
    getWaitState(deps, who, "S1", input, since);
  return {
    repo,
    ddb,
    read,
    tick: (ms: number) => {
      now += ms;
    },
  };
}

describe("getWaitState", () => {
  it("follows a wait from registered, to fired with its wake pending, to the wake's turn", async () => {
    const w = await setup();
    const { wait } = await w.repo.createWait({ sessionId: "S1", pr: PR, source: "mcp" });
    expect(await w.read(wait.createdAt)).toEqual({
      sessionId: "S1",
      pr: PR,
      sessionStatus: "idle",
      waiting: true,
      wake: null,
    });

    w.tick(1000);
    expect(
      await w.repo.fireWait({
        sessionId: "S1",
        pr: PR,
        reason: "merged",
        item: wake("i1", T0 + 1000),
        source: "webhook",
      }),
    ).toBe(true);
    expect(await w.read(wait.createdAt)).toMatchObject({
      waiting: false,
      wake: { id: "i1", outcome: "merged", status: "pending", turnId: null },
    });

    expect(await w.repo.claimInbox("S1", ["i1"], "turn-1")).toEqual(["i1"]);
    expect(await w.read(wait.createdAt)).toMatchObject({
      wake: { status: "delivered", turnId: "turn-1" },
    });
  });

  it("a released wake reads pending again, and a dropped one carries its reason", async () => {
    const w = await setup();
    await w.repo.createWait({ sessionId: "S1", pr: PR, source: "mcp" });
    await w.repo.fireWait({
      sessionId: "S1",
      pr: PR,
      reason: "closed",
      item: wake("i1", T0, { kind: "pr_wait_closed" }),
      source: "webhook",
    });
    await w.repo.claimInbox("S1", ["i1"], "turn-1");
    await w.repo.releaseInbox("S1", ["i1"], "turn-1");
    expect(await w.read()).toMatchObject({ wake: { outcome: "closed", status: "pending" } });
    await w.repo.dropInbox("S1", ["i1"], "session_deleted");
    expect(await w.read()).toMatchObject({
      wake: { status: "dropped", dropReason: "session_deleted" },
    });
  });

  it("reads each outcome the wait wakes say", async () => {
    expect(WAIT_WAKE_OUTCOMES).toEqual({
      pr_wait_merged: "merged",
      pr_wait_closed: "closed",
      pr_wait_gone: "gone",
    });
    const w = await setup();
    await w.repo.putInboxItem(wake("g1", T0, { kind: "pr_wait_gone" }));
    expect(await w.read()).toMatchObject({ wake: { outcome: "gone" } });
  });

  it("ignores a wake from before `since`: it belongs to an earlier wait for the same PR", async () => {
    const w = await setup();
    await w.repo.putInboxItem(
      wake("old", T0 - 60_000, { status: "delivered", deliveredTurnId: "t0" }),
    );
    expect(await w.read(iso(T0))).toMatchObject({ waiting: false, wake: null });
    await w.repo.putInboxItem(wake("new", T0 + 5));
    expect(await w.read(iso(T0))).toMatchObject({ wake: { id: "new" } });
  });

  it("ignores other wakes of the session, for another PR or of another kind", async () => {
    const w = await setup();
    await w.repo.putInboxItem(wake("a", T0, { key: "octo/repo#8" }));
    await w.repo.putInboxItem(wake("b", T0, { kind: "pr_merged" }));
    expect(await w.read()).toMatchObject({ wake: null });
  });

  it("reads the PR as given, a URL or a key in any case", async () => {
    const w = await setup();
    await w.repo.createWait({ sessionId: "S1", pr: PR, source: "mcp" });
    expect(await w.read(iso(T0), P, "https://github.com/Octo/Repo/pull/7")).toMatchObject({
      pr: PR,
      waiting: true,
    });
    await expect(w.read(iso(T0), P, "not a pr")).rejects.toBeInstanceOf(InvalidStateError);
  });

  it("answers a deleted session, with its status", async () => {
    const w = await setup();
    w.ddb.put(sessionItem("S1", { status: "deleted" }));
    expect(await w.read()).toMatchObject({ sessionStatus: "deleted", waiting: false, wake: null });
  });

  it("is null for a missing session and another user's alike, and needs sessions:read", async () => {
    const w = await setup();
    expect(
      await getWaitState({ repo: w.repo } as unknown as ServiceDeps, P, "nope", PR, iso(T0)),
    ).toBeNull();
    expect(await w.read(iso(T0), { ...P, sub: "someone-else" })).toBeNull();
    await expect(w.read(iso(T0), { ...P, scopes: ["sessions:write"] })).rejects.toBeInstanceOf(
      ForbiddenError,
    );
  });
});
