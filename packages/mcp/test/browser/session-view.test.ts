/**
 * The whole view in basic-host, the reference host of ext-apps, against the real server: the
 * factory of `kiro-remote mcp`, with its 21 tools and its page, over the real core service on
 * memory (real-server.ts). Only the store is a fake. The host lists the tools,
 * `kiro_show_sessions` opens the page it names, and the page follows the session through
 * `kiro_view_activity`. basic-host speaks the 2025 protocol, so it is served the stdio server's
 * factory and not `/mcp`, which cannot see that such a host declared MCP Apps (real-server.ts).
 *
 * It runs when basic-host is built and Playwright has a Chromium, and is skipped, with the
 * reason, when not (docs/testing.md). With KIRO_REMOTE_SCREENSHOTS=<folder> it also writes a
 * screenshot of the card. Real time: the page reads every 3 seconds while a turn runs.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect as pw } from "@playwright/test";
import { type Browser, type BrowserContext, chromium } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { chunk, toolCall, toolUpdate } from "../view-world.ts";
import { open, type RunningHost, settled, startBasicHost, whyNotHere } from "./basic-host.ts";
import { type RealServer, startRealServer } from "./real-server.ts";

const reason = await whyNotHere();
if (reason) {
  console.warn(`The browser test of the whole view is skipped: ${reason}`);
}
const SHOTS = process.env.KIRO_REMOTE_SCREENSHOTS;

let server: RealServer;
let host: RunningHost;
let browser: Browser;
const opened: BrowserContext[] = [];

async function newPage() {
  const context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
  opened.push(context);
  return { page: await context.newPage(), context };
}

const reads = (id: string, tool = "kiro_view_activity") =>
  server.calls.filter((c) => c.tool === tool && c.args?.sessionId === id);

describe.skipIf(reason !== undefined)("the view in basic-host, against the real server", () => {
  beforeAll(async () => {
    // The login may read and write: a follow-up needs `sessions:write` (a login that may only read is refused, below).
    server = await startRealServer({ scopes: ["sessions:read", "sessions:write"] });
    host = await startBasicHost(server.url);
    browser = await chromium.launch();
  }, 60_000);

  afterEach(async () => {
    await Promise.all(opened.splice(0).map((c) => c.close().catch(() => undefined)));
  });

  afterAll(async () => {
    await browser?.close();
    await host?.stop();
    await server?.close();
  });

  it("lists the 21 tools to a host that declares MCP Apps", async () => {
    const { page, context } = await newPage();
    await page.goto(host.url);
    await pw(page.locator("select").last()).toContainText("kiro_show_sessions");
    expect(server.listed).toHaveLength(21);
    expect(server.listed.slice(19)).toEqual(["kiro_show_sessions", "kiro_view_activity"]);
    await context.close();
  }, 30_000);

  it("opens a session, follows a turn that runs, and shows how it ended", async () => {
    const w = server.world;
    w.session("run", { title: "Fix the parser", status: "running", activeTurnId: "T1" });
    await w.turn("run", "T1", "running", {
      prompt: "Fix the parser so that it accepts trailing commas",
    });
    await w.event("run", toolCall("T1", "a", "Fetch notes"));
    await w.event("run", toolUpdate("T1", "a", "completed"));
    await w.event("run", toolCall("T1", "b", "Run Command", "npm test -- --run parser"));

    const { page, context } = await newPage();
    const view = await open(page, host.url, { sessionId: "run" });
    await expect
      .poll(() => view.locator("#title").textContent(), { timeout: 15_000 })
      .toBe("Fix the parser");
    await pw(view.locator("#status")).toHaveText("Running");
    await pw(view.locator(".turn .asked")).toContainText("trailing commas");
    await pw(view.locator(".row.step")).toHaveCount(2);
    await pw(view.locator(".cmd:not([hidden])").first()).toHaveText("npm test -- --run parser");
    await pw(view.locator(".live")).toHaveText("Running");
    if (SHOTS) {
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: join(SHOTS, "view-running.png") });
    }

    // A step and a text arrive while the card reads, with no call from the model.
    await w.event("run", toolUpdate("T1", "b", "completed"));
    await w.event("run", toolCall("T1", "c", "Edit file", "sed -i s/a/b/ parser.ts"));
    await w.event("run", chunk("T1", "Tests pass now. "));
    await w.event("run", chunk("T1", "Done."));
    await pw(view.getByText("Edit file")).toBeVisible({ timeout: 6_000 });
    await pw(view.locator(".row.step")).toHaveCount(3);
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
    if (SHOTS) {
      await page.screenshot({ path: join(SHOTS, "view-finished.png") });
    }

    // The host made every call, and the view called only the tools meant for it.
    const tools = new Set(server.calls.filter((c) => c.tool).map((c) => c.tool));
    expect(tools).toEqual(
      new Set(["kiro_show_sessions", "kiro_get_session", "kiro_view_activity"]),
    );
    expect(reads("run").length).toBeGreaterThanOrEqual(3);
    await context.close();
  }, 90_000);

  it("shows a session that is not found, for another login's and for a missing one, and reads no more", async () => {
    server.world.session("theirs", { createdBy: "user-2", title: "Not yours" });
    for (const id of ["theirs", "nobody"]) {
      const { page, context } = await newPage();
      const view = await open(page, host.url, { sessionId: id });
      await pw(view.locator("#title")).toHaveText("Session not found", { timeout: 15_000 });
      await pw(view.locator("#notice")).toContainText("cannot be found");
      expect(await page.content()).not.toContain("Not yours");
      if (SHOTS && id === "theirs") {
        await page.screenshot({ path: join(SHOTS, "view-not-found.png") });
      }
      const n = reads(id).length;
      await new Promise((r) => setTimeout(r, 4_000));
      expect(reads(id).length).toBe(n);
      await context.close();
    }
  }, 60_000);
  it("opens without a session, lists the caller's sessions from the real service, opens one and goes back", async () => {
    const w = server.world;
    w.session("l-run", { title: "Follow the build", status: "running", activeTurnId: "T1" });
    await w.turn("l-run", "T1", "running", { prompt: "Run the build" });
    await w.event("l-run", toolCall("T1", "a", "Run Command", "npm run build"));
    w.session("l-idle", { title: "Update the changelog", status: "idle" });
    w.session("l-gone", { title: "Already deleted", status: "deleted" });
    w.session("l-other", { createdBy: "user-2", title: "Somebody else's" });

    const { page, context } = await newPage();
    const view = await open(page, host.url, {});
    await pw(view.locator("#title")).toHaveText("Kiro sessions", { timeout: 15_000 });
    const open1 = view.getByRole("button", { name: /^Open session Follow the build\. Running/ });
    await pw(open1).toHaveCount(1);
    await pw(view.getByRole("button", { name: /^Open session Update the changelog/ })).toHaveCount(
      1,
    );
    // Not another login's session, and not a deleted one.
    await pw(view.getByText("Somebody else's")).toHaveCount(0);
    await pw(view.getByText("Already deleted")).toHaveCount(0);
    if (SHOTS) {
      await page.screenshot({ path: join(SHOTS, "view-list.png") });
    }

    await open1.click();
    await pw(view.locator("#title")).toHaveText("Follow the build", { timeout: 10_000 });
    await pw(view.locator(".row.step")).toHaveCount(1, { timeout: 10_000 });
    await pw(view.locator("#back")).toBeVisible();
    await view.locator("#back").click();
    await pw(view.locator("#sessions")).toBeVisible();
    await pw(view.locator("#title")).toHaveText("Kiro sessions");
    await context.close();
  }, 60_000);

  it("sends a follow-up from the card to the real server: the text arrives byte for byte, and the card shows it once", async () => {
    const w = server.world;
    w.session("fu-real", { title: "Answer here", status: "running", activeTurnId: "T1" });
    await w.turn("fu-real", "T1", "running", { prompt: "Fix the parser" });
    const { page, context } = await newPage();
    const view = await open(page, host.url, { sessionId: "fu-real" });
    await pw(view.locator("#compose-send")).toHaveText("Send after the running turn", {
      timeout: 15_000,
    });
    await settled(page, view);
    const text = `   He said "stop" and 'go' \u{1F600}  \n<b>second</b> line   `;
    await view.locator("#compose-text").fill(text);
    await view.locator("#compose-send").click();
    await pw(view.locator(".follow .fu-words")).toHaveText(
      "Sent. The text is kept here until its turn starts.",
      { timeout: 10_000 },
    );
    const sent = server.calls.filter((c) => c.tool === "kiro_send_prompt");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.args).toMatchObject({ sessionId: "fu-real", prompt: text, whenBusy: "queue" });
    const stored = await w.repo.listQueuedPrompts("fu-real");
    expect(stored).toHaveLength(1);
    expect(stored[0]?.prompt).toBe(text);
    // The card lists the running turn and the follow-up, which is the queue's entry and not a second one.
    await pw(view.locator(".turn")).toHaveCount(2);
    await pw(view.locator(".turn").nth(1).locator(".ending")).toHaveText("Waiting in the queue");
    await context.close();
  }, 60_000);

  it("a session that is deleted before the follow-up runs shows it as not run, with its text", async () => {
    const w = server.world;
    w.session("fu-gone", { title: "Gone soon", status: "running", activeTurnId: "T1" });
    await w.turn("fu-gone", "T1", "running", { prompt: "Work" });
    const { page, context } = await newPage();
    const view = await open(page, host.url, { sessionId: "fu-gone" });
    await pw(view.locator("#compose")).toBeVisible({ timeout: 15_000 });
    await settled(page, view);
    await view.locator("#compose-text").fill("one more thing");
    await view.locator("#compose-send").click();
    await pw(view.locator(".follow .fu-words")).toContainText("Sent.", { timeout: 10_000 });
    w.patch("fu-gone", { status: "deleted" });
    await pw(view.locator(".follow .fu-words")).toHaveText("Did not run: the session was deleted", {
      timeout: 10_000,
    });
    await pw(view.locator(".follow .fu-text")).toHaveText("one more thing");
    await context.close();
  }, 60_000);
});
