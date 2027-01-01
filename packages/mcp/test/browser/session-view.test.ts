/**
 * The whole view in the plain host (the MCP Inspector as it is published, card-host.ts with
 * `plain: true`) against the real server: the `/mcp` handler as the API serves it, with its 21
 * tools and its page, over the real core service on memory (real-server.ts). Only the store is a
 * fake. The host lists the tools, `kiro_show_sessions` opens the page it names, and the page
 * follows the session through `kiro_view_activity`, in the 2026-07-28 protocol.
 *
 * It runs when the Inspector is installed and Playwright has a Chromium, and is skipped, with the
 * reason, when not (docs/testing.md). With KIRO_REMOTE_SCREENSHOTS=<folder> it also writes a
 * screenshot of the card. Real time: the page reads every 3 seconds while a turn runs.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect as pw } from "@playwright/test";
import type { BrowserContext } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { chunk, toolCall, toolUpdate } from "../view-world.ts";
import { type Card, type CardHost, startCardHost, whyNotHere } from "./card-host.ts";
import { type RealServer, startRealServer } from "./real-server.ts";

const reason = whyNotHere();
if (reason) {
  console.warn(`The browser test of the whole view is skipped: ${reason}`);
}
const SHOTS = process.env.KIRO_REMOTE_SCREENSHOTS;

let server: RealServer;
let host: CardHost;
const opened: BrowserContext[] = [];

/** A card in the plain host (the Inspector as it is published), for a session or the list. */
async function newPage() {
  const card: Card = await host.newCard({ plain: true });
  opened.push(card.context);
  return { card, page: card.page, context: card.context };
}

const reads = (id: string, tool = "kiro_view_activity") =>
  server.calls.filter((c) => c.tool === tool && c.args?.sessionId === id);

describe.skipIf(reason !== undefined)("the view in the plain host, against the real server", () => {
  beforeAll(async () => {
    // The login may read and write: a follow-up needs `sessions:write` (a login that may only read is refused, below).
    // The deployment has the GitHub feature and deletes a session after its post-merge turn, so
    // that the card offers pull requests and the record says closesOnMerge.
    server = await startRealServer({
      scopes: ["sessions:read", "sessions:write"],
      github: { autoClose: "after_turn" },
      era: "modern",
    });
    host = await startCardHost(server.url, "modern");
  }, 60_000);

  afterEach(async () => {
    await Promise.all(opened.splice(0).map((c) => c.close().catch(() => undefined)));
  });

  afterAll(async () => {
    await host?.stop();
    await server?.close();
  });

  it("lists the 21 tools to a host that opens the card", async () => {
    server.world.session("tools", { title: "Tools", status: "idle" });
    const { card, context } = await newPage();
    const view = await card.open({ sessionId: "tools" });
    await pw(view.locator("#title")).toHaveText("Tools", { timeout: 15_000 });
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

    const { card, page, context } = await newPage();
    const view = await card.open({ sessionId: "run" });
    await expect
      .poll(() => view.locator("#title").textContent(), { timeout: 15_000 })
      .toBe("Fix the parser");
    await pw(view.locator("#status")).toHaveText("Running");
    await pw(view.locator(".turn .asked")).toContainText("trailing commas");
    await pw(view.locator(".row.step")).toHaveCount(2);
    await pw(view.locator(".cmd:not([hidden])").first()).toHaveText("npm test -- --run parser");
    await pw(view.locator(".live")).toHaveText("Kiro is working");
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
      new Set([
        "kiro_show_sessions",
        "kiro_capabilities",
        "kiro_get_session",
        "kiro_view_activity",
      ]),
    );
    expect(reads("run").length).toBeGreaterThanOrEqual(3);
    await context.close();
  }, 90_000);

  it("shows a session that is not found, for another login's and for a missing one, and reads no more", async () => {
    server.world.session("theirs", { createdBy: "user-2", title: "Not yours" });
    for (const id of ["theirs", "nobody"]) {
      const { card, page, context } = await newPage();
      const view = await card.open({ sessionId: id });
      await pw(view.locator("#title")).toHaveText("Session not found", { timeout: 15_000 });
      await pw(view.locator("#notice")).toContainText("cannot be found");
      // Neither the host's page nor the card's own holds the other login's title.
      expect(await page.content()).not.toContain("Not yours");
      expect(await view.locator("html").innerHTML()).not.toContain("Not yours");
      if (SHOTS && id === "theirs") {
        await page.screenshot({ path: join(SHOTS, "view-not-found.png") });
      }
      const n = reads(id).length;
      await new Promise((r) => setTimeout(r, 4_000));
      expect(reads(id).length).toBe(n);
      await context.close();
    }
  }, 60_000);
  it("names the session from the server's 'not found' in a host that hands the card the result and not the arguments", async () => {
    // A host that sends no `tool-input` (the script keeps it from the card, as the Inspector's
    // autoOpen does): the card has only the failed result, and must not take it for a call without
    // a session and list the sessions. The owner is told why for the two deletes (core, notFoundWhy).
    const w = server.world;
    w.session("gone-ext", { status: "deleted", deletedReason: "external", title: "Gone" });
    w.session("gone-unc", { status: "deleted", deletedReason: "unconfirmed", title: "Gone" });
    for (const [id, check] of [
      ["nobody", { title: "Session not found", notice: "cannot be found" }],
      ["gone-ext", { title: null, notice: "This session was deleted." }],
      ["gone-unc", { title: null, notice: "It may still exist in Kiro Web." }],
    ] as const) {
      const made = await host.newCard({ sendsNoInput: true });
      opened.push(made.context);
      const lists = server.calls.filter((c) => c.tool === "kiro_list_sessions").length;
      const view = await made.open({ sessionId: id });
      await pw(view.locator("#notice")).toContainText(check.notice, { timeout: 15_000 });
      if (check.title) {
        await pw(view.locator("#title")).toHaveText(check.title);
      }
      await pw(view.locator("#title")).not.toHaveText("Kiro sessions");
      await pw(view.locator("#sessions")).toBeHidden();
      expect(server.calls.filter((c) => c.tool === "kiro_list_sessions").length, id).toBe(lists);
      expect(reads(id).length, id).toBeGreaterThanOrEqual(1);
      await made.context.close();
    }
  }, 90_000);

  it("opens without a session, lists the caller's sessions from the real service, opens one and goes back", async () => {
    const w = server.world;
    w.session("l-run", { title: "Follow the build", status: "running", activeTurnId: "T1" });
    await w.turn("l-run", "T1", "running", { prompt: "Run the build" });
    await w.event("l-run", toolCall("T1", "a", "Run Command", "npm run build"));
    w.session("l-idle", { title: "Update the changelog", status: "idle" });
    w.session("l-gone", { title: "Already deleted", status: "deleted" });
    w.session("l-other", { createdBy: "user-2", title: "Somebody else's" });

    const { card, page, context } = await newPage();
    const view = await card.open({});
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
    const { card, context } = await newPage();
    const view = await card.open({ sessionId: "fu-real" });
    await pw(view.locator("#compose-send")).toHaveText("Send after the running turn", {
      timeout: 15_000,
    });
    await card.settled();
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
    const { card, context } = await newPage();
    const view = await card.open({ sessionId: "fu-gone" });
    await pw(view.locator("#compose")).toBeVisible({ timeout: 15_000 });
    await card.settled();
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

  it("links, unlinks, waits for and stops waiting for a pull request on the real server, which the record then shows", async () => {
    const w = server.world;
    w.session("pr-real", { title: "Pull requests", status: "idle", repos: ["me/tool"] });
    const { card, context } = await newPage();
    const view = await card.open({ sessionId: "pr-real" });
    await pw(view.locator("#pr-panel")).toBeVisible({ timeout: 15_000 });
    await card.settled();
    // The rows that the record has now: a row that leaves it stays, in grey, with no button.
    const items = view.locator("#pulls .pull:not(.gone)");
    await view.locator("#pr-summary").click();

    // Link, as an address with another case: the server stores it as owner/repo#n.
    await view.locator("#pr-field").fill("https://github.com/Me/Tool/pull/7");
    await view.locator("#pr-link").click();
    await pw(items).toHaveCount(1, { timeout: 10_000 });
    await pw(items.first()).toContainText("Linked me/tool#7");
    await pw(items.first().locator("a")).toHaveAttribute(
      "href",
      "https://github.com/me/tool/pull/7",
    );
    expect((await w.repo.queryLinks("pr-real")).map((l) => l.pr)).toEqual(["me/tool#7"]);
    // A linked pull request that is open or not known yet: its merge deletes the session.
    await pw(view.locator("#pr-closes")).toHaveText(
      "This session is expected to be deleted when its last open linked pull request merges.",
      { timeout: 10_000 },
    );
    await pw(view.locator("#pr-field")).toHaveValue("");

    // The same pull request as owner/repo#n is already linked.
    await view.locator("#pr-field").fill("me/tool#7");
    await pw(view.locator("#pr-hint")).toHaveText("Already linked.");

    // Wait, for a pull request of another repository that is allowed.
    await view.locator("#pr-field").fill("me/other#8");
    await view.locator("#pr-wait").click();
    await pw(items).toHaveCount(2, { timeout: 10_000 });
    await pw(items.nth(1)).toContainText("Waiting for me/other#8");

    // A repository that the session does not have, in plain words; the server's add nothing to them.
    await view.locator("#pr-field").fill("someone/else#3");
    await view.locator("#pr-link").click();
    await pw(view.locator("#pr-place-words")).toHaveText(
      "Not linked someone/else#3: this session doesn't work in someone/else, or it isn't allowed here.",
      { timeout: 10_000 },
    );
    await pw(view.locator("#prs")).not.toContainText("The server said");
    await view.locator("#pr-place").getByRole("button", { name: "Dismiss" }).click();

    // Unlink and stop: both go from the record, and the line about the merge goes with the link.
    await view.getByRole("button", { name: "Unlink me/tool#7" }).click();
    await pw(items).toHaveCount(1, { timeout: 10_000 });
    await pw(view.locator("#pr-closes")).toBeHidden();
    await view.getByRole("button", { name: "Stop waiting for me/other#8" }).click();
    await pw(items).toHaveCount(0, { timeout: 10_000 });
    expect(await w.repo.queryLinks("pr-real")).toEqual([]);

    // One call for each click, with a key of its own.
    const tools = [
      "kiro_link_pull_request",
      "kiro_wait_for_pull_request",
      "kiro_unlink_pull_request",
      "kiro_stop_waiting_for_pull_request",
    ];
    const made = server.calls.filter((c) => tools.includes(String(c.tool)));
    expect(made.map((c) => c.tool)).toEqual([
      "kiro_link_pull_request",
      "kiro_wait_for_pull_request",
      "kiro_link_pull_request",
      "kiro_unlink_pull_request",
      "kiro_stop_waiting_for_pull_request",
    ]);
    expect(new Set(made.map((c) => c.args?.idempotencyKey)).size).toBe(5);
    expect(server.calls.filter((c) => c.tool === "kiro_capabilities")).toHaveLength(
      server.calls.filter((c) => c.tool === "kiro_show_sessions").length,
    );
    await context.close();
  }, 60_000);

  it("lists the same tools as before the card did pull requests", async () => {
    expect(server.listed).toEqual([
      "kiro_capabilities",
      "kiro_list_models",
      "kiro_launch_session",
      "kiro_list_sessions",
      "kiro_adopt_session",
      "kiro_get_session",
      "kiro_send_prompt",
      "kiro_wait_for_events",
      "kiro_get_transcript",
      "kiro_list_permissions",
      "kiro_answer_permission",
      "kiro_set_config",
      "kiro_link_pull_request",
      "kiro_unlink_pull_request",
      "kiro_wait_for_pull_request",
      "kiro_stop_waiting_for_pull_request",
      "kiro_list_events",
      "kiro_cancel_turn",
      "kiro_delete_session",
      "kiro_show_sessions",
      "kiro_view_activity",
    ]);
  });
});

describe.skipIf(reason !== undefined)(
  "the view against the real server, for a login that may only read",
  () => {
    beforeAll(async () => {
      server = await startRealServer({
        scopes: ["sessions:read"],
        github: { autoClose: "off" },
        era: "modern",
      });
      host = await startCardHost(server.url, "modern");
    }, 60_000);

    afterEach(async () => {
      await Promise.all(opened.splice(0).map((c) => c.close().catch(() => undefined)));
    });

    afterAll(async () => {
      await host?.stop();
      await server?.close();
    });

    it("says that the login does not have the right to link, and the record is as it was", async () => {
      server.world.session("pr-ro", { title: "Read only", status: "idle", repos: ["me/tool"] });
      const { card, context } = await newPage();
      const view = await card.open({ sessionId: "pr-ro" });
      await pw(view.locator("#pr-panel")).toBeVisible({ timeout: 15_000 });
      await card.settled();
      await view.locator("#pr-summary").click();
      await view.locator("#pr-field").fill("me/tool#7");
      await view.locator("#pr-link").click();
      await pw(view.locator("#pr-place-words")).toHaveText(
        "Not linked me/tool#7: this login may only read.",
        { timeout: 10_000 },
      );
      await pw(view.locator("#prs")).not.toContainText("The server said");
      expect(await server.world.repo.queryLinks("pr-ro")).toEqual([]);
      await context.close();
    }, 40_000);

    it("says that the login may not send prompts, keeps the text, and makes no second call (q6khw73b)", async () => {
      const w = server.world;
      w.session("fu-ro", { title: "Read only", status: "running", activeTurnId: "T1" });
      await w.turn("fu-ro", "T1", "running", { prompt: "Fix the parser" });
      const { card, context } = await newPage();
      const view = await card.open({ sessionId: "fu-ro" });
      await pw(view.locator("#compose-send")).toHaveText("Send after the running turn", {
        timeout: 15_000,
      });
      await card.settled();
      await view.locator("#compose-text").fill("also update the changelog");
      await view.locator("#compose-send").click();
      // The server refuses with insufficient_scope, and the card says it in its own words.
      await pw(view.locator(".follow .fu-words")).toHaveText(
        "Not sent. This login may not send prompts.",
        { timeout: 10_000 },
      );
      await pw(view.locator(".follow .fu-text")).toHaveText("also update the changelog");
      await pw(view.locator(".follow button").filter({ hasText: "Send again" })).toBeVisible();
      // Two reads later, the one call is still the only one, and nothing waits in the queue.
      const readsBefore = reads("fu-ro").length;
      await expect
        .poll(() => reads("fu-ro").length, { timeout: 12_000 })
        .toBeGreaterThanOrEqual(readsBefore + 2);
      const sent = server.calls.filter((c) => c.tool === "kiro_send_prompt");
      expect(sent).toHaveLength(1);
      expect(sent[0]?.args).toMatchObject({
        sessionId: "fu-ro",
        prompt: "also update the changelog",
      });
      expect(await w.repo.listQueuedPrompts("fu-ro")).toEqual([]);
      await pw(view.locator(".follow .fu-words")).toHaveText(
        "Not sent. This login may not send prompts.",
      );
      await context.close();
    }, 60_000);
  },
);

describe.skipIf(reason !== undefined)(
  "the view for a client of the 2025 protocol, against the stdio server's factory",
  () => {
    // A client of 2025-11-25 that declares MCP Apps in `initialize` gets the card from the server
    // of `kiro-remote mcp` (stdio), and the 19 from `/mcp` (design section 5.2). The Inspector
    // speaks that era when its catalog says so, and declares MCP Apps itself.
    beforeAll(async () => {
      server = await startRealServer({ scopes: ["sessions:read"], era: "legacy" });
      host = await startCardHost(server.url, "legacy");
    }, 60_000);

    afterEach(async () => {
      await Promise.all(opened.splice(0).map((c) => c.close().catch(() => undefined)));
    });

    afterAll(async () => {
      await host?.stop();
      await server?.close();
    });

    it("is listed the 21 tools, opens a session and follows a turn to its end", async () => {
      const w = server.world;
      w.session("old", { title: "From 2025", status: "running", activeTurnId: "T1" });
      await w.turn("old", "T1", "running", { prompt: "Fix the parser" });
      await w.event("old", toolCall("T1", "a", "Fetch notes"));
      const { card, context } = await newPage();
      const view = await card.open({ sessionId: "old" });
      await pw(view.locator("#title")).toHaveText("From 2025", { timeout: 15_000 });
      expect(server.listed).toHaveLength(21);
      await pw(view.locator(".row.step")).toHaveCount(1);
      await w.event("old", chunk("T1", "Done."));
      await w.turn("old", "T1", "completed", { prompt: "Fix the parser" });
      w.patch("old", { status: "idle", activeTurnId: null });
      await pw(view.locator(".row.said .text")).toHaveText("Done.", { timeout: 8_000 });
      await pw(view.locator(".ending")).toContainText("Finished (", { timeout: 8_000 });
      await pw(view.locator("#status")).toHaveText("Idle");
      expect(reads("old").length).toBeGreaterThanOrEqual(2);
      await context.close();
    }, 60_000);
  },
);
