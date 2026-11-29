/** getSessionState: a session's status as its owner sees it, deleted included. */

import { describe, expect, it } from "vitest";
import { ForbiddenError, getSessionState, type Principal, type ServiceDeps } from "../src/index.ts";
import { memoryRepository, sessionItem } from "../src/testing/memory-ddb.ts";

const OWNER: Principal = { sub: "u1", clientId: "c", scopes: ["sessions:read"] };

async function setup() {
  const { repo, ddb } = await memoryRepository(() => Date.parse("2026-02-01T11:00:00.000Z"));
  ddb.put(sessionItem("S1", { createdBy: "u1", status: "idle" }));
  ddb.put(sessionItem("S2", { createdBy: "u1", status: "deleted" }));
  return { deps: { repo } as unknown as ServiceDeps };
}

describe("getSessionState", () => {
  it("answers the owner's session, with its status and when it last changed", async () => {
    const { deps } = await setup();
    expect(await getSessionState(deps, OWNER, "S1")).toEqual({
      id: "S1",
      status: "idle",
      updatedAt: expect.any(String),
    });
  });

  it("answers a deleted session too, which getSession hides", async () => {
    const { deps } = await setup();
    expect(await getSessionState(deps, OWNER, "S2")).toMatchObject({ status: "deleted" });
  });

  it("is null for a missing session and another user's alike", async () => {
    const { deps } = await setup();
    expect(await getSessionState(deps, OWNER, "nope")).toBeNull();
    expect(await getSessionState(deps, { ...OWNER, sub: "u2" }, "S1")).toBeNull();
  });

  it("needs sessions:read", async () => {
    const { deps } = await setup();
    await expect(
      getSessionState(deps, { ...OWNER, scopes: ["sessions:write"] }, "S1"),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });
});
