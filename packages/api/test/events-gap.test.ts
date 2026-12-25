/**
 * GET /v1/sessions/{id}/events with an event stored after a later one: the first of two event puts
 * is held, the second finishes, the client polls, the first is released, the client polls again
 * with the cursor it was given.
 */

import { describe, expect, test } from "vitest";
import type { HttpRequest } from "../src/http.ts";
import { route } from "../src/router.ts";
import { authHeader, buildHarness, mintToken } from "./helpers.ts";

const FILTERS: Array<{ name: string; types?: string; wanted: number[] }> = [
  { name: "no filter", wanted: [1, 2] },
  { name: "a filter that matches both", types: "message.chunk,turn.completed", wanted: [1, 2] },
  { name: "a filter that matches the held one", types: "message.chunk", wanted: [1] },
  { name: "a filter that matches the later one", types: "turn.completed", wanted: [2] },
  { name: "a filter that matches none", types: "tool.call", wanted: [] },
];

interface Page {
  events: Array<{ seq: number }>;
  nextCursor: number;
  turnStatus: string | null;
  held?: true;
}

async function poll(
  h: ReturnType<typeof buildHarness>,
  query: Record<string, string>,
): Promise<Page> {
  const req: HttpRequest = {
    method: "GET",
    path: "/v1/sessions/s1/events",
    query,
    headers: authHeader(mintToken({})),
    params: {},
    host: "kiro.example.com",
  };
  const res = await route(h.ctx, req);
  expect(res.status).toBe(200);
  return JSON.parse(res.body) as Page;
}

/** A harness whose first event put waits until `release()`. */
function held() {
  const h = buildHarness({ sleep: async () => {} });
  h.seedSession({ id: "s1", status: "running" });
  let release: () => void = () => {};
  let armed = true;
  const send = h.ddb.send.bind(h.ddb);
  h.ddb.send = async (c) => {
    if (
      armed &&
      c.constructor.name === "PutCommand" &&
      String(c.input.Item?.SK).startsWith("EVT#")
    ) {
      armed = false;
      await new Promise<void>((r) => {
        release = r;
      });
    }
    return send(c);
  };
  const write = (type: string) =>
    h.repo.appendEvent("s1", {
      turnId: "t1",
      ts: new Date().toISOString(),
      type,
      rawType: "x",
      replay: false,
      payload: { type },
    });
  return { h, write, release: () => release() };
}

describe("GET /v1/sessions/{id}/events with an event stored after a later one", () => {
  test.each(FILTERS)("gives each event once: $name", async ({ types, wanted }) => {
    const { h, write, release } = held();
    const slow = write("message.chunk");
    await new Promise((r) => setTimeout(r, 5));
    await write("turn.completed");
    const q = { wait: "0", ...(types ? { types } : {}) };

    const a = await poll(h, { after: "0", ...q });
    release();
    await slow;
    const b = await poll(h, { after: String(a.nextCursor), ...q });

    expect([...a.events, ...b.events].map((e) => e.seq)).toEqual(wanted);
    expect((await poll(h, { after: String(b.nextCursor), ...q })).events).toEqual([]);
  });

  test("the answer behind the gap says held, with the cursor where it was", async () => {
    const { h, write, release } = held();
    const slow = write("message.chunk");
    await new Promise((r) => setTimeout(r, 5));
    await write("turn.completed");
    expect(await poll(h, { after: "0", wait: "0" })).toEqual({
      events: [],
      nextCursor: 0,
      turnStatus: "running",
      held: true,
    });
    release();
    await slow;
    const b = await poll(h, { after: "0", wait: "0" });
    expect(b.held).toBeUndefined();
    expect(b.events.map((e) => e.seq)).toEqual([1, 2]);
  });
});
