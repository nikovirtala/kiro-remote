import assert from "node:assert/strict";
import { test } from "node:test";
import { ProbeTaskStore } from "../src/probe-tasks.ts";

test("a task works for 30 seconds, then completes with its own way in the result", async () => {
  let now = 1_000_000;
  const store = new ProbeTaskStore({ now: () => now });
  const handle = await store.create({ ttlMs: 600_000, pollIntervalMs: 2_000 });
  assert.equal(handle.pollIntervalMs, 2_000);
  assert.equal((await store.get(handle.taskId))?.status, "working");
  now += 29_999;
  assert.equal((await store.get(handle.taskId))?.status, "working");
  now += 1;
  const done = (await store.get(handle.taskId)) as unknown as {
    status: string;
    result: { structuredContent: unknown };
  };
  assert.equal(done.status, "completed");
  assert.deepEqual(done.result.structuredContent, { way: "task" });
});

test("an unknown or expired task is not found", async () => {
  let now = 0;
  const store = new ProbeTaskStore({ now: () => now });
  assert.equal(await store.get("nope"), undefined);
  const handle = await store.create({ ttlMs: 1_000 });
  now = 2_000;
  assert.equal(await store.get(handle.taskId), undefined);
  assert.equal(await store.cancel(handle.taskId), false);
});
