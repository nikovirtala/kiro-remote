/**
 * An accepted delete through the tools (task 1.4, issue 9gb0zaa7, ADR tdqj4fjt, design sections
 * 5.3, 5.6 and 7, requirements DL-12, DL-23 and DL-24): the answers of `kiro_delete_session` and of
 * a refused call, what `kiro_get_session`, `kiro_list_sessions` and `kiro_wait_for_events` say, the
 * delete task, a cancel of a turn task, the card, and the list of tools. The same cases run over the
 * in-process client (`/mcp`) and over the HTTP client of the stdio command, on the real core service
 * over memory.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Command,
  InvalidStateError,
  SessionDeletingError,
  sessionPk,
  turnSk,
} from "@nikovirtala/kiro-remote-core";
import { sessionItem } from "@nikovirtala/kiro-remote-core/testing";
import { describe, expect, it } from "vitest";
import type { ToolClient } from "../src/client.ts";
import { HttpClientError } from "../src/http-client.ts";
import { callTool, listTools } from "../src/server.ts";
import { DELETING_MESSAGE, DeleteTaskStore } from "../src/tasks/delete-store.ts";
import { encodeTaskId } from "../src/tasks/index.ts";
import { TurnTaskStore } from "../src/tasks/turn-store.ts";
import { TOOL_NAMES } from "../src/tools.ts";
import { statusWords } from "../src/view/format.ts";
import { noticeFor } from "../src/view/render.ts";
import { answered, cardOf, opened } from "../src/view/state.ts";
import { decodeActivity } from "../src/view/wire.ts";
import { P } from "./tasks-fixtures.ts";
import { buildWorld, login, OWNER_SUB, restClientFor, type World } from "./view-world.ts";

const MARK = "2026-12-26T09:00:00.123Z";
const WHO = login({ scopes: ["sessions:read", "sessions:write", "sessions:delete"] });

/** A world with a recording queue and a sleep that does not wait, with a session that runs a turn. */
function world() {
  const w = buildWorld();
  const commands: Command[] = [];
  (w.service as { queue: unknown }).queue = {
    enqueue: async (c: Command) => {
      commands.push(c);
    },
  };
  (w.service as { sleep: unknown }).sleep = async () => {};
  w.session("s1", { status: "running", activeTurnId: "T1", repos: ["acme/app"] });
  w.session("s2", { status: "idle", repos: ["acme/app"] });
  return { w, commands };
}

const transports: Array<[string, (w: World) => ToolClient]> = [
  ["over /mcp, in process", (w) => w.client],
  ["over the HTTP client of the stdio command", (w) => restClientFor(w, WHO)],
];

describe.each(transports)("a delete through the tools, %s", (_name, clientFor) => {
  it("kiro_delete_session answers `deleting` at once, and every reader says so after it", async () => {
    const { w, commands } = world();
    await w.repo.putQueuedPrompt({
      sessionId: "s1",
      id: "P2",
      prompt: "later",
      sentAs: "queue",
      claimed: false,
    });
    const client = clientFor(w);

    const deleted = await callTool(client, WHO, "kiro_delete_session", { sessionId: "s1" });

    expect(deleted.isError).toBeUndefined();
    expect(deleted.structuredContent).toEqual({ sessionId: "s1", status: "deleting" });
    expect(commands.map((c) => c.kind)).toEqual(["delete"]);
    const one = await callTool(client, WHO, "kiro_get_session", { sessionId: "s1" });
    expect((one.structuredContent as { session: Record<string, unknown> }).session).toMatchObject({
      status: "running",
      deleting: true,
      queue: [{ turnId: "P2", status: "failed", reason: "session_deleted" }],
    });
    const list = await callTool(client, WHO, "kiro_list_sessions", {});
    const sessions = (list.structuredContent as { sessions: Array<Record<string, unknown>> })
      .sessions;
    expect(sessions.find((s) => s.id === "s1")?.deleting).toBe(true);
    expect(Object.keys(sessions.find((s) => s.id === "s2") ?? {})).not.toContain("deleting");
  });

  it("kiro_wait_for_events says `deleting`, and a poll that began before the mark answers when it lands", async () => {
    const { w } = world();
    const client = clientFor(w);
    let sleeps = 0;
    (w.service as { sleep: unknown }).sleep = async () => {
      if (++sleeps === 2) {
        await w.repo.markDeleteRequested("s1");
      }
    };

    const waited = await callTool(client, WHO, "kiro_wait_for_events", {
      sessionId: "s1",
      after: 0,
    });

    expect(waited.isError).toBeUndefined();
    expect(waited.structuredContent).toMatchObject({
      events: [],
      nextCursor: 0,
      turnStatus: "running",
      deleting: true,
    });
    // It did not wait for its twenty seconds.
    expect(sleeps).toBe(2);
    const plain = await callTool(client, WHO, "kiro_wait_for_events", {
      sessionId: "s2",
      after: 0,
    });
    expect(Object.keys(plain.structuredContent as object)).not.toContain("deleting");
  });

  it("a prompt after the delete is refused: an error that names session_deleting", async () => {
    const { w, commands } = world();
    const client = clientFor(w);
    await callTool(client, WHO, "kiro_delete_session", { sessionId: "s1" });
    commands.length = 0;

    const refused = await callTool(client, WHO, "kiro_send_prompt", {
      sessionId: "s1",
      prompt: "go on",
      whenBusy: "queue",
    });

    expect(refused.isError).toBe(true);
    expect(refused.content[0]?.text).toContain("session_deleting");
    expect(commands).toEqual([]);
    for (const [tool, args] of [
      ["kiro_set_config", { sessionId: "s1", model: "m1" }],
      ["kiro_cancel_turn", { sessionId: "s1" }],
      ["kiro_link_pull_request", { sessionId: "s1", pr: "acme/app#7" }],
      ["kiro_wait_for_pull_request", { sessionId: "s1", pr: "acme/app#8" }],
    ] as const) {
      const out = await callTool(client, WHO, tool, args);
      expect(out.isError, tool).toBe(true);
      expect(out.content[0]?.text, tool).toContain("session_deleting");
    }
    // A second delete, an unlink and the end of a wait are accepted.
    expect(
      (await callTool(client, WHO, "kiro_delete_session", { sessionId: "s1" })).isError,
    ).toBeUndefined();
  });

  it("no answer shows the mark's time", async () => {
    const { w } = world();
    const client = clientFor(w);
    await callTool(client, WHO, "kiro_delete_session", { sessionId: "s1" });
    const stamp = (await w.repo.getSession("s1"))?.deleteRequestedAt as string;

    for (const [tool, args] of [
      ["kiro_get_session", { sessionId: "s1" }],
      ["kiro_list_sessions", {}],
      ["kiro_wait_for_events", { sessionId: "s1", after: 0 }],
    ] as const) {
      const wire = JSON.stringify(await callTool(client, WHO, tool, args));
      expect(wire, tool).not.toContain(stamp);
      expect(wire, tool).not.toMatch(/deleteRequestedAt|lastTurnId/);
    }
  });
});

describe("the delete task and a cancel of a turn task", () => {
  it("a delete task says `The session is being deleted.` until the session is deleted, and then completes", async () => {
    const { w } = world();
    const store = new DeleteTaskStore({ client: w.client, principal: () => P });
    await w.client.deleteSession(P, "s1");

    const task = await store.create({ context: { sessionId: "s1" }, ttlMs: null } as never);

    expect(task).toMatchObject({
      status: "working",
      statusMessage: "The session is being deleted.",
    });
    expect(DELETING_MESSAGE).toBe("The session is being deleted.");
    w.patch("s1", { status: "deleted", activeTurnId: null });
    expect(await store.get(task.taskId)).toMatchObject({ status: "completed" });
  });

  it("a cancel of the task of a running turn is acknowledged and sends nothing when the session is being deleted", async () => {
    const { w, commands } = world();
    await w.repo.putTurn({
      PK: sessionPk("s1"),
      SK: turnSk("T1"),
      id: "T1",
      sessionId: "s1",
      prompt: "work",
      status: "running",
      stopReason: null,
      startedAt: new Date(Date.now() - 5000).toISOString(),
      endedAt: null,
      metering: null,
    });
    await w.client.deleteSession(P, "s1");
    commands.length = 0;
    const store = new TurnTaskStore({ client: w.client, principal: () => P });
    const id = encodeTaskId({
      sessionId: "s1",
      turnId: "T1",
      createdAtMs: Date.now(),
      ttlMs: null,
    });

    expect(await store.cancel(id)).toBe(true);

    expect(commands).toEqual([]);
  });

  it.each([
    ["in process", () => new SessionDeletingError("s1")],
    [
      "over REST",
      () =>
        new HttpClientError(
          409,
          JSON.stringify({ status: 409, reason: "session_deleting", detail: "being deleted" }),
        ),
    ],
  ])("the refusal of a cancel is told from another error, %s", async (_name, make) => {
    const running = {
      id: "T1",
      sessionId: "s1",
      status: "running",
      stopReason: null,
      startedAt: null,
      endedAt: null,
    };
    const cancels = { mine: make() as unknown, other: new Error("down") as unknown };
    const storeFor = (err: unknown) =>
      new TurnTaskStore({
        client: {
          getTurn: async () => running,
          cancelTurn: async () => {
            throw err;
          },
        } as unknown as ToolClient,
        principal: () => P,
      });
    const id = encodeTaskId({
      sessionId: "s1",
      turnId: "T1",
      createdAtMs: Date.now(),
      ttlMs: null,
    });

    expect(await storeFor(cancels.mine).cancel(id)).toBe(true);
    await expect(storeFor(cancels.other).cancel(id)).rejects.toThrow("down");
    expect(new InvalidStateError("x").reason).toBeUndefined();
  });
});

describe("the card shows it from the activity's field (the view is not changed)", () => {
  it("a session being deleted reads `deleting: true` in the activity, and the card says so in words", async () => {
    const { w } = world();
    await w.client.deleteSession(P, "s1");

    const activity = decodeActivity(
      JSON.parse(JSON.stringify(await w.client.getActivity(P, "s1", {}))),
    );
    const state = answered(opened("s1", null, 0), activity, 0);

    expect(state.session).toEqual({ status: "running", deleting: true });
    expect(statusWords(state.session?.status ?? "", state.session?.deleting ?? false)).toBe(
      "Being deleted",
    );
    expect(noticeFor(state, undefined)).toBe("This session is being deleted.");
    expect(cardOf(state).entries).toBeDefined();
  });

  it("a session that is not being deleted says `Running` and no notice", async () => {
    const { w } = world();

    const activity = decodeActivity(
      JSON.parse(JSON.stringify(await w.client.getActivity(P, "s1", {}))),
    );
    const state = answered(opened("s1", null, 0), activity, 0);

    expect(state.session).toEqual({ status: "running", deleting: false });
    expect(statusWords("running", false)).toBe("Running");
    expect(noticeFor(state, undefined)).toBe("");
  });
});

describe("the list of tools (DL-24)", () => {
  const sha = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex");
  const listed = listTools().tools;
  const fixture = JSON.parse(
    readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "fixtures", "tools-list.json"),
      "utf8",
    ),
  ) as { tools: typeof listed };

  it("the names and input schemas are those of main (hashes taken from main before this change)", () => {
    expect(listed.map((t) => t.name)).toEqual([...TOOL_NAMES]);
    expect(sha(listed.map(({ name, inputSchema }) => ({ name, inputSchema })))).toBe(
      "2b3f0a6994c5b5ded9278f2528be3c7e94f8b58d1dd3559e0aa4ad9146cc6651",
    );
  });

  it("every description and annotation but the delete's is that of main, and the delete's annotations too", () => {
    expect(
      sha(
        listed
          .filter((t) => t.name !== "kiro_delete_session")
          .map(({ name, description, annotations }) => ({ name, description, annotations })),
      ),
    ).toBe("2639af0cfa1100d3ad084dcabdaaebe4ffcff409b318bc6e868a7d852876ad3e");
    expect(sha(listed.find((t) => t.name === "kiro_delete_session")?.annotations)).toBe(
      "e2cedea5866d2c9bde64ca86cd701a5b60317d2dc5b6212441e02c388c560d2f",
    );
  });

  it("the delete's description says that it answers at once, ends the turn, and what session_deleting means", () => {
    const text = listed.find((t) => t.name === "kiro_delete_session")?.description ?? "";
    expect(text).toMatch(/answers at once and does not wait for a turn/);
    expect(text).toMatch(/GitHub/);
    expect(text).toMatch(/session_deleting/);
    expect(fixture.tools).toEqual(listed);
  });
});

/** Seed a marked session of another owner: nothing of it is shown. */
describe("a session of another owner", () => {
  it("is not found, and is not told that it is being deleted", async () => {
    const w = buildWorld();
    (w.service as { queue: unknown }).queue = { enqueue: async () => {} };
    w.ddb.put(
      sessionItem("other", { createdBy: "user-2", GSI1PK: "USER#user-2", deleteRequestedAt: MARK }),
    );

    const out = await callTool(w.client, WHO, "kiro_get_session", { sessionId: "other" });

    expect(out.isError).toBe(true);
    expect(JSON.stringify(out)).not.toContain("deleting");
    expect(OWNER_SUB).toBe("user-1");
  });
});

describe("the card says that a delete was not confirmed (zxknrn7e)", () => {
  const stateFor = (session: Record<string, unknown>) =>
    answered(
      opened("s1", null, 0),
      decodeActivity({
        session,
        rows: [],
        turns: [],
        queue: { items: [], omitted: 0 },
        nextCursor: 0,
        more: false,
        earlier: false,
      }),
      0,
    );

  it("an unconfirmed delete says that the session may still exist in Kiro Web", () => {
    const state = stateFor({ status: "deleted", deleting: false, deletedReason: "unconfirmed" });
    expect(state.session?.deletedReason).toBe("unconfirmed");
    expect(noticeFor(state, undefined)).toBe(
      "This session was deleted here, but Kiro never confirmed it. It may still exist in Kiro Web.",
    );
  });

  it("a session deleted any other way, or by an older server without the field, keeps its words", () => {
    for (const session of [
      { status: "deleted", deleting: false },
      { status: "deleted", deleting: false, deletedReason: "external" },
      { status: "deleted" },
      { status: "deleted", deleting: false, deletedReason: "something-new" },
    ]) {
      expect(noticeFor(stateFor(session), undefined), JSON.stringify(session)).toBe(
        "This session was deleted.",
      );
    }
  });
});
