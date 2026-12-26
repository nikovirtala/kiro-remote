/**
 * GET /v1/sessions/{id}/events?types= over a log longer than one DynamoDB page (1 MB), issue
 * n76qs6m8. The fake table cuts a Query at 1 MB like DynamoDB.
 */

import { describe, expect, test } from "vitest";
import type { HttpRequest } from "../src/http.ts";
import { route } from "../src/router.ts";
import { authHeader, buildHarness, mintToken } from "./helpers.ts";

const FILLER = "x".repeat(30_000);

interface Page {
  events: Array<{ seq: number; type: string }>;
  nextCursor: number;
  turnStatus: string | null;
  held?: true;
}

describe("GET /v1/sessions/{id}/events with types, over a log longer than 1 MB", () => {
  test("gives the turn's end beyond the first page, and the walk gives each ending once", async () => {
    const h = buildHarness({ sleep: async () => {} });
    h.seedSession({ id: "s1", status: "running" });
    for (let seq = 1; seq <= 90; seq++) {
      await h.repo.appendEvent("s1", {
        turnId: "t1",
        ts: "2026-01-01T00:00:00.000Z",
        type: seq === 41 || seq === 90 ? "turn.completed" : "message.chunk",
        rawType: "x",
        replay: false,
        payload: { type: "x", content: { type: "text", text: FILLER } },
      });
    }
    const get = async (query: Record<string, string>): Promise<Page> => {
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
    };

    // After 0 the first 1 MB holds no ending: the answer used to be empty with the cursor at 0.
    const first = await get({ after: "0", wait: "0", types: "turn.completed,turn.failed" });
    expect(first.events.map((e) => e.seq)).toEqual([41]);
    expect(first.nextCursor).toBe(41);

    const seen: number[] = [];
    let cursor = 0;
    for (let i = 0; i < 10; i++) {
      const page = await get({
        after: String(cursor),
        wait: "0",
        types: "turn.completed,turn.failed",
      });
      seen.push(...page.events.map((e) => e.seq));
      if (page.events.length === 0 && page.nextCursor === cursor) {
        break;
      }
      cursor = page.nextCursor;
    }
    expect(seen).toEqual([41, 90]);
  });
});
