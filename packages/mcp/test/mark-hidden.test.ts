/**
 * `deleteRequestedAt` and `lastTurnId` are not shown to clients in this version (issue z3gtkdsy,
 * ADR tdqj4fjt). A session that holds both is read and changed through the tools that answer with
 * the session or what it holds, and through the activity read of the session view; no answer, in
 * `structuredContent` or in the text block, carries either name or either value. Task 1.4 adds
 * `deleting` on purpose, and changes this test then.
 */

import { describe, expect, it } from "vitest";
import { callTool } from "../src/server.ts";
import { buildInProcess } from "./helpers.ts";
import { P } from "./tasks-fixtures.ts";

const MARK = "2026-12-26T09:00:00.123Z";
const LAST_TURN = "t-last-turn-0001";

const CALLS: Array<[string, Record<string, unknown>]> = [
  ["kiro_list_sessions", {}],
  ["kiro_get_session", { sessionId: "s1" }],
  ["kiro_wait_for_events", { sessionId: "s1", after: 0 }],
  ["kiro_get_transcript", { sessionId: "s1" }],
  ["kiro_list_permissions", { sessionId: "s1" }],
  ["kiro_list_events", {}],
  ["kiro_send_prompt", { sessionId: "s2", prompt: "go on", whenBusy: "queue" }],
  ["kiro_set_config", { sessionId: "s2", model: "m1" }],
  ["kiro_cancel_turn", { sessionId: "s1" }],
  ["kiro_delete_session", { sessionId: "s2" }],
];

function marked() {
  const h = buildInProcess({ ids: ["turn-1", "cmd-1", "cmd-2", "cmd-3"] });
  h.seedSession({
    id: "s1",
    status: "running",
    activeTurnId: "t1",
    eventSeq: 1,
    deleteRequestedAt: MARK,
    lastTurnId: LAST_TURN,
  });
  h.seedSession({ id: "s2", status: "idle", deleteRequestedAt: MARK, lastTurnId: LAST_TURN });
  h.seedEvent("s1", 1, { turnId: "t1", payload: { content: { type: "text", text: "hi" } } });
  return h;
}

describe("what the tools show of a marked session", () => {
  it.each(CALLS)("%s answers neither field", async (name, args) => {
    const h = marked();

    const outcome = await callTool(h.client, P, name, args);

    expect(outcome.isError, `${name}: ${outcome.content[0]?.text}`).toBeUndefined();
    const wire = JSON.stringify(outcome);
    expect(wire).not.toMatch(/deleteRequestedAt|lastTurnId/);
    expect(wire).not.toContain(MARK);
    expect(wire).not.toContain(LAST_TURN);
  });

  it("the session's own answer holds the fields it always did, and `deleting` is not one of them", async () => {
    const h = marked();

    const outcome = await callTool(h.client, P, "kiro_get_session", { sessionId: "s1" });

    const { session } = outcome.structuredContent as { session: Record<string, unknown> };
    expect(session).toMatchObject({ id: "s1", status: "running" });
    expect(Object.keys(session)).not.toContain("deleting");
  });

  it("the activity read of the view neither shows the fields nor says deleting", async () => {
    const h = marked();

    const activity = await h.client.getActivity(P, "s1", {});

    const wire = JSON.stringify(activity);
    expect(wire).not.toMatch(/deleteRequestedAt|lastTurnId/);
    expect(wire).not.toContain(MARK);
    expect(wire).not.toContain(LAST_TURN);
    // Nothing writes the mark yet, and a marked session is not reported as being deleted before 1.4.
    expect(activity.session).toEqual({ status: "running", deleting: false });
  });
});
