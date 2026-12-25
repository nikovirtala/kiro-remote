/**
 * An event stored after a later one, read through the in-process client (the same `readEvents` as
 * GET /v1/sessions/{id}/events): the first of two event puts is held, the second finishes, the
 * client polls, the first is released, the client polls again with the cursor it was given.
 */

import { describe, expect, it } from "vitest";
import { collectEvents, finalTranscript } from "../src/events.ts";
import { buildInProcess, principal } from "./helpers.ts";

const FILTERS: Array<{ name: string; types?: string[]; wanted: number[] }> = [
  { name: "no filter", wanted: [1, 2] },
  {
    name: "a filter that matches both",
    types: ["message.chunk", "turn.completed"],
    wanted: [1, 2],
  },
  { name: "a filter that matches the held one", types: ["message.chunk"], wanted: [1] },
  { name: "a filter that matches the later one", types: ["turn.completed"], wanted: [2] },
  { name: "a filter that matches none", types: ["tool.call"], wanted: [] },
];

/** A harness whose first event put waits until `release()`. */
function held() {
  const h = buildInProcess({ sleep: async () => {} });
  const id = h.seedSession({ id: "s1", status: "running" });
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
  const write = (type: string, text: string) =>
    h.repo.appendEvent(id, {
      turnId: "t1",
      ts: new Date().toISOString(),
      type,
      rawType: "x",
      replay: false,
      payload: { type, content: { type: "text", text } },
    });
  return { h, id, write, release: () => release() };
}

describe("InProcessClient.getEvents with an event stored after a later one", () => {
  it.each(FILTERS)("gives each event once: $name", async ({ types, wanted }) => {
    const { h, id, write, release } = held();
    const slow = write("message.chunk", "first");
    await new Promise((r) => setTimeout(r, 5));
    await write("turn.completed", "second");
    const args = { wait: 0, ...(types ? { types } : {}) };

    const a = await h.client.getEvents(principal(), id, { after: 0, ...args });
    release();
    await slow;
    const b = await h.client.getEvents(principal(), id, { after: a.nextCursor, ...args });

    expect([...a.events, ...b.events].map((e) => e.seq)).toEqual(wanted);
    const c = await h.client.getEvents(principal(), id, { after: b.nextCursor, ...args });
    expect(c.events).toEqual([]);
  });

  it("kiro_wait_for_events keeps the cursor before the gap, then gives both", async () => {
    const { h, id, write, release } = held();
    const slow = write("message.chunk", "first ");
    await new Promise((r) => setTimeout(r, 5));
    await write("message.chunk", "second");

    const a = await collectEvents(h.client, principal(), { sessionId: id, after: 0 });
    expect(a).toMatchObject({ events: [], text: "", nextCursor: 0 });
    release();
    await slow;
    const b = await collectEvents(h.client, principal(), { sessionId: id, after: a.nextCursor });
    expect(b.events.map((e) => e.seq)).toEqual([1, 2]);
    expect(b.text).toBe("first second");
  });

  it("the transcript waits for the gap instead of ending before it", async () => {
    const { h, id, write, release } = held();
    // Releases when the transcript asks to wait (the in-process sleep is immediate: the release
    // runs in the first sleep of the long poll).
    const slow = write("message.chunk", "first ");
    await new Promise((r) => setTimeout(r, 5));
    await write("message.chunk", "second");
    let sleeps = 0;
    const deps = (h.client as unknown as { service: { sleep?: (ms: number) => Promise<void> } })
      .service;
    deps.sleep = async () => {
      if (++sleeps === 3) {
        release();
        await slow;
      }
    };

    const transcript = await finalTranscript(h.client, principal(), id);
    expect(transcript.turns.map((t) => t.text)).toEqual(["first second"]);
    expect(sleeps).toBeGreaterThanOrEqual(3);
  });
});
