/**
 * kiro_wait_for_pull_request answers with a task that follows the wait to the end of the wake
 * turn it causes (?6), driven by the Tasks requester published with the extension
 * (@modelcontextprotocol/ext-tasks/client) over /mcp and over stdio. The test plays the GitHub
 * consumer (it fires the wait: the wait row goes, the wake item comes) and the bridge (it claims
 * the item for a turn and runs it), writing the rows those write.
 */

import { resultFromTaskOutcome, withTasks } from "@modelcontextprotocol/ext-tasks/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { sessionPk, turnSk } from "@nikovirtala/kiro-remote-core";
import { describe, expect, it, vi } from "vitest";
import { createHttpTransportHandler } from "../src/http-transport.ts";
import { createMcpServerFactory } from "../src/server.ts";
import { TASK_KIND_DEFAULTS } from "../src/tasks/index.ts";
import {
  buildInProcess,
  type InProcHarness,
  modernCall,
  principal,
  type RpcAnswer,
  TASKS_CAPABILITY,
} from "./helpers.ts";
import { seedCompletion } from "./tasks-fixtures.ts";
import { httpPort, pipePort } from "./tasks-port.ts";

const P = principal();
const TASKS = { defaultPollIntervalMs: 10 } as const;
const SESSION = "01KB0SESSION00000000WAIT01";
const PR = "octo/repo#7";
const WAKE_TURN = "01KB0TURN000000000000WAKE1";
const ARGS = { sessionId: SESSION, pr: PR };

function harness() {
  const h = buildInProcess();
  h.seedSession({ id: SESSION, status: "idle" });
  return h;
}

const key = (sk: string) => `${sessionPk(SESSION)}\u0000${sk}`;

/** The GitHub consumer's fireWait: the wait row goes and the wake item comes, in one write. */
function fire(h: InProcHarness, kind = "pr_wait_merged", id = "wake-1") {
  h.ddb.items.delete(key(`WAIT#${PR}`));
  h.ddb.put({
    PK: sessionPk(SESSION),
    SK: `INBOX#${id}`,
    id,
    sessionId: SESSION,
    source: "github",
    deliveryId: "",
    deliveryIds: [],
    kind,
    key: PR,
    prompt: "[GitHub webhook] the PR merged",
    data: null,
    createdAt: new Date(Date.now() + 1000).toISOString(),
    notBefore: new Date().toISOString(),
    status: "pending",
    dropReason: null,
    deliveredTurnId: null,
    autoClose: false,
    ttl: 9_999_999_999,
  });
}

/** Change the wake item as a drain (delivered) or a session's deletion (dropped) does. */
function setWake(h: InProcHarness, patch: Record<string, unknown>, id = "wake-1") {
  const row = h.ddb.items.get(key(`INBOX#${id}`));
  if (!row) throw new Error("no wake item");
  h.ddb.put({ ...row, ...patch });
}

async function putTurn(h: InProcHarness, status: string, stopReason: string | null = null) {
  // Seeded on the fake table as it is: `putTurn` writes a turn's row once (ADR 8kq404jn), and
  // these tests move the row from running to its end.
  h.ddb.put({
    PK: sessionPk(SESSION),
    SK: turnSk(WAKE_TURN),
    id: WAKE_TURN,
    sessionId: SESSION,
    prompt: "[GitHub webhook] the PR merged",
    status: status as never,
    stopReason,
    startedAt: "2026-11-29T21:00:01.000Z",
    endedAt: status === "running" ? null : "2026-11-29T21:00:09.000Z",
    metering: null,
    trigger: { source: "github", deliveryIds: [] },
  } as never);
}

async function openOverMcp(h: InProcHarness, who = P) {
  const handler = createHttpTransportHandler({ client: h.client, tasks: TASKS });
  const session = withTasks(httpPort(handler, who));
  const execution = await session.callTool("kiro_wait_for_pull_request", ARGS);
  if (execution.kind !== "task") throw new Error(`expected a task, got ${execution.kind}`);
  const snapshot = () => session.task(execution.handle.taskId).snapshot();
  return { handler, session, execution, snapshot };
}

describe("kiro_wait_for_pull_request over /mcp", () => {
  it("follows the wait through each state to completed with the outcome and the wake turn's text", async () => {
    const h = harness();
    const { session, execution, snapshot } = await openOverMcp(h);

    expect(await snapshot()).toMatchObject({
      status: "working",
      statusMessage: `Waiting for ${PR} to merge or close.`,
    });
    fire(h);
    expect(await snapshot()).toMatchObject({
      status: "working",
      statusMessage: `${PR} merged; the wake waits for the session to be idle.`,
    });
    setWake(h, { status: "delivered", deliveredTurnId: WAKE_TURN });
    expect(await snapshot()).toMatchObject({
      status: "working",
      statusMessage: `${PR} merged; the wake turn is starting.`,
    });
    await putTurn(h, "running");
    expect(await snapshot()).toMatchObject({
      status: "working",
      statusMessage: `${PR} merged; the wake turn is running.`,
    });
    h.seedEvent(SESSION, 1, {
      turnId: WAKE_TURN,
      payload: { content: { type: "text", text: "Rebased on the merged change." } },
    });
    seedCompletion(h, SESSION, 2, WAKE_TURN);
    await putTurn(h, "completed");

    const { outcome } = await execution.settle();
    expect(outcome.status).toBe("completed");
    expect(resultFromTaskOutcome(outcome)).toMatchObject({
      content: [{ type: "text", text: "Rebased on the merged change." }],
      structuredContent: {
        sessionId: SESSION,
        pr: PR,
        outcome: "merged",
        turnId: WAKE_TURN,
        text: "Rebased on the merged change.",
      },
    });
    await session.close();
  });

  it("a released wake reads pending again, and the task follows the turn it later runs as", async () => {
    const h = harness();
    const { session, snapshot } = await openOverMcp(h);
    fire(h, "pr_wait_closed");
    setWake(h, { status: "delivered", deliveredTurnId: "another-turn" });
    setWake(h, { status: "pending", deliveredTurnId: null });
    expect(await snapshot()).toMatchObject({
      status: "working",
      statusMessage: `${PR} was closed; the wake waits for the session to be idle.`,
    });
    await session.close();
  });

  it("a wake turn that fails fails the task with its reason", async () => {
    const h = harness();
    const { session, execution } = await openOverMcp(h);
    fire(h);
    setWake(h, { status: "delivered", deliveredTurnId: WAKE_TURN });
    await putTurn(h, "failed", "sandbox_crashed");
    const { outcome } = await execution.settle();
    expect(outcome.status).toBe("failed");
    if (outcome.status === "failed") {
      expect(outcome.error.message).toBe(
        `${PR} merged, and the wake turn failed: sandbox_crashed.`,
      );
      expect(outcome.error.data).toMatchObject({
        pr: PR,
        outcome: "merged",
        turnId: WAKE_TURN,
        reason: "sandbox_crashed",
      });
    }
    await session.close();
  });

  it.each([
    ["completed", "The session was deleted after the turn had ended."],
    ["running", "The session was deleted while the turn ran."],
  ] as const)(
    "a wake turn that was %s when its session was deleted says which it was",
    async (status, words) => {
      const h = harness();
      const { session, execution } = await openOverMcp(h);
      fire(h);
      setWake(h, { status: "delivered", deliveredTurnId: WAKE_TURN });
      await putTurn(h, status);
      const meta = h.ddb.items.get(key("META"));
      if (!meta) throw new Error("no session");
      h.ddb.put({ ...meta, status: "deleted", activeTurnId: null });
      const { outcome } = await execution.settle();
      // The status is what it was before the words: failed, with the reason session_deleted.
      expect(outcome.status).toBe("failed");
      if (outcome.status === "failed") {
        expect(outcome.error.message).toBe(`${PR} merged. ${words}`);
        expect(outcome.error.data).toMatchObject({ reason: "session_deleted", turnId: WAKE_TURN });
      }
      await session.close();
    },
  );

  it("a dropped wake fails the task with the drop reason", async () => {
    const h = harness();
    const { session, execution } = await openOverMcp(h);
    fire(h, "pr_wait_gone");
    setWake(h, { status: "dropped", dropReason: "session_failed" });
    const { outcome } = await execution.settle();
    expect(outcome.status).toBe("failed");
    if (outcome.status === "failed") {
      expect(outcome.error.message).toBe(
        `${PR} can no longer be read, but the wake was dropped: session_failed.`,
      );
    }
    await session.close();
  });

  it("a wake that was not sent waits to be sent again, and fails the task with not_sent at the sixth try", async () => {
    const h = harness();
    const { session, execution, snapshot } = await openOverMcp(h);
    fire(h);
    // Its turn ended without Kiro getting the prompt (the bridge's end of an unsent turn).
    // The turn has failed with not_sent and its items are still delivered: the wait goes on.
    setWake(h, { status: "delivered", deliveredTurnId: WAKE_TURN });
    await putTurn(h, "failed", "not_sent");
    expect(await snapshot()).toMatchObject({
      status: "working",
      statusMessage: `${PR} merged; the wake could not be sent to the session and is tried again.`,
    });
    setWake(h, {
      status: "pending",
      deliveredTurnId: null,
      unsentAttempts: 2,
      notBefore: "2026-12-26T12:03:00.000Z",
    });
    expect(await snapshot()).toMatchObject({
      status: "working",
      statusMessage: `${PR} merged; the wake could not be sent to the session (try 2 of 6) and is sent again after 2026-12-26T12:03:00.000Z.`,
    });
    setWake(h, { status: "dropped", dropReason: "not_sent", unsentAttempts: 6 });
    const { outcome } = await execution.settle();
    expect(outcome.status).toBe("failed");
    if (outcome.status === "failed") {
      expect(outcome.error.message).toBe(
        `${PR} merged, but the wake was dropped: its prompt could not be sent to the session in 6 tries. The session stays open.`,
      );
      expect(outcome.error.data).toMatchObject({ reason: "not_sent" });
    }
    await session.close();
  });

  it("a wake whose turn failed with not_sent fails the task when the session is deleted", async () => {
    const h = harness();
    const { session, execution } = await openOverMcp(h);
    fire(h);
    // The worker died between the row's end and the release of the items, and a delete came first.
    setWake(h, { status: "delivered", deliveredTurnId: WAKE_TURN });
    await putTurn(h, "failed", "not_sent");
    const meta = h.ddb.items.get(key("META"));
    if (!meta) throw new Error("no session");
    h.ddb.put({ ...meta, status: "deleted", activeTurnId: null });
    const { outcome } = await execution.settle();
    expect(outcome.status).toBe("failed");
    if (outcome.status === "failed") {
      expect(outcome.error.message).toBe(
        `${PR} merged, but the wake could not be sent to the session, and the session was deleted.`,
      );
      expect(outcome.error.data).toMatchObject({ reason: "not_sent", turnId: WAKE_TURN });
    }
    await session.close();
  });

  it("a wait removed before the PR merged reads cancelled", async () => {
    const h = harness();
    const { session, execution } = await openOverMcp(h);
    h.ddb.items.delete(key(`WAIT#${PR}`));
    const { outcome } = await execution.settle();
    expect(outcome.status).toBe("cancelled");
    await session.close();
  });

  it("a session deleted before the PR merged fails the task with session_deleted", async () => {
    const h = harness();
    const { session, execution } = await openOverMcp(h);
    h.ddb.items.delete(key(`WAIT#${PR}`));
    const meta = h.ddb.items.get(key("META"));
    h.ddb.put({ ...meta, status: "deleted" });
    const { outcome } = await execution.settle();
    expect(outcome.status).toBe("failed");
    if (outcome.status === "failed") {
      expect(outcome.error.data).toMatchObject({ reason: "session_deleted" });
    }
    await session.close();
  });

  it("tasks/cancel while waiting removes the wait, and the task reads cancelled", async () => {
    const h = harness();
    const { session, execution, snapshot } = await openOverMcp(h);
    expect(h.ddb.items.has(key(`WAIT#${PR}`))).toBe(true);
    await session.task(execution.handle.taskId).cancel();
    expect(h.ddb.items.has(key(`WAIT#${PR}`))).toBe(false);
    expect(await snapshot()).toMatchObject({ status: "cancelled" });
    await session.close();
  });

  it("tasks/cancel after the wait fired changes nothing: the wake still runs and completes the task", async () => {
    const h = harness();
    const { session, execution, snapshot } = await openOverMcp(h);
    fire(h);
    await session.task(execution.handle.taskId).cancel();
    expect(await snapshot()).toMatchObject({ status: "working" });
    setWake(h, { status: "delivered", deliveredTurnId: WAKE_TURN });
    await putTurn(h, "completed");
    expect(await snapshot()).toMatchObject({ status: "completed" });
    await session.close();
  });

  it("another user's requester cannot read the task", async () => {
    const h = harness();
    const { handler, session, execution } = await openOverMcp(h);
    const theirs = withTasks(httpPort(handler, principal({ sub: "user-2" })));
    await expect(theirs.task(execution.handle.taskId).snapshot()).rejects.toThrow(/Task not found/);
    await execution.detach();
    await session.close();
    await theirs.close();
  });

  it("is created with the wait kind's TTL (7 days) and poll interval (60 s)", async () => {
    const h = harness();
    const handler = createHttpTransportHandler({ client: h.client });
    const { json } = await modernCall(handler, P, "tools/call", {
      name: "kiro_wait_for_pull_request",
      arguments: ARGS,
      _meta: TASKS_CAPABILITY,
    });
    expect(json.result).toMatchObject({
      resultType: "task",
      status: "working",
      ttlMs: TASK_KIND_DEFAULTS.wait.ttlMs,
      pollIntervalMs: TASK_KIND_DEFAULTS.wait.pollIntervalMs,
    });
    expect(TASK_KIND_DEFAULTS.wait).toEqual({
      ttlMs: 7 * 24 * 60 * 60 * 1000,
      pollIntervalMs: 60_000,
    });
  });

  it("a request that does not declare Tasks gets { sessionId, wait } with no task", async () => {
    const h = harness();
    const handler = createHttpTransportHandler({ client: h.client, tasks: TASKS });
    const { json } = await modernCall(handler, P, "tools/call", {
      name: "kiro_wait_for_pull_request",
      arguments: ARGS,
    });
    expect(json.result.taskId).toBeUndefined();
    expect(json.result.structuredContent).toMatchObject({
      sessionId: SESSION,
      wait: { pr: PR, source: "mcp" },
    });
  });

  it("a wait refused in the call is a tool error with no task: an invalid pr, an unknown session", async () => {
    const h = harness();
    const handler = createHttpTransportHandler({ client: h.client, tasks: TASKS });
    const session = withTasks(httpPort(handler, P));
    for (const args of [
      { sessionId: SESSION, pr: "not a pr" },
      { sessionId: "nope", pr: PR },
    ]) {
      const execution = await session.callTool("kiro_wait_for_pull_request", args);
      expect(execution.kind).toBe("immediate");
      expect(resultFromTaskOutcome((await execution.settle()).outcome)).toMatchObject({
        isError: true,
      });
    }
    await session.close();
  });
});

describe("kiro_wait_for_pull_request over stdio", () => {
  it("follows the wait to completed with the wake turn's text", async () => {
    const h = harness();
    const [server, peer] = InMemoryTransport.createLinkedPair();
    const handle = serveStdio(
      createMcpServerFactory({ client: h.client, principal: () => P, tasks: TASKS }),
      { transport: server },
    );
    const inbox: RpcAnswer[] = [];
    peer.onmessage = (m) => {
      inbox.push(m as RpcAnswer);
    };
    await peer.start();
    let id = 0;
    const ask = async (message: Record<string, unknown>) => {
      const mine = ++id;
      await peer.send({ ...message, id: mine } as never);
      await vi.waitFor(() => expect(inbox.some((m) => m.id === mine)).toBe(true));
      return inbox.find((m) => m.id === mine) as RpcAnswer;
    };
    const session = withTasks(pipePort(ask));
    const execution = await session.callTool("kiro_wait_for_pull_request", ARGS);
    expect(execution.kind).toBe("task");
    fire(h);
    setWake(h, { status: "delivered", deliveredTurnId: WAKE_TURN });
    h.seedEvent(SESSION, 1, {
      turnId: WAKE_TURN,
      payload: { content: { type: "text", text: "Done after the merge." } },
    });
    seedCompletion(h, SESSION, 2, WAKE_TURN);
    await putTurn(h, "completed");
    const { outcome } = await execution.settle();
    expect(outcome.status).toBe("completed");
    expect(resultFromTaskOutcome(outcome)).toMatchObject({
      structuredContent: { outcome: "merged", text: "Done after the merge." },
    });
    await session.close();
    await handle.close();
  });
});
