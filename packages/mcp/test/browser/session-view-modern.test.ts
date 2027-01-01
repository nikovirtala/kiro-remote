/**
 * The card against the real server in the 2026-07-28 protocol: the card host (card-host.ts) connects
 * in the modern era to the `/mcp` handler as the API serves it (real-server.ts, `era: "modern"`),
 * over the real core service on memory. Only the store is a fake. The host is listed the 21 tools,
 * `kiro_show_sessions` opens the page it names, and the page follows a turn to its end through
 * `kiro_view_activity`. session-view.test.ts does the same in the 2025 protocol.
 *
 * It runs when the Inspector is installed and Playwright has a Chromium, and is skipped, with the
 * reason, when not (docs/testing.md). Real time: the page reads every 3 seconds while a turn runs.
 */

import { expect as pw } from "@playwright/test";
import type { BrowserContext } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { chunk, toolCall, toolUpdate } from "../view-world.ts";
import { type CardHost, startCardHost, whyNotHere } from "./card-host.ts";
import { type RealServer, startRealServer } from "./real-server.ts";

const reason = whyNotHere();
if (reason) {
  console.warn(`The browser test of the view in the 2026-07-28 protocol is skipped: ${reason}`);
}

let server: RealServer;
let host: CardHost;
const opened: BrowserContext[] = [];

describe.skipIf(reason !== undefined)("the view against the real server, in 2026-07-28", () => {
  beforeAll(async () => {
    server = await startRealServer({ scopes: ["sessions:read"], era: "modern" });
    host = await startCardHost(server.url, "modern");
  }, 60_000);

  afterEach(async () => {
    await Promise.all(opened.splice(0).map((c) => c.close().catch(() => undefined)));
  });

  afterAll(async () => {
    await host?.stop();
    await server?.close();
  });

  it("is listed the 21 tools, opens a session, follows a turn that runs, and shows how it ended", async () => {
    const w = server.world;
    w.session("run", { title: "Fix the parser", status: "running", activeTurnId: "T1" });
    await w.turn("run", "T1", "running", {
      prompt: "Fix the parser so that it accepts trailing commas",
    });
    await w.event("run", toolCall("T1", "a", "Fetch notes"));
    await w.event("run", toolUpdate("T1", "a", "completed"));

    const card = await host.newCard();
    opened.push(card.context);
    const view = await card.open({ sessionId: "run" });
    expect(server.listed).toHaveLength(21);
    expect(server.listed.slice(19)).toEqual(["kiro_show_sessions", "kiro_view_activity"]);
    await pw(view.locator("#title")).toHaveText("Fix the parser", { timeout: 15_000 });
    await pw(view.locator("#status")).toHaveText("Running");
    await pw(view.locator(".turn .asked")).toContainText("trailing commas");
    await pw(view.locator(".row.step")).toHaveCount(1);
    await pw(view.locator(".live")).toHaveText("Kiro is working");

    // A step and a text arrive while the card reads, with no call from the model.
    await w.event("run", toolCall("T1", "b", "Run Command", "npm test -- --run parser"));
    await w.event("run", toolUpdate("T1", "b", "completed"));
    await w.event("run", chunk("T1", "Tests pass now. "));
    await w.event("run", chunk("T1", "Done."));
    await pw(view.getByText("Run Command")).toBeVisible({ timeout: 6_000 });
    await pw(view.locator(".row.step")).toHaveCount(2);
    await pw(view.locator(".row.said .text")).toHaveText("Tests pass now. Done.", {
      timeout: 6_000,
    });

    // The turn ends: the card says how, the session is idle, and the live mark goes.
    await w.turn("run", "T1", "completed", {
      prompt: "Fix the parser so that it accepts trailing commas",
    });
    w.patch("run", { status: "idle", activeTurnId: null });
    await pw(view.locator(".ending")).toContainText("Finished (", { timeout: 8_000 });
    await pw(view.locator("#status")).toHaveText("Idle");
    await pw(view.locator(".live")).toBeHidden();

    // The host made every call, and the card called only the tools meant for it.
    const tools = new Set(server.calls.map((c) => c.tool));
    expect(tools).toEqual(
      new Set([
        "kiro_show_sessions",
        "kiro_capabilities",
        "kiro_get_session",
        "kiro_view_activity",
      ]),
    );
    expect(
      server.calls.filter((c) => c.tool === "kiro_view_activity" && c.args?.sessionId === "run")
        .length,
    ).toBeGreaterThanOrEqual(3);
  }, 90_000);
});
