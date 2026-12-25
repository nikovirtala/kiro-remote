/**
 * Overlapping calls with one idempotencyKey over /mcp (the in-process client on the real
 * Repository over the in-memory DynamoDB), and what the stdio client and the tools make of the
 * "still running" answer:
 *
 *  - two overlapping calls have one effect (commands the queue delivers, rows in the table) for
 *    launch, prompt, delete, link, unlink, wait and stop waiting;
 *  - a call that died after its rows and before its command is finished by the retry;
 *  - a second caller that waits in vain gets a tool error that starts with the reason
 *    `idempotency-key-in-progress`, and so does the stdio client reading the REST problem;
 *  - two overlapping prompts that answer with a task get tasks for the same turn.
 */

import { withTasks } from "@modelcontextprotocol/ext-tasks/client";
import {
  errorToProblem,
  IdempotencyKeyInProgressError,
  type KiroRemoteClient,
} from "@nikovirtala/kiro-remote-api";
import { IDEMPOTENCY_RESERVATION_MS, Repository } from "@nikovirtala/kiro-remote-core";
import {
  DedupQueue,
  HoldableDdb,
  MemoryDdb,
  MemoryS3,
  notIdempotency,
  sessionItem,
} from "@nikovirtala/kiro-remote-core/testing";
import { describe, expect, it } from "vitest";
import { InProcessClient } from "../src/client.ts";
import { HttpClient } from "../src/http-client.ts";
import { createHttpTransportHandler } from "../src/http-transport.ts";
import { callTool } from "../src/server.ts";
import { decodeTaskId } from "../src/tasks/index.ts";
import { principal } from "./helpers.ts";
import { httpPort } from "./tasks-port.ts";

const P = principal();

function build() {
  const clock = { t: Date.now() };
  const now = () => clock.t;
  const mem = new MemoryDdb();
  const ddb = new HoldableDdb(mem);
  const repo = new Repository({
    ddb: ddb as never,
    s3: new MemoryS3() as never,
    tableName: "t",
    bucketName: "b",
    now,
  });
  const queue = new DedupQueue(now);
  const github: unknown[] = [];
  const state = { onSleep: async (): Promise<void> => {} };
  let n = 0;
  const client = new InProcessClient({
    service: {
      repo,
      queue,
      allowedRepos: ["*/*"],
      now,
      newId: () => `id-${++n}`,
      githubQueue: { send: async (m) => void github.push(m) },
      sleep: () => state.onSleep(),
    },
    repo,
    kiroCliVersion: async () => "1.2.3",
  });
  mem.put(sessionItem("s1", { status: "idle", repos: ["acme/app"], createdBy: "user-1" }));
  const rows = (sk: string, pk = ""): number =>
    mem.items().filter((i) => String(i.SK).startsWith(sk) && String(i.PK).startsWith(pk)).length;
  const delivered = (kind: string) => queue.delivered.filter((c) => c.kind === kind);
  return { clock, mem, ddb, repo, queue, github, state, client, rows, delivered };
}
type Built = ReturnType<typeof build>;

/** Hold the first call at its own first command; the second, waiting, lets it go. */
async function overlapping<T>(t: Built, start: () => Promise<T>): Promise<[T, T]> {
  const hold = t.ddb.holdNext(notIdempotency);
  const first = start();
  await hold.entered;
  t.state.onSleep = async () => {
    hold.release();
    await first.catch(() => undefined);
  };
  const second = start();
  await Promise.race([second.catch(() => undefined), new Promise((r) => setTimeout(r, 50))]);
  hold.release();
  return Promise.all([first, second]);
}

const key = (k: string) => ({ idempotencyKey: k });

describe("two overlapping calls with one key have one effect (/mcp, in-process client)", () => {
  it("launch", async () => {
    const t = build();
    const args = { prompt: "hi", repos: ["acme/app"] };
    const [a, b] = await overlapping(t, () => t.client.launchSession(P, args, key("k-l")));
    expect(b).toEqual(a);
    expect(t.delivered("launch")).toHaveLength(1);
    expect(t.rows("QPROMPT#")).toBe(1);
    expect(t.mem.items().filter((i) => i.SK === "META")).toHaveLength(2);
  });

  it("prompt", async () => {
    const t = build();
    const [a, b] = await overlapping(t, () =>
      t.client.createTurn(P, "s1", { prompt: "hi", whenBusy: "steer" }, key("k-p")),
    );
    expect(b).toEqual(a);
    expect(t.delivered("prompt")).toHaveLength(1);
    expect(t.rows("QPROMPT#")).toBe(1);
  });

  it("delete", async () => {
    const t = build();
    await overlapping(t, () => t.client.deleteSession(P, "s1", key("k-d")));
    expect(t.delivered("delete")).toHaveLength(1);
  });

  it("link", async () => {
    const t = build();
    const [a, b] = await overlapping(t, () =>
      t.client.linkPullRequest(P, "s1", { pr: "acme/app#7" }, key("k-link")),
    );
    expect(b).toEqual(a);
    expect(t.rows("LINK#", "SESSION#s1")).toBe(1);
  });

  it("unlink", async () => {
    const t = build();
    await t.client.linkPullRequest(P, "s1", { pr: "acme/app#7" });
    // Without the reservation the second one fails: "not linked" for a call that worked.
    await overlapping(t, () =>
      t.client.unlinkPullRequest(P, "s1", { pr: "acme/app#7" }, key("k-unlink")),
    );
    expect(t.rows("LINK#", "SESSION#s1")).toBe(0);
  });

  it("wait", async () => {
    const t = build();
    const [a, b] = await overlapping(t, () =>
      t.client.waitForPullRequest(P, "s1", { pr: "acme/app#7" }, key("k-w")),
    );
    expect(b).toEqual(a);
    expect(t.rows("WAIT#", "SESSION#s1")).toBe(1);
    expect(t.github).toHaveLength(1);
  });

  it("stop waiting", async () => {
    const t = build();
    await t.client.waitForPullRequest(P, "s1", { pr: "acme/app#7" });
    await overlapping(t, () =>
      t.client.stopWaitingForPullRequest(P, "s1", { pr: "acme/app#7" }, key("k-sw")),
    );
    expect(t.rows("WAIT#", "SESSION#s1")).toBe(0);
  });
});

describe("a call that died is finished by its retry (/mcp)", () => {
  it("a prompt that died after its row and before its command is sent once, under the same turn id", async () => {
    const t = build();
    const start = () =>
      t.client.createTurn(P, "s1", { prompt: "hi", whenBusy: "queue" }, key("k-died"));
    const hold = t.queue.holdNext();
    void start();
    await hold.entered;
    t.clock.t += IDEMPOTENCY_RESERVATION_MS + 1;
    const turn = await start();
    expect(t.rows("QPROMPT#")).toBe(1);
    expect(t.delivered("prompt")).toHaveLength(1);
    expect(t.delivered("prompt")[0]).toMatchObject({ turnId: turn.id });
  });
});

describe("the first call is still running", () => {
  it("a tool error that names the reason, and the same key sent again gets the result", async () => {
    const t = build();
    const args = { sessionId: "s1", prompt: "hi", whenBusy: "queue", idempotencyKey: "k-run" };
    const hold = t.ddb.holdNext(notIdempotency);
    const first = callTool(t.client, P, "kiro_send_prompt", args);
    await hold.entered;
    t.state.onSleep = async () => {};

    const refused = await callTool(t.client, P, "kiro_send_prompt", args);
    expect(refused.isError).toBe(true);
    const text = refused.content[0]?.text ?? "";
    expect(text).toMatch(/^idempotency-key-in-progress: /);
    expect(text).toMatch(/still running/);
    expect(text).toMatch(/same key again/);
    expect(t.delivered("prompt")).toHaveLength(0);

    hold.release();
    const done = await first;
    expect(done.isError).toBeUndefined();
    const again = await callTool(t.client, P, "kiro_send_prompt", args);
    expect(again.structuredContent).toEqual(done.structuredContent);
    expect(t.delivered("prompt")).toHaveLength(1);
  });

  it("the stdio client reads the REST problem as the same reason", async () => {
    // The body the REST route sends (api/test covers the route itself).
    const problem = errorToProblem(new IdempotencyKeyInProgressError());
    expect(problem.status).toBe(409);
    const http = new HttpClient({
      baseUrl: "https://kiro.example.com",
      tokens: { accessToken: async () => "t" } as never,
      fetch: async () => ({
        status: problem.status,
        text: async () => problem.body,
        headers: new Headers(),
      }),
    });
    const client = http as KiroRemoteClient;
    const refused = await callTool(client, P, "kiro_send_prompt", {
      sessionId: "s1",
      prompt: "hi",
      idempotencyKey: "k",
    });
    expect(refused.isError).toBe(true);
    const text = refused.content[0]?.text ?? "";
    expect(text).toContain("409");
    expect(text).toContain("idempotency-key-in-progress: the first call");
    expect(text).toMatch(/still running/);
  });
});

describe("a tool that answers with a task", () => {
  it("two overlapping prompts get tasks for the same turn", async () => {
    const t = build();
    const handler = createHttpTransportHandler({
      client: t.client,
      tasks: { defaultPollIntervalMs: 10 },
    });
    const session = withTasks(httpPort(handler, P));
    const args = { sessionId: "s1", prompt: "hi", whenBusy: "queue", idempotencyKey: "k-task" };
    const [a, b] = await overlapping(t, () => session.callTool("kiro_send_prompt", args));
    expect([a.kind, b.kind]).toEqual(["task", "task"]);
    const turns = [a, b].map((e) => {
      if (e.kind !== "task") {
        throw new Error("expected a task");
      }
      const ref = decodeTaskId(e.handle.taskId);
      return ref && "turnId" in ref ? ref.turnId : undefined;
    });
    expect(turns[0]).toBeDefined();
    expect(turns[1]).toBe(turns[0]);
    expect(t.delivered("prompt")).toHaveLength(1);
    expect(t.rows("QPROMPT#")).toBe(1);
    await session.close();
  });
});
