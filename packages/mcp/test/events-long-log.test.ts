/**
 * kiro_wait_for_events with `types` over a log longer than one DynamoDB page (1 MB), through the
 * tool of the 2026-07-28 transport (issue n76qs6m8). The fake table cuts a Query at 1 MB like
 * DynamoDB.
 */

import { describe, expect, it } from "vitest";
import { collectEvents } from "../src/events.ts";
import { createHttpTransportHandler } from "../src/http-transport.ts";
import { buildInProcess, modernCall, principal } from "./helpers.ts";

const FILLER = "x".repeat(30_000);

function longLog(matchAt: number[], total = 41) {
  const sleeps: number[] = [];
  const h = buildInProcess({
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  const id = h.seedSession({ id: "s1", status: "running" });
  for (let seq = 1; seq <= total; seq++) {
    h.seedEvent(id, seq, {
      turnId: "t1",
      type: matchAt.includes(seq) ? "turn.completed" : "message.chunk",
      payload: { content: { type: "text", text: FILLER } },
    });
  }
  return { h, id, sleeps };
}

describe("kiro_wait_for_events with types over a log longer than 1 MB", () => {
  it("gives the turn's end that lies beyond the first page, through the tool", async () => {
    const { h, id, sleeps } = longLog([41]);
    const handler = createHttpTransportHandler({ client: h.client });
    const { json } = await modernCall(handler, principal(), "tools/call", {
      name: "kiro_wait_for_events",
      arguments: { sessionId: id, after: 0, types: ["turn.completed", "turn.failed"] },
    });
    expect(json.result.isError).toBeFalsy();
    const out = json.result.structuredContent;
    expect(out.events.map((e: { seq: number }) => e.seq)).toEqual([41]);
    expect(out).toMatchObject({ nextCursor: 41, turnStatus: "running" });
    // Found in the first look, without waiting a second for the next page.
    expect(sleeps).toEqual([]);
  });

  it("a client that passes nextCursor on walks over the log and sees each ending once", async () => {
    const { h, id, sleeps } = longLog([5, 40, 41]);
    const seen: number[] = [];
    let cursor = 0;
    for (let i = 0; i < 10; i++) {
      const r = await collectEvents(h.client, principal(), {
        sessionId: id,
        after: cursor,
        types: ["turn.completed", "turn.failed"],
      });
      seen.push(...r.events.map((e) => e.seq));
      if (r.events.length === 0 && r.nextCursor === cursor) {
        break;
      }
      cursor = r.nextCursor;
    }
    expect(seen).toEqual([5, 40, 41]);
    expect(sleeps).toEqual(Array(20).fill(1000));
  });

  it("passes on the cursor an empty answer moved (the poll's bound), instead of the one it sent", async () => {
    const client = {
      getEvents: async () => ({ events: [], nextCursor: 272, turnStatus: "running" }),
      listPermissions: async () => ({ permissions: [] }),
    };
    const r = await collectEvents(client as never, principal(), {
      sessionId: "s1",
      after: 0,
      types: ["turn.completed"],
    });
    expect(r).toMatchObject({ events: [], nextCursor: 272 });
  });
});
