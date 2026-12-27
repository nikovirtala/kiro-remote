/**
 * An accepted delete (task 1.4, issue 9gb0zaa7, ADR tdqj4fjt and 25z69sk5, design sections 5.1, 5.3
 * and 5.6): the order of the three steps and what each answer of the mark does to the call, the
 * refusal of every other call that changes the session, the table that says which are refused and
 * which are not, the limit, and what readers say. Each case runs twice, on the in-memory fake and
 * on the AWS Emulator's DynamoDB (skipped unless KIRO_REMOTE_EMULATOR_TEST=1; see docs/testing.md).
 */

import { readdirSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import {
  ACCEPTED_WHEN_DELETING,
  adoptSession,
  answerPermission,
  ConcurrencyLimitError,
  cancelTurn,
  deleteSession,
  getSession,
  InvalidStateError,
  isDeleting,
  launchSession,
  linkPullRequest,
  listSessions,
  MAX_CLOUD_SESSIONS,
  REFUSED_WHEN_DELETING,
  readActivity,
  readEvents,
  SESSION_DELETING_REASON,
  type ServiceDeps,
  SessionDeletingError,
  SessionNotFoundError,
  sendPrompt,
  setConfig,
  steer,
  stopWaitingForPullRequest,
  unlinkPullRequest,
  waitForPullRequest,
} from "../src/index.ts";
import { type DeleteBackend, deleteBackends, OWNER, principal, T0 } from "./delete-world.ts";

const MARK = "2026-12-26T09:00:00.000Z";

/** A pull request number of its own for each use: a PR links to one session, and a table is shared by the cases of a backend. */
let prNumber = 100;
const nextPr = () => `octo/repo#${++prNumber}`;

/** The statements of the table: every exported call of the service layer that changes nothing. */
const CHANGES_NOTHING: Record<string, string> = {
  activityWireSize: "measures an answer",
  readActivity: "a read",
  matchesAllowList: "a pure check",
  untilGap: "a pure rule for the event log's numbers",
  listFeedEvents: "a read",
  foldPrompts: "a pure text function",
  getServerInfo: "a read of the deployment's settings",
  effectMark: "builds a record for a write that another call makes",
  mintCallIds: "makes ids",
  toQueuedPromptView: "a view",
  toWaitView: "a view",
  loadOwned: "a read",
  loadOwnedForChange: "the one load that refuses a session that is being deleted",
  getSession: "a read",
  queuedPromptTurnStatus: "a view",
  turnOfDeletedSession: "a view",
  getTurnState: "a read",
  getSessionState: "a read",
  listSessions: "a read",
  deriveTurnStatus: "a view",
  readEvents: "a read",
  sessionHasRepo: "a pure check",
  listUnmatchedDeliveries: "a read",
  getWaitState: "a read",
  isOpenQueuedPrompt: "a pure check",
  openQueuedPrompts: "a read",
  isDeleting: "what a reader says of the mark",
  deletingField: "what a reader says of the mark",
  isSessionDeletingRefusal: "tells the refusal from another error",
  refuseWhenDeleting: "the one check",
};

const isClass = (v: unknown): boolean =>
  typeof v === "function" && /^class[\s{]/.test(Function.prototype.toString.call(v));

/** Every exported function (not class) of every module in `packages/core/src/service/`. */
async function serviceCalls(): Promise<string[]> {
  const dir = new URL("../src/service/", import.meta.url);
  const names: string[] = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
    const mod = (await import(new URL(file, dir).href)) as Record<string, unknown>;
    for (const [name, value] of Object.entries(mod)) {
      if (typeof value === "function" && !isClass(value)) {
        names.push(name);
      }
    }
  }
  return [...new Set(names)].sort();
}

describe("every call of the service layer is in one list of the table", () => {
  test("a call in none of them fails this test, and so does a name that no longer exists", async () => {
    const lists = {
      refused: Object.keys(REFUSED_WHEN_DELETING),
      accepted: Object.keys(ACCEPTED_WHEN_DELETING),
      changesNothing: Object.keys(CHANGES_NOTHING),
    };
    const all = [...lists.refused, ...lists.accepted, ...lists.changesNothing];
    expect(new Set(all).size, "a call is in two lists").toBe(all.length);
    const found = await serviceCalls();
    expect(
      found.filter((c) => !all.includes(c)),
      "an exported call of packages/core/src/service/ that no list names: refuse it with session_deleting (loadOwnedForChange) or name why it is not refused, in deleting.ts",
    ).toEqual([]);
    expect(
      all.filter((c) => !found.includes(c)),
      "a name in a list that is no longer exported",
    ).toEqual([]);
  });

  test("the exceptions are the three of design section 5.3, and a worker's calls and the two that make a session", () => {
    expect(
      Object.entries(ACCEPTED_WHEN_DELETING)
        .filter(([, why]) => why.startsWith("Exception"))
        .map(([name]) => name),
    ).toEqual(["deleteSession", "unlinkPullRequest", "stopWaitingForPullRequest"]);
  });

  test("each refused call says what catches it when it read the session just before the mark", () => {
    for (const [name, why] of Object.entries(REFUSED_WHEN_DELETING)) {
      expect(why.length, name).toBeGreaterThan(40);
    }
  });
});

for (const [name, make, enabled] of deleteBackends) {
  describe.skipIf(!enabled)(`an accepted delete, on the ${name}`, () => {
    const b: DeleteBackend = make();

    beforeAll(async () => {
      await b.setup?.();
    });
    afterAll(async () => {
      await b.teardown?.();
    });

    const prompt = (sessionId: string, id: string, claimed = false) =>
      b.repo.putQueuedPrompt({ sessionId, id, prompt: `p-${id}`, sentAs: "queue", claimed });
    const statusOf = async (sessionId: string, id: string) =>
      (await b.repo.getQueuedPrompt(sessionId, id))?.status;

    /* ------------------------------ DL-1, DL-2, DL-4 ------------------------------ */

    describe("the delete (DL-1, DL-2, DL-4)", () => {
      test("sends the command, then writes the mark, then fails the queued prompts, in this order", async () => {
        const id = await b.seed({ status: "running", activeTurnId: "t1" });
        await prompt(id, "p1");
        await prompt(id, "p2", true);
        b.queue.order.length = 0;

        await deleteSession(b.deps, principal, id, { source: "rest" });

        expect(b.queue.order).toEqual(["command:delete", "mark", "fail:p1", "fail:p2"]);
        const session = await b.repo.getSession(id);
        expect(session?.deleteRequestedAt).toBeDefined();
        // The status goes on telling what the session does, and no turn was touched.
        expect(session).toMatchObject({ status: "running", activeTurnId: "t1" });
        expect(await b.repo.getQueuedPrompt(id, "p1")).toMatchObject({
          status: "failed",
          failReason: "session_deleted",
        });
        expect(await b.repo.getQueuedPrompt(id, "p2")).toMatchObject({
          status: "failed",
          failReason: "session_deleted",
        });
        expect(b.queue.commands.at(-1)).toMatchObject({
          kind: "delete",
          sessionId: id,
          sub: OWNER,
          source: "rest",
        });
      });

      test("answers `deleting` to its reader at once, with the status that it had", async () => {
        const id = await b.seed({ status: "idle" });
        expect((await getSession(b.deps, principal, id)).deleting).toBeUndefined();

        await deleteSession(b.deps, principal, id);

        expect(await getSession(b.deps, principal, id)).toMatchObject({
          id,
          status: "idle",
          deleting: true,
        });
      });

      test("a failure to send the command is the caller's error and changes nothing", async () => {
        const id = await b.seed({ status: "idle" });
        await prompt(id, "p1");
        b.queue.failWith = new Error("queue down");

        await expect(deleteSession(b.deps, principal, id)).rejects.toThrow("queue down");
        b.queue.failWith = null;

        expect((await b.repo.getSession(id))?.deleteRequestedAt).toBeUndefined();
        expect(await statusOf(id, "p1")).toBe("queued");
      });

      test("markDeleteRequested `written`: the delete goes on and answers", async () => {
        const id = await b.seed({ status: "idle" });
        const spy = vi.spyOn(b.repo, "markDeleteRequested");

        await expect(deleteSession(b.deps, principal, id)).resolves.toBeUndefined();

        expect((await spy.mock.results[0]?.value)?.result).toBe("written");
        spy.mockRestore();
      });

      test("a second delete is accepted, answers the same, sends its command and leaves the first time (`already`, DL-4)", async () => {
        const id = await b.seed({ status: "idle" });
        await deleteSession(b.deps, principal, id);
        const first = (await b.repo.getSession(id))?.deleteRequestedAt;
        await prompt(id, "late");
        b.queue.commands.length = 0;
        const spy = vi.spyOn(b.repo, "markDeleteRequested");

        await expect(deleteSession(b.deps, principal, id)).resolves.toBeUndefined();

        expect((await spy.mock.results[0]?.value)?.result).toBe("already");
        spy.mockRestore();
        expect((await b.repo.getSession(id))?.deleteRequestedAt).toBe(first);
        expect(b.queue.commands.map((c) => c.kind)).toEqual(["delete"]);
        // A prompt that slipped in between is failed by the second delete.
        expect(await statusOf(id, "late")).toBe("failed");
      });

      test("the command ran before the mark (`deleted`): the delete is accepted, nothing is marked, the call answers", async () => {
        const id = await b.seed({ status: "idle" });
        await prompt(id, "p1");
        // The bridge carries the delete out between the call's two steps.
        b.client.interleave(
          (n, input) =>
            n === "UpdateCommand" &&
            JSON.stringify(input.ExpressionAttributeNames ?? {}).includes("deleteRequestedAt"),
          async () => {
            await b.put({
              ...(await b.repo.getSession(id)),
              status: "deleted",
              activeTurnId: null,
            } as never);
          },
        );
        const spy = vi.spyOn(b.repo, "markDeleteRequested");

        await expect(deleteSession(b.deps, principal, id)).resolves.toBeUndefined();

        expect((await spy.mock.results[0]?.value)?.result).toBe("deleted");
        spy.mockRestore();
        const row = await b.repo.getSession(id);
        expect(row?.status).toBe("deleted");
        expect(row?.deleteRequestedAt).toBeUndefined();
        expect(await statusOf(id, "p1")).toBe("failed");
      });

      test("the row is gone before the mark (`missing`): the call answers, and the mark creates no row", async () => {
        const id = await b.seed({ status: "idle" });
        // The row goes between the call's read and its write of the mark.
        b.client.interleave(
          (n, input) =>
            n === "UpdateCommand" &&
            JSON.stringify(input.ExpressionAttributeNames ?? {}).includes("deleteRequestedAt"),
          async () => {
            await b.remove(`SESSION#${id}`, "META");
          },
        );
        const spy = vi.spyOn(b.repo, "markDeleteRequested");

        await expect(deleteSession(b.deps, principal, id)).resolves.toBeUndefined();

        expect((await spy.mock.results[0]?.value)?.result).toBe("missing");
        spy.mockRestore();
        expect(await b.repo.getSession(id)).toBeNull();
        expect(b.queue.commands.at(-1)?.kind).toBe("delete");
      });

      test("an error from the mark is thrown: the command is sent, the delete will happen, and the caller is told to try again", async () => {
        const id = await b.seed({ status: "running", activeTurnId: "t1" });
        await prompt(id, "p1");
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const mark = vi
          .spyOn(b.repo, "markDeleteRequested")
          .mockRejectedValueOnce(new Error("throttled"));

        await expect(deleteSession(b.deps, principal, id)).rejects.toThrow("throttled");

        expect(b.queue.commands.at(-1)?.kind).toBe("delete");
        expect((await b.repo.getSession(id))?.deleteRequestedAt).toBeUndefined();
        // Nothing is failed: the session is not marked, so a prompt still waits for the command.
        expect(await statusOf(id, "p1")).toBe("queued");
        expect(warn.mock.calls.some((c) => String(c[0]).includes("delete_mark_not_written"))).toBe(
          true,
        );
        mark.mockRestore();
        warn.mockRestore();

        // The retry sends it again and writes the mark.
        await deleteSession(b.deps, principal, id);
        expect((await b.repo.getSession(id))?.deleteRequestedAt).toBeDefined();
        expect(await statusOf(id, "p1")).toBe("failed");
      });

      test("an error while the prompts are failed is logged, not thrown: the delete is accepted and visible", async () => {
        const id = await b.seed({ status: "idle" });
        await prompt(id, "p1");
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const fail = vi
          .spyOn(b.repo, "failQueuedPrompt")
          .mockRejectedValueOnce(new Error("throttled"));

        await expect(deleteSession(b.deps, principal, id)).resolves.toBeUndefined();

        fail.mockRestore();
        expect(
          warn.mock.calls.some((c) => String(c[0]).includes("delete_prompts_not_failed")),
        ).toBe(true);
        warn.mockRestore();
        expect((await getSession(b.deps, principal, id)).deleting).toBe(true);
        // The bridge fails what is still open when it carries the command out.
        expect(await statusOf(id, "p1")).toBe("queued");
      });

      test("a delete of a session that is deleted already is `not found`, as before", async () => {
        const id = await b.seed({ status: "deleted" });

        await expect(deleteSession(b.deps, principal, id)).rejects.toBeInstanceOf(
          SessionNotFoundError,
        );
        expect(b.queue.commands.filter((c) => c.sessionId === id)).toEqual([]);
      });

      test("another user's session is `not found`, and nothing is marked", async () => {
        const id = await b.seed({ status: "idle", createdBy: "someone-else" });

        await expect(deleteSession(b.deps, principal, id)).rejects.toBeInstanceOf(
          SessionNotFoundError,
        );
        expect((await b.repo.getSession(id))?.deleteRequestedAt).toBeUndefined();
      });

      test("a retry whose first run died after the command, and then the delete was carried out, is done", async () => {
        const id = await b.seed({ status: "deleted" });

        await expect(
          deleteSession(b.deps, principal, id, { run: { ids: ["cmd-1"], recovered: true } }),
        ).resolves.toBeUndefined();
      });

      test("a retry whose first run died after the command (no mark) finishes it with the same command id", async () => {
        const id = await b.seed({ status: "running", activeTurnId: "t1" });
        await prompt(id, "p1");
        // The first run: the command, and then it died.
        await b.queue.enqueue({
          kind: "delete",
          sub: OWNER,
          sessionId: id,
          commandId: "cmd-1",
          source: "rest",
        });

        await deleteSession(b.deps, principal, id, {
          source: "rest",
          run: { ids: ["cmd-1"], recovered: true },
        });

        expect(
          b.queue.commands
            .filter((c) => c.kind === "delete" && c.sessionId === id)
            .map((c) => c.commandId),
        ).toEqual(["cmd-1", "cmd-1"]);
        expect((await b.repo.getSession(id))?.deleteRequestedAt).toBeDefined();
        expect(await statusOf(id, "p1")).toBe("failed");
      });

      test("a retry whose first run died after the mark (no prompt failed) fails the prompts and leaves the mark's time", async () => {
        const id = await b.seed({ status: "idle" });
        await prompt(id, "p1");
        await b.queue.enqueue({
          kind: "delete",
          sub: OWNER,
          sessionId: id,
          commandId: "cmd-1",
        });
        await b.repo.markDeleteRequested(id);
        const first = (await b.repo.getSession(id))?.deleteRequestedAt;

        await deleteSession(b.deps, principal, id, { run: { ids: ["cmd-1"], recovered: true } });

        expect((await b.repo.getSession(id))?.deleteRequestedAt).toBe(first);
        expect(await statusOf(id, "p1")).toBe("failed");
      });
    });

    /* ------------------------------ DL-12 ------------------------------ */

    describe("nothing else changes a marked session (DL-12)", () => {
      /** One call of each refused kind, as a caller makes it. The keys are the table's: a call added to it needs a line here. */
      const CALLS: Record<
        keyof typeof REFUSED_WHEN_DELETING,
        (deps: ServiceDeps, id: string) => Promise<unknown>
      > = {
        sendPrompt: (d, id) => sendPrompt(d, principal, id, { prompt: "go", whenBusy: "queue" }),
        steer: (d, id) => steer(d, principal, id, "more"),
        cancelTurn: (d, id) => cancelTurn(d, principal, id),
        answerPermission: (d, id) =>
          answerPermission(d, principal, id, "r1", { optionId: "allow" }),
        setConfig: (d, id) => setConfig(d, principal, id, { model: "m1" }),
        linkPullRequest: (d, id) => linkPullRequest(d, principal, id, nextPr()),
        waitForPullRequest: (d, id) => waitForPullRequest(d, principal, id, nextPr(), "rest"),
      };
      const withGithub = (): ServiceDeps => ({ ...b.deps, githubQueue: { send: async () => {} } });

      test.each(Object.keys(CALLS) as Array<keyof typeof CALLS>)(
        "%s is refused with 409 and the reason session_deleting, and writes and sends nothing",
        async (call) => {
          const id = await b.seed({ status: "idle", deleteRequestedAt: MARK });
          const before = b.queue.commands.length;

          const err = await CALLS[call](withGithub(), id).catch((e: unknown) => e);

          expect(err).toBeInstanceOf(SessionDeletingError);
          expect(err).toBeInstanceOf(InvalidStateError);
          expect((err as SessionDeletingError).status).toBe(409);
          expect((err as SessionDeletingError).reason).toBe(SESSION_DELETING_REASON);
          expect(b.queue.commands.length).toBe(before);
          expect(await b.repo.listQueuedPrompts(id)).toEqual([]);
          expect(await b.repo.queryLinks(id)).toEqual([]);
          expect(await b.repo.queryWaits(id)).toEqual([]);
          expect((await b.repo.getSession(id))?.version).toBe(0);
        },
      );

      test.each(Object.keys(CALLS) as Array<keyof typeof CALLS>)(
        "%s still works for the same session without the mark",
        async (call) => {
          const id = await b.seed({
            status: "awaiting_permission",
            repos: ["octo/repo"],
          });
          await b.put({
            PK: `SESSION#${id}`,
            SK: "PERM#r1",
            requestId: "r1",
            toolCallId: "tc1",
            toolCall: {},
            options: [{ optionId: "allow" }],
            consent: null,
            status: "pending",
            answer: null,
            ttl: 9_999_999_999,
          });
          // Not busy for a prompt: an idle session takes one.
          if (call === "sendPrompt") {
            await b.put({ ...(await b.repo.getSession(id)), status: "idle" } as never);
          }

          await expect(CALLS[call](withGithub(), id)).resolves.not.toThrow();
        },
      );

      test("a delete, an unlink and the end of a wait are accepted for a marked session (the three exceptions)", async () => {
        const id = await b.seed({ status: "idle", repos: ["octo/repo"] });
        const link = nextPr();
        const wait = nextPr();
        await linkPullRequest(b.deps, principal, id, link);
        await waitForPullRequest(withGithub(), principal, id, wait, "rest");
        await b.repo.markDeleteRequested(id);

        await expect(unlinkPullRequest(b.deps, principal, id, link)).resolves.toBeUndefined();
        await expect(
          stopWaitingForPullRequest(b.deps, principal, id, wait),
        ).resolves.toBeUndefined();
        await expect(deleteSession(b.deps, principal, id)).resolves.toBeUndefined();
        expect(await b.repo.queryLinks(id)).toEqual([]);
        expect(await b.repo.queryWaits(id)).toEqual([]);
      });

      test("a link that slipped in before the mark can be removed after the session is deleted: the pull request is never held for ever", async () => {
        const id = await b.seed({ status: "idle", repos: ["octo/repo"] });
        const link = nextPr();
        await linkPullRequest(b.deps, principal, id, link);
        await deleteSession(b.deps, principal, id);
        await b.put({ ...(await b.repo.getSession(id)), status: "deleted" } as never);

        await expect(unlinkPullRequest(b.deps, principal, id, link)).resolves.toBeUndefined();

        expect(await b.repo.getPrLink(link)).toBeNull();
      });

      test("a prompt that this key stored before the mark is failed with session_deleted and answered, not refused", async () => {
        const id = await b.seed({ status: "idle" });
        // The first run of the call stored its prompt under its turn id and sent the command...
        await b.repo.putQueuedPrompt({
          sessionId: id,
          id: "turn-own",
          prompt: "mine",
          sentAs: "queue",
          claimed: false,
        });
        // ... and then the session was marked.
        await b.repo.markDeleteRequested(id);

        const view = await sendPrompt(
          b.deps,
          principal,
          id,
          { prompt: "mine", whenBusy: "queue" },
          { run: { ids: ["turn-own", "cmd-9"], recovered: true } },
        );

        expect(view).toMatchObject({
          id: "turn-own",
          status: "failed",
          stopReason: "session_deleted",
        });
        expect(await statusOf(id, "turn-own")).toBe("failed");
      });
    });

    describe("a prompt that this key stored is failed with the caller's own source on the change feed", () => {
      test.each([
        ["mcp", "marked"],
        ["rest", "marked"],
        ["mcp", "deleted"],
        ["rest", "deleted"],
      ] as const)("source %s, a session that is %s", async (source, state) => {
        const id = await b.seed({ status: "idle" });
        const turnId = `turn-own-${source}-${state}`;
        await b.repo.putQueuedPrompt({
          sessionId: id,
          id: turnId,
          prompt: "mine",
          sentAs: "queue",
          claimed: false,
        });
        await b.repo.markDeleteRequested(id);
        if (state === "deleted") {
          await b.put({ ...(await b.repo.getSession(id)), status: "deleted" } as never);
        }

        const view = await sendPrompt(
          b.deps,
          principal,
          id,
          { prompt: "mine", whenBusy: "queue" },
          { source, run: { ids: [turnId, "cmd-9"], recovered: true } },
        );

        expect(view).toMatchObject({ id: turnId, status: "failed", stopReason: "session_deleted" });
        const feed = (await b.repo.readFeed(OWNER, 0, 500)).events.filter(
          (e) => e.type === "prompt.failed" && e.sessionId === id,
        );
        expect(feed.map((e) => [e.source, (e.payload as { turnId?: string }).turnId])).toEqual([
          [source, turnId],
        ]);
      });
    });

    /* ------------------------------ DL-13 ------------------------------ */

    describe("a marked session counts toward the limit until it is deleted (DL-13)", () => {
      const fill = async (marked: boolean) => {
        const sub = `limit-${Math.random().toString(36).slice(2, 8)}`;
        const ids: string[] = [];
        for (let i = 0; i < MAX_CLOUD_SESSIONS; i++) {
          ids.push(
            await b.seed({
              status: i % 2 === 0 ? "running" : "idle",
              createdBy: sub,
              GSI1PK: `USER#${sub}`,
              GSI1SK: new Date(T0 + i * 1000).toISOString(),
              ...(marked && i === 0 ? { deleteRequestedAt: MARK } : {}),
            }),
          );
        }
        return { me: { ...principal, sub }, ids };
      };

      test("a launch at the cap is refused whether one of the sessions is marked or not, with the same message", async () => {
        const plain = await fill(false);
        const marked = await fill(true);

        const a = await launchSession(b.deps, plain.me, {
          prompt: "x",
          repos: ["octo/repo"],
        }).catch((e: unknown) => e);
        const m = await launchSession(b.deps, marked.me, {
          prompt: "x",
          repos: ["octo/repo"],
        }).catch((e: unknown) => e);

        expect(a).toBeInstanceOf(ConcurrencyLimitError);
        expect(m).toBeInstanceOf(ConcurrencyLimitError);
        expect((m as ConcurrencyLimitError).message).toBe((a as ConcurrencyLimitError).message);
        expect((m as ConcurrencyLimitError).message).toBe(
          `cloud session limit reached (${MAX_CLOUD_SESSIONS}/${MAX_CLOUD_SESSIONS})`,
        );
        expect((m as ConcurrencyLimitError).current).toBe(MAX_CLOUD_SESSIONS);
      });

      test("an adopt at the cap is refused too, and the slot is free once the marked session is deleted", async () => {
        const { me, ids } = await fill(true);

        await expect(adoptSession(b.deps, me, { kiroSessionId: "k1" })).rejects.toBeInstanceOf(
          ConcurrencyLimitError,
        );

        await b.put({ ...(await b.repo.getSession(ids[0] as string)), status: "deleted" } as never);
        await expect(
          launchSession(b.deps, me, { prompt: "x", repos: ["octo/repo"] }),
        ).resolves.toMatchObject({ status: "provisioning" });
      });
    });

    /* ------------------------------ DL-23, DL-24 ------------------------------ */

    describe("what readers say (DL-23)", () => {
      test("`deleting: true` in the session, in the list and in the activity, only while it is being deleted; left out otherwise", async () => {
        const sub = `read-${Math.random().toString(36).slice(2, 8)}`;
        const me = { ...principal, sub };
        const over = (i: number) => ({
          createdBy: sub,
          GSI1PK: `USER#${sub}`,
          GSI1SK: new Date(T0 + i * 1000).toISOString(),
        });
        const plain = await b.seed({ status: "idle", ...over(1) });
        const going = await b.seed({
          status: "running",
          activeTurnId: "t1",
          deleteRequestedAt: MARK,
          ...over(2),
        });
        const gone = await b.seed({ status: "deleted", deleteRequestedAt: MARK, ...over(3) });

        const one = await getSession(b.deps, me, going);
        const none = await getSession(b.deps, me, plain);
        const list = (await listSessions(b.deps, me, { limit: 10 })).sessions;

        expect(one.deleting).toBe(true);
        expect(Object.keys(none)).not.toContain("deleting");
        const byId = Object.fromEntries(list.map((s) => [s.id, s]));
        expect(byId[going]?.deleting).toBe(true);
        expect(Object.keys(byId[plain] ?? {})).not.toContain("deleting");
        // A deleted session in a list says `deleted` and is not "being deleted" any more.
        expect(byId[gone]?.status).toBe("deleted");
        expect(Object.keys(byId[gone] ?? {})).not.toContain("deleting");
        // The mark and the last turn are never shown.
        expect(JSON.stringify(one)).not.toMatch(/deleteRequestedAt|lastTurnId|2026-12-26T09/);

        expect((await readActivity(b.deps, me, going, {})).session).toEqual({
          status: "running",
          deleting: true,
        });
        expect((await readActivity(b.deps, me, plain, {})).session).toEqual({
          status: "idle",
          deleting: false,
        });
        expect((await readActivity(b.deps, me, gone, {})).session).toEqual({
          status: "deleted",
          deleting: false,
        });
      });

      test("isDeleting: the mark and not `deleted`", () => {
        expect(isDeleting({ status: "idle" })).toBe(false);
        expect(isDeleting({ status: "running", deleteRequestedAt: MARK })).toBe(true);
        expect(isDeleting({ status: "deleted", deleteRequestedAt: MARK })).toBe(false);
        expect(isDeleting({ status: "failed", deleteRequestedAt: MARK })).toBe(true);
      });

      test("an events poll that began before the mark answers when it lands, and says `deleting`", async () => {
        const id = await b.seed({ status: "running", activeTurnId: "t1" });
        let sleeps = 0;
        const deps: ServiceDeps = {
          ...b.deps,
          sleep: async () => {
            sleeps++;
            if (sleeps === 2) {
              await b.repo.markDeleteRequested(id);
            }
          },
        };

        const page = await readEvents(deps, principal, id, { after: 0, wait: 20 });

        expect(sleeps).toBe(2);
        expect(page).toMatchObject({
          events: [],
          nextCursor: 0,
          turnStatus: "running",
          deleting: true,
        });
      });

      test("a poll that began on a marked session waits as usual and says `deleting` at its end", async () => {
        const id = await b.seed({ status: "running", activeTurnId: "t1", deleteRequestedAt: MARK });
        let sleeps = 0;
        const deps: ServiceDeps = {
          ...b.deps,
          sleep: async () => {
            sleeps++;
          },
        };

        const page = await readEvents(deps, principal, id, { after: 0, wait: 5 });

        expect(sleeps).toBe(5);
        expect(page).toMatchObject({ events: [], deleting: true });
      });

      test("a poll of a session that is not marked has no `deleting` and waits its full time", async () => {
        const id = await b.seed({ status: "running", activeTurnId: "t1" });
        let sleeps = 0;
        const deps: ServiceDeps = {
          ...b.deps,
          sleep: async () => {
            sleeps++;
          },
        };

        const page = await readEvents(deps, principal, id, { after: 0, wait: 3 });

        expect(sleeps).toBe(3);
        expect(Object.keys(page)).not.toContain("deleting");
      });
    });
  });
}

describe("a plain write of a queued prompt's status that meets a transaction on the prompt", () => {
  /** The table answers the first `n` UpdateItems on a QPROMPT item with TransactionConflictException. */
  const conflicting = async (n: number) => {
    const { MemoryDdb, MemoryS3 } = await import("../src/testing/memory-ddb.ts");
    const { Repository } = await import("../src/index.ts");
    const mem = new MemoryDdb();
    let refused = 0;
    const ddb = {
      async send(cmd: { constructor: { name: string }; input: Record<string, unknown> }) {
        const sk = String((cmd.input.Key as { SK?: string } | undefined)?.SK ?? "");
        if (cmd.constructor.name === "UpdateCommand" && sk.startsWith("QPROMPT#") && refused < n) {
          refused++;
          // What DynamoDB answers to a PutItem, UpdateItem or DeleteItem that meets an ongoing
          // TransactWriteItems on the same item; the SDK does not try it again.
          throw Object.assign(new Error("Transaction is ongoing for the item"), {
            name: "TransactionConflictException",
          });
        }
        return mem.send(cmd as never);
      },
    };
    const repo = new Repository({
      ddb: ddb as never,
      s3: new MemoryS3() as never,
      tableName: "t",
      bucketName: "b",
      now: () => T0,
    });
    await repo.putQueuedPrompt({ sessionId: "S1", id: "P1", prompt: "x", claimed: true });
    return { repo, refused: () => refused };
  };

  test("is sent again, and answers what the item says then", async () => {
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void) => {
      fn();
      return 0;
    }) as never);
    try {
      const w = await conflicting(2);
      await expect(w.repo.startQueuedPrompt("S1", "P1")).resolves.toBe(true);
      expect(w.refused()).toBe(2);
    } finally {
      vi.restoreAllMocks();
    }
  });

  test("gives up after four tries and throws", async () => {
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void) => {
      fn();
      return 0;
    }) as never);
    try {
      const w = await conflicting(10);
      await expect(w.repo.startQueuedPrompt("S1", "P1")).rejects.toMatchObject({
        name: "TransactionConflictException",
      });
      expect(w.refused()).toBe(4);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
