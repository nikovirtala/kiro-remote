/**
 * The claim of actions/types.ts: the page's types satisfy the types the rules work on. It is held
 * by the compiler (`pnpm build` checks this folder), so a field that core sends and the page drops
 * fails the build here and not in a click that looks done when nothing happened.
 */

import { describe, expect, it } from "vitest";
import type { ActivityFacts, ActivityQueued, ActivityTurn, RecordFacts } from "./actions/types.ts";
import type { Queued, SessionRecord, Turn, ViewActivity } from "./wire.ts";
import { decodeSession } from "./wire.ts";

// Each assignment is the test: it compiles only when the page's value is a rules' value.
export const activityIsFacts = (v: ViewActivity): ActivityFacts => v;
export const recordIsFacts = (v: SessionRecord): RecordFacts => v;
export const turnIsFacts = (v: Turn): ActivityTurn => v;
export const queuedIsFacts = (v: Queued): ActivityQueued => v;

describe("the page's types satisfy the rules' types", () => {
  it("a record keeps the `pr` that core sends for a link and a wait", () => {
    const record = decodeSession({
      session: {
        id: "S1",
        links: [{ pr: "me/tool#7", repo: "me/tool", number: 7, prState: "open" }],
        waits: [{ pr: "me/other#2", repo: "me/other", number: 2 }],
      },
    });
    const facts: RecordFacts | undefined = record;
    expect(facts?.links?.map((l) => l.pr)).toEqual(["me/tool#7"]);
    expect(facts?.waits?.map((l) => l.pr)).toEqual(["me/other#2"]);
  });
});
