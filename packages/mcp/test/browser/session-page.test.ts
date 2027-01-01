/**
 * The page in the plain host (card-host.ts: the web client of the MCP Inspector as it is
 * published, full screen), against the fixture server. Real time: the page reads every 3 seconds
 * while a turn runs, and the scenarios wait for it.
 *
 * A test asks for the script that stands between the card and the host only when it is about a
 * frame of a given width (a title of 400 letters at 320 pixels, a phone, the screenshots at 390).
 * Every other test runs in the plain host.
 *
 * It runs when the Inspector is installed and Playwright has a Chromium, and is skipped, with the
 * reason, when not (docs/testing.md). With KIRO_REMOTE_SCREENSHOTS=<folder> it also writes the
 * screenshots of the pull request.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect as pw } from "@playwright/test";
import type { BrowserContext, FrameLocator, Page, Request } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type Card, type CardHost, startCardHost, whyNotHere } from "./card-host.ts";
import { type FixtureServer, startFixtureServer } from "./fixture-server.ts";
import type { ListedFixture } from "./fixture-world.ts";

const reason = whyNotHere();
if (reason) {
  console.warn(`The browser test of the sessions page is skipped: ${reason}`);
}
const SHOTS = process.env.KIRO_REMOTE_SCREENSHOTS;

let server: FixtureServer;
let host: CardHost;
/** Requests that the card itself made: none may leave it, the host makes the calls for it. */
const fromCard: string[] = [];
const opened: BrowserContext[] = [];
const githubOpened: string[] = [];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The card that a page belongs to, so that a helper can take the page the test already holds. */
const cards = new WeakMap<Page, Card>();
const cardOf = (page: Page): Card => cards.get(page) as Card;

/**
 * A card in the plain host (the Inspector as it is published, full screen), or, for a test that is
 * about a frame of a given width, in the host with the script that gives it that width.
 */
async function newPage(
  opts: {
    width?: number;
    height?: number;
    dark?: boolean;
    reduced?: boolean;
    touch?: boolean;
  } = {},
): Promise<{ page: Page; context: BrowserContext }> {
  const sized = opts.width !== undefined || opts.height !== undefined;
  const made = await host.newCard(sized ? opts : { plain: true, ...opts });
  const { context, page } = made;
  // A pull request opens in a new window: nothing is fetched from GitHub in a test.
  await context.route("https://github.com/**", (route) => {
    githubOpened.push(route.request().url());
    return route.abort();
  });
  opened.push(context);
  cards.set(page, made);
  page.on("request", (req: Request) => {
    const frame = req.frame();
    if (
      frame.parentFrame()?.parentFrame() &&
      !req.url().startsWith("data:") &&
      !req.url().startsWith("blob:")
    ) {
      fromCard.push(req.url());
    }
  });
  return { page, context };
}

const open = (page: Page, args: Record<string, unknown>): Promise<FrameLocator> =>
  cardOf(page).open(args);
const settled = (page: Page): Promise<void> => cardOf(page).settled();

const reads = (id: string, tools = ["kiro_view_activity", "kiro_get_session"]) =>
  server.calls.filter((c) => tools.includes(c.tool) && c.args.sessionId === id);

describe.skipIf(reason !== undefined)("the page in the plain host", () => {
  beforeAll(async () => {
    server = await startFixtureServer();
    host = await startCardHost(server.url, "modern");
  }, 60_000);

  // A test that fails must not leave its card reading.
  afterEach(async () => {
    await Promise.all(opened.splice(0).map((c) => c.close().catch(() => undefined)));
  });

  afterAll(async () => {
    await host?.stop();
    await server?.close();
  });

  it("opens on a running turn, adds its steps within 5 seconds, and shows how it ended", async () => {
    const w = server.world;
    w.add("run", {
      title: "Fix the parser",
      links: [{ repo: "me/tool", number: 7, prState: "open" }],
      waits: [{ repo: "me/tool", number: 8 }],
    });
    w.startTurn("run", "T1", "Fix the parser so that it accepts trailing commas");
    w.step("run", "T1", "a", { title: "Fetch notes" });
    w.step("run", "T1", "b", { command: "npm test -- --run parser", status: "in_progress" });
    const { page, context } = await newPage();
    const view = await open(page, { sessionId: "run" });
    await expect
      .poll(() => view.locator("#title").textContent(), { timeout: 15_000 })
      .toBe("Fix the parser");
    await pw(view.locator("#status")).toHaveText("Running");
    await pw(view.locator(".turn .who")).toHaveText("You");
    await pw(view.locator(".turn .asked")).toContainText("trailing commas");
    await pw(view.locator(".cmd:not([hidden])").first()).toHaveText("npm test -- --run parser");
    await pw(view.locator(".live")).toHaveText("Kiro is working");
    // The link is built from the record and the host opens it.
    const link = view.getByRole("link", { name: "me/tool#7" });
    await pw(link).toHaveAttribute("href", "https://github.com/me/tool/pull/7");
    await link.click();
    await expect
      .poll(() => githubOpened, { timeout: 5_000 })
      .toEqual(["https://github.com/me/tool/pull/7"]);

    // A step that is sent again changes in place, a new one and a text arrive within 5 seconds.
    w.step("run", "T1", "b", { command: "npm test -- --run parser", status: "completed" });
    w.step("run", "T1", "c", { title: "Edit file", command: "sed -i s/a/b/ parser.ts" });
    w.say("run", "T1", "Tests pass now. ");
    const t0 = Date.now();
    await pw(view.getByText("Edit file")).toBeVisible({ timeout: 5_000 });
    expect(Date.now() - t0).toBeLessThan(5_000);
    await pw(view.locator(".row.step")).toHaveCount(3);
    await pw(
      view
        .locator(".row.step")
        .filter({ hasText: "Run Command" })
        .locator('.mark[aria-label="completed"]'),
    ).toBeVisible();
    await pw(view.getByText("(completed)")).toHaveCount(0);
    w.say("run", "T1", "Done.");
    await pw(view.locator(".row.said .text")).toHaveText("Tests pass now. Done.", {
      timeout: 5_000,
    });

    // It ends: the card says how, the status changes, and the record is read again.
    const recordReads = reads("run", ["kiro_get_session"]).length;
    w.endTurn("run", "T1");
    await pw(view.locator(".ending")).toContainText("Finished (", { timeout: 6_000 });
    await pw(view.locator("#status")).toHaveText("Idle");
    await pw(view.locator(".live")).toBeHidden();
    expect(reads("run", ["kiro_get_session"]).length).toBeGreaterThan(recordReads);
    // At rest it reads every 30 seconds, not every 3.
    const n = reads("run", ["kiro_view_activity"]).length;
    await sleep(8_000);
    expect(reads("run", ["kiro_view_activity"]).length).toBe(n);
    await context.close();
  }, 90_000);

  it("reads nothing while the card is scrolled away, and at once when it is back", async () => {
    const w = server.world;
    w.add("away");
    w.startTurn("away", "T1", "Keep going");
    w.step("away", "T1", "a");
    const { page, context } = await newPage();
    const view = await open(page, { sessionId: "away" });
    await pw(view.locator(".row.step")).toHaveCount(1, { timeout: 15_000 });
    await expect
      .poll(() => reads("away", ["kiro_view_activity"]).length, { timeout: 10_000 })
      .toBeGreaterThanOrEqual(2);

    // Put a tall block above the card and scroll to the bottom of it.
    await page.evaluate(() => {
      const spacer = document.createElement("div");
      spacer.style.height = "4000px";
      document.body.prepend(spacer);
      window.scrollTo(0, 0);
    });
    await sleep(1_500);
    const before = reads("away").length;
    await sleep(10_000);
    const during = reads("away").length - before;
    console.log(
      `calls that arrived while the card was scrolled away for 10 s, with a turn running: ${during}`,
    );
    expect(during).toBe(0);

    await page.evaluate(() => window.scrollTo(0, 4000));
    // Back on screen it reads both at once, one after the other: wait for the two, not the first.
    await expect
      .poll(
        () =>
          new Set(
            reads("away")
              .slice(before)
              .map((c) => c.tool),
          ),
        { timeout: 5_000 },
      )
      .toEqual(new Set(["kiro_view_activity", "kiro_get_session"]));
    await context.close();
  }, 60_000);

  it("shows a turn that GitHub started and ended between two reads", async () => {
    const w = server.world;
    w.add("gh", { title: "Review me" });
    w.startTurn("gh", "T1", "First task");
    w.endTurn("gh", "T1");
    const { page, context } = await newPage();
    const view = await open(page, { sessionId: "gh" });
    await pw(view.locator(".turn")).toHaveCount(1, { timeout: 15_000 });
    await pw(view.locator(".who.github")).toHaveCount(0);
    w.startTurn("gh", "T2", "A review asked for changes", "github");
    w.step("gh", "T2", "r1", { title: "Read review", command: "gh api reviews" });
    w.say("gh", "T2", "I addressed the comments.");
    w.endTurn("gh", "T2");
    const recordReads = reads("gh", ["kiro_get_session"]).length;
    await view.getByRole("button", { name: "Refresh" }).click();
    await pw(view.locator(".who.github")).toHaveText("GitHub woke this session", {
      timeout: 5_000,
    });
    await pw(view.locator(".turn").nth(1).locator(".ending")).toContainText("Finished");
    await pw(view.getByText("I addressed the comments.")).toBeVisible();
    expect(reads("gh", ["kiro_get_session"]).length).toBeGreaterThan(recordReads);
    await context.close();
  }, 60_000);

  it("reads as a conversation: a bubble at the end, a wake pill, prose, indented traces with named glyphs", async () => {
    const w = server.world;
    w.add("thread", { title: "Thread" });
    w.startTurn("thread", "T1", "Fix the parser");
    w.step("thread", "T1", "a", { title: "Fetch notes" });
    w.step("thread", "T1", "b", { title: "Run tests", command: "npm test", status: "failed" });
    w.step("thread", "T1", "c", { title: "Edit file", status: "in_progress" });
    w.say("thread", "T1", "I will fix it.");
    w.endTurn("thread", "T1");
    w.startTurn("thread", "T2", "A review asked for changes", "github");
    const { page, context } = await newPage({ width: 390, height: 1300 });
    const view = await open(page, { sessionId: "thread" });
    await pw(view.locator(".row.step")).toHaveCount(3, { timeout: 15_000 });
    // The names of the glyphs, and no words of status after the titles.
    const marks = view.locator(".row.step .mark");
    await pw(marks.nth(0)).toHaveAttribute("aria-label", "completed");
    await pw(marks.nth(1)).toHaveAttribute("aria-label", "failed");
    await pw(marks.nth(2)).toHaveAttribute("aria-label", "running");
    await pw(marks.nth(0)).toHaveAttribute("role", "img");
    await pw(view.locator(".row.step .what").nth(1)).toHaveText("Run tests");
    await pw(view.locator(".row.step svg")).toHaveCount(3);
    await pw(view.locator(".row.step svg").first()).toHaveAttribute("aria-hidden", "true");
    const body = await view.locator("#log").evaluate((log) => {
      const box = (sel: string, from: ParentNode = log) =>
        (from.querySelector(sel) as HTMLElement).getBoundingClientRect();
      const turns = [...log.querySelectorAll(".turn")];
      const first = turns[0] as HTMLElement;
      const bubble = box(".asked", first);
      const prose = box(".row.said .text", first);
      const step = box(".row.step .what", first);
      const logBox = log.getBoundingClientRect();
      const pill = turns[1]?.querySelector(".who.github") as HTMLElement;
      return {
        bubbleEnd: logBox.right - bubble.right,
        bubbleStart: bubble.left - logBox.left,
        bubbleWidth: bubble.width / logBox.width,
        proseStart: prose.left - logBox.left,
        stepStart: step.left - logBox.left,
        pill: pill.textContent,
        pillSvg: pill.querySelectorAll("svg").length,
        pillHeight: pill.getBoundingClientRect().height,
        personWho: getComputedStyle(first.querySelector(".who") as HTMLElement).position,
        bar: getComputedStyle(first.querySelector(".row.said") as HTMLElement).borderLeftWidth,
        cmdLines: getComputedStyle(first.querySelector(".cmd") as HTMLElement).webkitLineClamp,
      };
    });
    expect(body.bubbleEnd).toBeLessThan(16);
    expect(body.bubbleStart).toBeGreaterThan(20);
    expect(body.bubbleWidth).toBeLessThanOrEqual(0.86);
    expect(body.stepStart).toBeGreaterThan(body.proseStart + 10);
    expect(body.pill).toBe("GitHub woke this session");
    expect(body.pillSvg).toBe(1);
    expect(body.pillHeight).toBeLessThan(30);
    expect(body.personWho).toBe("absolute");
    expect(body.bar).toBe("0px");
    expect(body.cmdLines).toBe("2");

    // The pill's outline lights up while the box has the focus, and the box draws none of its own.
    const ring = () =>
      view.locator(".compose-pill").evaluate((pill) => {
        const pillStyle = getComputedStyle(pill);
        const text = getComputedStyle(pill.querySelector(".compose-text") as HTMLElement);
        return {
          outline: pillStyle.outlineStyle === "none" ? "none" : `${pillStyle.outlineWidth} solid`,
          edge: pillStyle.borderTopColor === pillStyle.outlineColor,
          inner: text.outlineStyle,
          radius: Number.parseFloat(pillStyle.borderTopLeftRadius),
        };
      });
    const rest = await ring();
    expect(rest.outline).toBe("none");
    expect(rest.edge).toBe(false);
    expect(rest.radius).toBeGreaterThanOrEqual(20);
    await view.locator("#compose-text").focus();
    const lit = await ring();
    expect(lit.outline).toBe("2px solid");
    expect(lit.edge).toBe(true);
    expect(lit.inner).toBe("none");
    await context.close();
  }, 60_000);

  it("shows a turn that failed, with its reason", async () => {
    const w = server.world;
    w.add("fail", { title: "No key" });
    w.startTurn("fail", "T1", "Review of me/tool#7", "github");
    w.endTurn("fail", "T1", "failed", "No Kiro key can be read for this login");
    const { page, context } = await newPage();
    const view = await open(page, { sessionId: "fail" });
    await pw(view.locator(".ending")).toHaveText(/Failed: No Kiro key can be read for this login/, {
      timeout: 15_000,
    });
    await pw(view.locator(".who.github")).toBeVisible();
    await context.close();
  }, 40_000);

  it("shows a turn that is recorded as running in a session that is idle as ended", async () => {
    const w = server.world;
    w.add("stale", { title: "Stale" });
    w.startTurn("stale", "T1", "Never finished");
    w.get("stale").status = "idle";
    const { page, context } = await newPage();
    const view = await open(page, { sessionId: "stale" });
    await pw(view.locator(".ending")).toHaveText("Ended. The result is not known.", {
      timeout: 15_000,
    });
    await context.close();
  }, 40_000);

  it("says that a session was deleted, with the title it was opened with, and reads no more", async () => {
    const w = server.world;
    w.add("gone", { title: "Fix the parser", showTitle: "Fix the parser" });
    w.startTurn("gone", "T1", "Work");
    w.step("gone", "T1", "a");
    const { page, context } = await newPage();
    const view = await open(page, { sessionId: "gone" });
    await pw(view.locator(".row.step")).toHaveCount(1, { timeout: 15_000 });
    w.remove("gone");
    await pw(view.locator("#notice")).toHaveText("This session was deleted.", { timeout: 6_000 });
    await pw(view.locator("#title")).toHaveText("Fix the parser");
    await pw(view.locator("#log")).toBeHidden();
    const n = reads("gone").length;
    await sleep(7_000);
    expect(reads("gone").length).toBe(n);

    // Opened on a deleted session: the title comes from the call that opened the card (SV-20).
    w.add("gone2", {
      title: "Not shown",
      showTitle: "Title from the opening call",
      status: "deleted",
    });
    const other = await newPage();
    const second = await open(other.page, { sessionId: "gone2" });
    await pw(second.locator("#title")).toHaveText("Title from the opening call", {
      timeout: 15_000,
    });
    await pw(second.locator("#notice")).toHaveText("This session was deleted.");
    await context.close();
  }, 60_000);

  it("says that a session cannot be found, and reads no more", async () => {
    server.world.add("theirs", { stranger: true });
    const { page, context } = await newPage();
    const view = await open(page, { sessionId: "theirs" });
    await pw(view.locator("#title")).toHaveText("Session not found", { timeout: 15_000 });
    await pw(view.locator("#notice")).toContainText("cannot be found");
    const n = reads("theirs").length;
    await sleep(5_000);
    expect(reads("theirs").length).toBe(n);
    await context.close();
  }, 40_000);

  it("shows a prompt that failed in the queue once, in its place, in words", async () => {
    const w = server.world;
    w.add("qfail", { title: "Queue" });
    w.startTurn("qfail", "T1", "Fix the parser");
    w.step("qfail", "T1", "a");
    w.queuePrompt("qfail", "P1", "Also update the changelog");
    w.failPrompt("qfail", "P1", "not_sent");
    const { page, context } = await newPage();
    const view = await open(page, { sessionId: "qfail" });
    // The turn that runs, and the prompt that did not run: two entries, and the prompt only once.
    await pw(view.locator(".turn")).toHaveCount(2, { timeout: 15_000 });
    const failed = view.locator(".turn", { hasText: "Also update the changelog" });
    await pw(failed).toHaveCount(1);
    await pw(failed.locator(".ending")).toHaveText(
      "Did not run: the prompt could not be sent to the session",
    );
    await pw(view.locator("#log")).not.toContainText("not_sent");
    // Later turns come after it: it stands by the time it was queued.
    w.endTurn("qfail", "T1");
    w.startTurn("qfail", "G2", "A review asked for changes", "github");
    w.step("qfail", "G2", "g", { title: "Read review" });
    await pw(view.locator(".turn")).toHaveCount(3, { timeout: 8_000 });
    await pw(view.locator(".turn .asked")).toHaveText([
      "Fix the parser",
      "Also update the changelog",
      "A review asked for changes",
    ]);
    // A read later the failure is still there, and still once.
    await view.getByRole("button", { name: "Refresh" }).click();
    await sleep(1_000);
    await pw(view.locator(".turn")).toHaveCount(3);
    await pw(failed.locator(".ending")).toContainText("Did not run: the prompt could not be sent");
    await context.close();
  }, 60_000);

  it("shows a prompt that is starting, reads at the quick pace, and keeps it in one place when it runs", async () => {
    const w = server.world;
    w.add("starting", { title: "Starting" });
    w.queuePrompt(
      "starting",
      "P1",
      "Fix the parser so that it accepts trailing commas",
      "delivered",
    );
    const { page, context } = await newPage();
    const view = await open(page, { sessionId: "starting" });
    await pw(view.locator(".turn")).toHaveCount(1, { timeout: 15_000 });
    await pw(view.locator(".turn .asked")).toContainText("trailing commas");
    await pw(view.locator(".turn .ending")).toHaveText("Starting");
    await pw(view.locator("#log")).not.toContainText("Waiting for the first step");
    // The session is idle and the prompt has no turn yet: it reads every 3 seconds, not every 30.
    const n = reads("starting", ["kiro_view_activity"]).length;
    await sleep(7_500);
    expect(reads("starting", ["kiro_view_activity"]).length - n).toBeGreaterThanOrEqual(2);
    const before = await view.locator(".turn").elementHandle();
    w.startTurn("starting", "P1", "Fix the parser so that it accepts trailing commas");
    w.step("starting", "P1", "a", { title: "Fetch notes" });
    await pw(view.locator(".live")).toHaveText("Kiro is working", { timeout: 8_000 });
    await pw(view.locator(".turn")).toHaveCount(1);
    await pw(view.locator(".row.step")).toHaveCount(1);
    // The same element: the prompt moved through its states in one place.
    expect(await before?.evaluate((el) => el.isConnected)).toBe(true);
    await context.close();
  }, 60_000);

  it("says how long a turn has had no new step, stops the pulse, and says 'out of date' only when a read fails", async () => {
    const w = server.world;
    w.add("quiet", { title: "Quiet" });
    w.startTurn("quiet", "T1", "Migrate the build");
    w.step("quiet", "T1", "a", { title: "Fetch notes" });
    const { page, context } = await newPage();
    // The page's clock is the test's: the turn is silent for as long as the test says.
    await page.clock.install();
    const view = await open(page, { sessionId: "quiet" });
    const live = view.locator(".live");
    await pw(view.locator("#fresh")).toHaveText("Read just now", { timeout: 15_000 });
    await pw(live).toHaveText("Kiro is working");
    await pw(live).toHaveClass("live");

    // Three minutes without a new step, read every 3 seconds: quiet, and not out of date.
    await page.clock.fastForward("03:00");
    await pw(view.locator("#fresh")).toHaveText("Read just now, no new step for 3 minutes", {
      timeout: 15_000,
    });
    await pw(live).toHaveText("Kiro is working");
    await pw(live).toHaveClass("live still");
    expect(
      await live
        .locator(".live-dot")
        .evaluateAll((all) => all.map((d) => getComputedStyle(d).animationName)),
    ).toEqual(["none", "none", "none"]);

    // Past 13.5 minutes the catch-up function follows it, and the silence is still said.
    await page.clock.fastForward("11:00");
    await pw(view.locator("#fresh")).toHaveText(
      /^Read just now, up to a minute behind, no new step for 1[34] minutes$/,
      { timeout: 15_000 },
    );
    await pw(live).toHaveText("Kiro is working");

    // A read that fails: now the card cannot vouch for what it shows.
    server.failNext("kiro_view_activity", 1, "quiet");
    await pw(view.locator("#fresh")).toContainText("the last read failed", { timeout: 15_000 });
    await pw(live).toHaveText("Running, may be out of date");
    await pw(live).toHaveClass("live stale");

    // The next read is on time again, and a new step ends the silence.
    w.step("quiet", "T1", "b", { title: "Edit file" });
    await pw(view.locator("#fresh")).toHaveText("Read just now, up to a minute behind", {
      timeout: 15_000,
    });
    await pw(live).toHaveText("Kiro is working");
    w.endTurn("quiet", "T1");
    await pw(view.locator(".ending")).toContainText("Finished", { timeout: 15_000 });
    await pw(view.locator("#fresh")).toHaveText(/^Read (just now|\d+ seconds ago)$/);
    await context.close();
  }, 90_000);

  it("a turn that begins on a card that was idle for 10 minutes is live from its start", async () => {
    const w = server.world;
    w.add("woke", { title: "Woke" });
    const { page, context } = await newPage();
    await page.clock.install();
    const view = await open(page, { sessionId: "woke" });
    await pw(view.locator("#status")).toHaveText("Idle", { timeout: 15_000 });
    await page.clock.fastForward("10:00");
    // Touch the card: it reads at once, as it does when a person sends a follow-up.
    await view.locator("#refresh").click();
    w.startTurn("woke", "T1", "Also update the changelog");
    await view.locator("#refresh").click();
    await pw(view.locator(".live")).toHaveText("Kiro is working", { timeout: 15_000 });
    await pw(view.locator(".live")).toHaveClass("live");
    await pw(view.locator("#fresh")).toHaveText("Read just now");
    await context.close();
  }, 60_000);

  it("keeps the title of a row when the session was deleted after the list was read", async () => {
    const w = server.world;
    w.listing.length = 0;
    w.listAdd("row-gone", 2, { title: "Fix the parser", status: "idle" });
    w.add("row-gone", { title: "Not the row's title", status: "deleted" });
    const { page, context } = await newPage();
    const view = await open(page, {});
    await pw(view.locator(".session")).toHaveCount(1, { timeout: 15_000 });
    await view.getByRole("button", { name: /Open session Fix the parser/ }).click();
    await pw(view.locator("#notice")).toHaveText("This session was deleted.", { timeout: 15_000 });
    await pw(view.locator("#title")).toHaveText("Fix the parser");
    await context.close();
  }, 40_000);

  it("keeps the focus on the list when Load more has loaded the last page, and says so", async () => {
    const w = server.world;
    w.listing.length = 0;
    for (let i = 0; i < 130; i++) {
      w.listAdd(`f${String(i).padStart(3, "0")}`, 10 + i);
    }
    const { page, context } = await newPage();
    const view = await open(page, {});
    await pw(view.locator(".session")).toHaveCount(100, { timeout: 15_000 });
    await view.locator("#more").focus();
    await pw(view.locator("#more")).toBeFocused();
    await page.keyboard.press("Enter");
    await pw(view.locator(".session")).toHaveCount(130, { timeout: 5_000 });
    await pw(view.locator("#more")).toBeHidden();
    // The first new row has the focus, and not the page.
    await pw(view.locator(".session").nth(100).locator("button")).toBeFocused();
    await pw(view.locator("#announce")).toHaveText("30 sessions loaded.");
    await context.close();
  }, 60_000);

  it("lists a running session without a time, and the others with theirs", async () => {
    const w = server.world;
    w.listing.length = 0;
    w.listAdd("work", 20, { title: "Works all the time", status: "running" });
    w.listAdd("rest", 25, { title: "At rest", status: "idle" });
    const { page, context } = await newPage();
    const view = await open(page, {});
    await pw(view.locator(".session")).toHaveCount(2, { timeout: 15_000 });
    const working = view.locator(".session").filter({ hasText: "Works all the time" });
    await pw(working.locator(".sstatus")).toHaveText("Running");
    await pw(working.locator(".sage")).toBeHidden();
    await pw(working.locator("button")).toHaveAttribute(
      "aria-label",
      /^[^.]*\. Running\. me\/tool$/,
    );
    const rest = view.locator(".session").filter({ hasText: "At rest" });
    await pw(rest.locator(".sage")).toHaveText("Updated 25 minutes ago");
    await context.close();
  }, 40_000);

  it("a Load more chosen during a refresh that reaches the end counts what it loaded, not the new session on top", async () => {
    const w = server.world;
    w.listing.length = 0;
    for (let i = 0; i < 150; i++) {
      w.listAdd(`m${String(i).padStart(3, "0")}`, 10 + i);
    }
    const { page, context } = await newPage();
    const view = await open(page, {});
    await pw(view.locator(".session")).toHaveCount(100, { timeout: 15_000 });
    // A new session arrives, and the refresh that finds it is slow: Load more is chosen meanwhile.
    w.listAdd("m-new", 0, { title: "Newest" });
    server.delayNext("kiro_list_sessions", 1_500, (args) => args.cursor === undefined);
    await view.locator("#refresh").click();
    await view.locator("#more").click();
    await pw(view.locator(".session")).toHaveCount(151, { timeout: 10_000 });
    await pw(view.locator("#announce")).toHaveText("1 new session. 50 sessions loaded.");
    // The focus goes to the first row that was loaded, and not to the new one at the top.
    await pw(view.locator(".session").nth(101).locator("button")).toBeFocused();
    await context.close();
  }, 60_000);

  it("announces new sessions again when a second refresh brings one more", async () => {
    const w = server.world;
    w.listing.length = 0;
    for (let i = 0; i < 12; i++) {
      w.listAdd(`n${String(i).padStart(2, "0")}`, 10 + i);
    }
    const { page, context } = await newPage();
    const view = await open(page, {});
    await pw(view.locator(".session")).toHaveCount(12, { timeout: 15_000 });
    // What a screen reader gets is each change of the live region's text.
    await view.locator("#announce").evaluate((el) => {
      const said: string[] = [];
      (window as never as { said: string[] }).said = said;
      new MutationObserver(() => said.push(el.textContent ?? "")).observe(el, {
        childList: true,
        characterData: true,
        subtree: true,
      });
    });
    w.listAdd("n-new1", 0);
    await view.locator("#refresh").click();
    await pw(view.locator(".session")).toHaveCount(13, { timeout: 10_000 });
    await pw(view.locator("#announce")).toHaveText("1 new session.");
    w.listAdd("n-new2", 0);
    await view.locator("#refresh").click();
    await pw(view.locator(".session")).toHaveCount(14, { timeout: 10_000 });
    await expect
      .poll(
        async () =>
          (
            await view
              .locator("#announce")
              .evaluate(() => (window as never as { said: string[] }).said)
          ).filter((t) => t === "1 new session.").length,
        { timeout: 5_000 },
      )
      .toBe(2);
    await context.close();
  }, 60_000);

  it("says that a prompt that the server cut has more, and ends it at a whole word", async () => {
    const w = server.world;
    w.add("long", { title: "Long" });
    const text =
      "Update the changelog for each package in a new chapter, and keep the order. ".repeat(6);
    // The server holds the first 200 characters of what was asked.
    w.startTurn("long", "T1", text.slice(0, 200));
    const { page, context } = await newPage();
    const view = await open(page, { sessionId: "long" });
    const asked = view.locator(".turn .asked");
    await pw(asked).toHaveText(/\u2026$/, { timeout: 15_000 });
    const shown = (await asked.textContent()) ?? "";
    expect(text.startsWith(shown.slice(0, -1))).toBe(true);
    expect(text[shown.length - 1]).toBe(" ");
    await context.close();
  }, 40_000);

  it("ends a running turn with three dots and the words, apart, with the turn's one status in the header", async () => {
    const w = server.world;
    w.add("gap", { title: "Gap" });
    w.startTurn("gap", "T1", "Fix the parser");
    w.step("gap", "T1", "a", { title: "Fetch notes" });
    const { page, context } = await newPage();
    const view = await open(page, { sessionId: "gap" });
    await pw(view.locator(".live")).toHaveText("Kiro is working", { timeout: 15_000 });
    const found = await view
      .locator(".turn")
      .first()
      .evaluate((turn) => {
        const live = turn.querySelector(".live") as HTMLElement;
        const dots = live.querySelector(".live-dots") as HTMLElement;
        const text = live.querySelector(".live-text") as HTMLElement;
        const rows = turn.querySelector(".rows") as HTMLElement;
        return {
          last: [...turn.children].filter((c) => !(c as HTMLElement).hidden).at(-1) === live,
          gap: text.getBoundingClientRect().left - dots.getBoundingClientRect().right,
          below: live.getBoundingClientRect().top >= rows.getBoundingClientRect().bottom,
          dots: live.querySelectorAll(".live-dot").length,
          hidden: dots.getAttribute("aria-hidden"),
          head: turn.querySelector(".turn-head")?.textContent ?? "",
        };
      });
    expect(found.last).toBe(true);
    expect(found.below).toBe(true);
    expect(found.gap).toBeGreaterThanOrEqual(6);
    expect(found.dots).toBe(3);
    expect(found.hidden).toBe("true");
    // "Running" is said once, in the header, and not again in the thread.
    expect(found.head).not.toContain("Running");
    await pw(view.locator("#status")).toHaveText("Running");
    await context.close();
  }, 40_000);

  it("moves the dots only while the turn is live, on screen and motion is allowed", async () => {
    const w = server.world;
    w.add("wave", { title: "Wave" });
    w.startTurn("wave", "T1", "Fix the parser");
    const { page, context } = await newPage();
    await page.clock.install();
    const view = await open(page, { sessionId: "wave" });
    const dots = view.locator(".live .live-dot");
    const names = () =>
      dots.evaluateAll((all) => all.map((d) => getComputedStyle(d).animationName));
    const delays = () =>
      dots.evaluateAll((all) => all.map((d) => getComputedStyle(d).animationDelay));
    await pw(view.locator(".live")).toHaveText("Kiro is working", { timeout: 15_000 });
    expect(await names()).toEqual(["dot-wave", "dot-wave", "dot-wave"]);
    expect(await delays()).toEqual(["0s", "0.15s", "0.3s"]);
    // Off screen, the dots stop.
    await view.locator("#card").evaluate((c) => c.classList.add("off-screen"));
    expect(await names()).toEqual(["none", "none", "none"]);
    await view.locator("#card").evaluate((c) => c.classList.remove("off-screen"));
    expect(await names()).toEqual(["dot-wave", "dot-wave", "dot-wave"]);
    // Quiet for three minutes, read on time: the words stay and the dots stand still.
    await page.clock.fastForward("03:00");
    await pw(view.locator(".live")).toHaveClass("live still", { timeout: 15_000 });
    await pw(view.locator(".live")).toHaveText("Kiro is working");
    expect(await names()).toEqual(["none", "none", "none"]);
    // A read that fails: the words change, the dots still stand.
    server.failNext("kiro_view_activity", 1, "wave");
    await pw(view.locator(".live")).toHaveText("Running, may be out of date", { timeout: 15_000 });
    expect(await names()).toEqual(["none", "none", "none"]);
    await context.close();
  }, 60_000);

  it("leaves the keyboard focus in the host when the person types there while Load more loads", async () => {
    const w = server.world;
    w.listing.length = 0;
    for (let i = 0; i < 130; i++) {
      w.listAdd(`h${String(i).padStart(3, "0")}`, 10 + i);
    }
    const { page, context } = await newPage();
    const view = await open(page, {});
    await pw(view.locator(".session")).toHaveCount(100, { timeout: 15_000 });
    // The page of "Load more" answers after 3 seconds.
    server.delayNext("kiro_list_sessions", 3_000, (args) => typeof args.cursor === "string");
    await view.locator("#more").focus();
    await page.keyboard.press("Enter");
    await pw(view.locator("#more")).toHaveText("Loading\u2026");
    // The person goes on in the host's own text box: the chat, in a real host.
    // The Inspector has no chat: a text box is put in its page, as a person has one in a real host.
    await page.evaluate(() => {
      const chat = document.createElement("textarea");
      chat.id = "host-chat";
      chat.style.cssText =
        "position:fixed;left:8px;bottom:8px;width:240px;height:60px;z-index:99999";
      document.body.append(chat);
    });
    const box = page.locator("#host-chat");
    await box.fill("");
    await box.focus();
    await page.keyboard.type("hello ", { delay: 50 });
    await pw(view.locator(".session")).toHaveCount(130, { timeout: 10_000 });
    await page.keyboard.type("world", { delay: 50 });
    await pw(box).toBeFocused();
    await pw(box).toHaveValue("hello world");
    await context.close();
  }, 60_000);

  it("stops after two failed reads, says what to do, and Refresh brings it back", async () => {
    server.world.add("flaky", { title: "Flaky" });
    server.failNext("kiro_view_activity", 2, "flaky");
    const { page, context } = await newPage();
    const view = await open(page, { sessionId: "flaky" });
    await pw(view.locator("#notice")).toContainText("could not be read", { timeout: 15_000 });
    await pw(view.locator("#notice")).toContainText("Choose Refresh");
    const n = reads("flaky", ["kiro_view_activity"]).length;
    expect(n).toBe(2);
    await sleep(5_000);
    expect(reads("flaky", ["kiro_view_activity"]).length).toBe(2);
    await view.getByRole("button", { name: "Refresh" }).click();
    await pw(view.locator("#notice")).toBeHidden({ timeout: 5_000 });
    await pw(view.locator("#title")).toHaveText("Flaky");
    await context.close();
  }, 60_000);

  it("says that the first reads failed where it can be seen at 390 pixels, and keeps no empty log and no box (120pp15w)", async () => {
    server.world.add("unread", { title: "Unread" });
    server.failNext("kiro_view_activity", 2, "unread");
    const { page, context } = await newPage({ width: 390, height: 844, touch: true });
    const view = await open(page, { sessionId: "unread" });
    await pw(view.locator("#notice")).toContainText("could not be read", { timeout: 15_000 });
    await settled(page);
    // In view without scrolling: the notice stands under the title, not below a log's place.
    const notice = await view.locator("#notice").boundingBox();
    expect(notice).not.toBeNull();
    expect(notice?.y ?? -1).toBeGreaterThanOrEqual(0);
    expect((notice?.y ?? 9999) + (notice?.height ?? 0)).toBeLessThanOrEqual(844);
    expect(await page.evaluate(() => scrollY)).toBe(0);
    await pw(view.locator("#logbox")).toBeHidden();
    await pw(view.locator("#compose")).toBeHidden();
    await pw(view.locator("#card")).not.toHaveClass(/boxed/);
    // Refresh reads again, and the card then shows what a readable session has: the layout does
    // not go back and forth while it tries.
    await view.getByRole("button", { name: "Refresh" }).click();
    await pw(view.locator("#notice")).toBeHidden({ timeout: 8_000 });
    await pw(view.locator("#title")).toHaveText("Unread");
    await pw(view.locator("#logbox")).toBeVisible();
    await pw(view.locator("#compose")).toBeVisible();
    await context.close();
  }, 60_000);

  it("keeps the place of the log and the box for a session whose first read is only slow or fails once (120pp15w)", async () => {
    server.world.add("slowfirst", { title: "Slow first read" });
    server.failNext("kiro_view_activity", 1, "slowfirst");
    const { page, context } = await newPage({ width: 390, height: 844, touch: true });
    const view = await open(page, { sessionId: "slowfirst" });
    await pw(view.locator("#card")).toHaveClass(/boxed/);
    await pw(view.locator("#title")).toHaveText("Slow first read", { timeout: 15_000 });
    await pw(view.locator("#compose")).toBeVisible();
    await context.close();
  }, 60_000);

  const LONG_TITLE =
    "Make the parser accept trailing commas in arrays and in objects, report the line of a bad token in its message, and keep the old error codes for the callers that match on them";

  it("opens a title of more than two lines whole, with a finger, the mouse and the keyboard, and a screen reader has it whole (120pp15w)", async () => {
    server.world.add("longtitle", { title: LONG_TITLE });
    server.world.add("shorttitle", { title: "Fix the parser" });
    const { page, context } = await newPage({ width: 390, height: 844, touch: true });
    const view = await open(page, { sessionId: "longtitle" });
    await pw(view.locator("#title")).toHaveText(LONG_TITLE, { timeout: 15_000 });
    await settled(page);
    const more = view.locator("#title-more");
    const summary = view.locator("#title-more-summary");
    await pw(summary).toBeVisible();
    // A screen reader has the heading whole while it is cut on the screen, and the disclosure
    // says what it opens.
    await pw(view.getByRole("heading", { level: 1, name: LONG_TITLE })).toHaveCount(1);
    expect(await more.ariaSnapshot()).toContain("More of the title");
    const shape = () =>
      view.locator("body").evaluate(() => {
        const title = document.getElementById("title") as HTMLElement;
        const top = (id: string) =>
          Math.round((document.getElementById(id) as HTMLElement).getBoundingClientRect().top);
        return {
          cut: title.scrollHeight > title.clientHeight + 1,
          log: top("logbox"),
          refresh: top("refresh"),
        };
      });
    const closed = await shape();
    expect(closed.cut).toBe(true);
    // A tap opens it: the whole title is in view, and the same tap closes it again.
    await summary.tap();
    await pw(more).toHaveJSProperty("open", true);
    await settled(page);
    const open1 = await shape();
    expect(open1.cut).toBe(false);
    expect(open1.log).toBeGreaterThan(closed.log);
    await pw(summary).toContainText("Less");
    await summary.tap();
    await pw(more).toHaveJSProperty("open", false);
    await settled(page);
    expect(await shape()).toEqual(closed);
    // The keyboard: Enter opens it, Escape closes it and leaves the focus on the control.
    await summary.focus();
    await page.keyboard.press("Enter");
    await pw(more).toHaveJSProperty("open", true);
    expect((await shape()).cut).toBe(false);
    await page.keyboard.press("Escape");
    await pw(more).toHaveJSProperty("open", false);
    await pw(summary).toBeFocused();
    // The mouse.
    await summary.click();
    await pw(more).toHaveJSProperty("open", true);
    await summary.click();
    await pw(more).toHaveJSProperty("open", false);
    await context.close();

    // A title that fits in two lines has no such control.
    const short = await newPage({ width: 390, height: 844 });
    const shortView = await open(short.page, { sessionId: "shorttitle" });
    await pw(shortView.locator("#title")).toHaveText("Fix the parser", { timeout: 15_000 });
    await pw(shortView.locator("#title-more")).toBeHidden();
    await short.context.close();
  }, 90_000);

  it("shows text with HTML, a link, a script and a very long word as text", async () => {
    const w = server.world;
    const evil =
      '<img src=x onerror="window.__pwned=1"><script>window.__pwned=1</script><a href="https://evil.test/x">click</a> [md](https://evil.test/y)';
    w.add("html", {
      title: `<b>${evil}</b>`,
      repos: ["me/<i>tool</i>"],
      links: [{ repo: 'x"><script>window.__pwned=1</script>', number: 3, prState: "open" }],
    });
    w.startTurn("html", "T1", evil, "github");
    w.step("html", "T1", "s1", { title: evil, command: evil });
    const longWord = "W".repeat(400);
    w.say("html", "T1", `${evil}\n${longWord}\n`);
    w.endTurn("html", "T1", "failed", evil);
    const { page, context } = await newPage({ width: 320, height: 700 });
    const view = await open(page, { sessionId: "html" });
    await pw(view.locator(".row.said .text")).toContainText(longWord, { timeout: 15_000 });
    await pw(view.locator("#title")).toHaveText(`<b>${evil}</b>`);
    await pw(view.locator(".ending")).toContainText(evil);
    const facts = await view.locator("body").evaluate((body) => ({
      scripts: body.querySelectorAll("script").length,
      images: body.querySelectorAll("img").length,
      bold: body.querySelectorAll("b, i").length,
      anchors: Array.from(body.querySelectorAll("a")).map((a) => a.getAttribute("href")),
      pwned: (window as unknown as { __pwned?: number }).__pwned,
      wide: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }));
    // The only script is the page's own, and no markup was made from the data.
    expect(facts.scripts).toBe(1);
    expect(facts.images).toBe(0);
    expect(facts.bold).toBe(0);
    expect(facts.anchors).toEqual([]);
    expect(facts.pwned).toBeUndefined();
    // A word of 400 letters breaks, and the card is no wider than a phone of 320 pixels.
    expect(facts.wide).toBeLessThanOrEqual(0);
    await context.close();
  }, 40_000);

  it("works with a keyboard and a screen reader, and keeps still for reduced motion", async () => {
    const w = server.world;
    w.add("a11y", { title: "Access" });
    w.startTurn("a11y", "T1", "Work");
    w.step("a11y", "T1", "a");
    const { page, context } = await newPage({ reduced: true });
    const view = await open(page, { sessionId: "a11y" });
    await pw(view.locator(".row.step")).toHaveCount(1, { timeout: 15_000 });
    const log = view.locator("#log");
    await pw(log).toHaveAttribute("role", "log");
    await pw(log).toHaveAttribute("aria-live", "polite");
    await pw(log).toHaveAttribute("aria-relevant", "additions text");
    await pw(view.locator("#notice")).toHaveAttribute("role", "status");
    const animation = await view
      .locator(".live .live-dot")
      .evaluateAll((all) => all.map((d) => getComputedStyle(d).animationName));
    expect(animation).toEqual(["none", "none", "none"]);
    // Tab reaches the log and then Refresh, and Enter on Refresh reads.
    await view.locator("#refresh").focus();
    const n = reads("a11y", ["kiro_view_activity"]).length;
    await page.keyboard.press("Enter");
    await expect
      .poll(() => reads("a11y", ["kiro_view_activity"]).length, { timeout: 3_000 })
      .toBeGreaterThan(n);
    await pw(log).toHaveJSProperty("tabIndex", 0);
    await context.close();
  }, 40_000);

  it("does not move what the person reads when rows arrive, and offers a way down", async () => {
    const w = server.world;
    w.add("long", { title: "Long" });
    w.startTurn("long", "T1", "Many steps");
    for (let i = 0; i < 80; i++) {
      w.step("long", "T1", `s${i}`, { title: `Step number ${i}` });
    }
    const { page, context } = await newPage();
    const view = await open(page, { sessionId: "long" });
    const log = view.locator("#log");
    await pw(view.locator(".row.step")).toHaveCount(80, { timeout: 15_000 });
    const atEnd = () => log.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 24);
    expect(await atEnd()).toBe(true);
    // New rows scroll into view while the person is at the end ...
    w.step("long", "T1", "x1", { title: "Another step" });
    await pw(view.locator(".row.step")).toHaveCount(81, { timeout: 5_000 });
    expect(await atEnd()).toBe(true);
    // ... and leave the place alone once they have scrolled up.
    await log.evaluate((el) => el.scrollTo(0, 100));
    await sleep(200);
    w.step("long", "T1", "x2", { title: "Yet another step" });
    await pw(view.locator(".row.step")).toHaveCount(82, { timeout: 5_000 });
    expect(await log.evaluate((el) => el.scrollTop)).toBe(100);
    await pw(view.locator("#jump")).toBeVisible();
    await view.locator("#jump").click();
    expect(await atEnd()).toBe(true);
    await pw(view.locator("#jump")).toBeHidden();
    await context.close();
  }, 60_000);

  it("shows 'earlier activity' when the server says there is some", async () => {
    const w = server.world;
    w.add("deep", { title: "Deep" });
    w.startTurn("deep", "T1", "Long work");
    for (let i = 0; i < 230; i++) {
      w.step("deep", "T1", `s${i}`);
    }
    w.endTurn("deep", "T1");
    const { page, context } = await newPage();
    const view = await open(page, { sessionId: "deep" });
    await pw(view.locator("#earlier")).toHaveText("Earlier activity is in Kiro Web.", {
      timeout: 15_000,
    });
    await pw(view.locator(".row.step")).toHaveCount(200);
    await context.close();
  }, 40_000);

  /** The list's own reads: the opening call is the host's, so the page's are the ones with a limit. */
  const listReads = () =>
    server.calls.filter((c) => c.tool === "kiro_list_sessions" && c.args.limit === 100);
  const names = (view: FrameLocator) => view.locator(".session .stitle");

  it("lists the sessions with title, status, repositories and age, and draws nothing from the opening call", async () => {
    const w = server.world;
    w.listing.length = 0;
    w.listAdd("l-run", 1, {
      title: "Fix the parser",
      status: "running",
      repos: ["me/tool", "me/docs"],
    });
    w.listAdd("l-wait", 3, { title: "Needs a decision", status: "awaiting_permission" });
    w.listAdd("l-idle", 90, { title: "Update the changelog", status: "idle" });
    w.listAdd("l-bad", 60 * 30, { title: "Review of me/tool#7", status: "failed" });
    w.listAdd("l-new", 0, { title: null, status: "provisioning", repos: [] });
    w.listAdd("l-gone", 5, { title: "Already deleted", status: "deleted" });
    // The result of the call that opened the card is not drawn (SV-20): the page reads the list itself.
    w.showListing = [
      w.listing[0] as ListedFixture,
      { ...(w.listing[0] as ListedFixture), id: "poison", title: "Drawn from the opening call" },
    ];
    server.calls.length = 0;
    const { page, context } = await newPage();
    const view = await open(page, {});
    await pw(view.locator("#title")).toHaveText("Kiro sessions", { timeout: 15_000 });
    await pw(view.locator(".session")).toHaveCount(5);
    await pw(names(view)).toHaveText([
      "Untitled session",
      "Fix the parser",
      "Needs a decision",
      "Update the changelog",
      "Review of me/tool#7",
    ]);
    // Status in the words and tones of the session's screen, then the repositories and the age.
    const run = view.locator(".session").nth(1);
    await pw(run.locator(".sstatus")).toHaveText("Running");
    await pw(run.locator(".sstatus")).toHaveClass(/tone-running/);
    await pw(run.locator(".srepos")).toHaveText("me/tool, me/docs");
    await pw(run.locator(".sage")).toBeHidden();
    await pw(view.locator(".session").nth(2).locator(".sstatus")).toHaveText(
      "Waiting for permission",
    );
    await pw(view.locator(".session").nth(4).locator(".sstatus")).toHaveText("Failed");
    await pw(view.locator(".session").nth(4).locator(".sstatus")).toHaveClass(/tone-bad/);
    await pw(view.locator(".session").nth(4).locator(".sage")).toHaveText("Updated 30 hours ago");
    await pw(view.locator(".session").nth(0).locator(".sstatus")).toHaveText("Starting");
    await pw(view.locator(".session").nth(0).locator(".srepos")).toBeHidden();
    // A row is one button, and its name says which session it opens.
    await pw(
      view.getByRole("button", {
        name: /^Open session Fix the parser\. Running\. me\/tool, me\/docs$/,
      }),
    ).toHaveCount(1);
    await pw(view.locator(".session button")).toHaveCount(5);
    // Nothing deleted, nothing from the opening call, no "one session" text, no way back.
    await pw(view.getByText("Already deleted")).toHaveCount(0);
    await pw(view.getByText("Drawn from the opening call")).toHaveCount(0);
    await pw(view.getByText("follows one session")).toHaveCount(0);
    await pw(view.locator("#back")).toBeHidden();
    await pw(view.locator("#more")).toBeHidden();
    await pw(view.locator("#log")).toBeHidden();
    // One read, of the biggest page.
    expect(listReads().map((c) => c.args)).toEqual([{ limit: 100 }]);
    w.showListing = undefined;
    await context.close();
  }, 60_000);

  it("says in one sentence that there are no sessions", async () => {
    server.world.listing.length = 0;
    const { page, context } = await newPage();
    const view = await open(page, {});
    await pw(view.locator("#listnote")).toHaveText(
      "No Kiro sessions yet. Ask your assistant to launch one, and it will show up here.",
      { timeout: 15_000 },
    );
    await pw(view.locator(".session")).toHaveCount(0);
    await pw(view.locator("#more")).toBeHidden();
    await pw(view.locator("#notice")).toBeHidden();
    await context.close();
  }, 40_000);

  it("reads on past a page of deleted sessions, and does not say there are none", async () => {
    const w = server.world;
    w.listing.length = 0;
    for (let i = 0; i < 100; i++) {
      w.listAdd(`d${i}`, 1000 + i, { status: "deleted" });
    }
    for (let i = 0; i < 4; i++) {
      w.listAdd(`k${i}`, 5000 + i, { title: `Kept ${i}` });
    }
    server.calls.length = 0;
    const { page, context } = await newPage();
    const view = await open(page, {});
    await pw(view.locator(".session")).toHaveCount(4, { timeout: 15_000 });
    await pw(view.locator("#listnote")).toBeHidden();
    await pw(view.locator("#more")).toBeHidden();
    expect(listReads().map((c) => Object.keys(c.args).sort())).toEqual([
      ["limit"],
      ["cursor", "limit"],
    ]);
    await context.close();
  }, 40_000);

  it("loads more, and a refresh then keeps every row once, with the new session on top", async () => {
    const w = server.world;
    w.listing.length = 0;
    for (let i = 0; i < 130; i++) {
      w.listAdd(`m${String(i).padStart(3, "0")}`, 10 + i);
    }
    server.calls.length = 0;
    const { page, context } = await newPage();
    const view = await open(page, {});
    await pw(view.locator(".session")).toHaveCount(100, { timeout: 15_000 });
    await pw(view.locator("#more")).toBeVisible();
    // The list is a box that scrolls, so that the button below it stays in reach.
    const box = await view.locator("#list").evaluate((el) => el.scrollHeight > el.clientHeight);
    expect(box).toBe(true);
    await view.locator("#more").click();
    await pw(view.locator(".session")).toHaveCount(130, { timeout: 5_000 });
    await pw(view.locator("#more")).toBeHidden();
    const cursors = listReads().map((c) => c.args.cursor);
    expect(cursors[0]).toBeUndefined();
    expect(typeof cursors[1]).toBe("string");

    // A new session, and one deleted in the middle (a delete is a write: it moves to the top).
    await view.locator(".session").nth(90).locator("button").focus();
    w.listAdd("m-new", 0, { title: "Brand new" });
    w.listDelete("m060");
    // A click from script, so that the focus stays on the row, as it does when the list reads by itself.
    await view.locator("#refresh").evaluate((b) => (b as HTMLButtonElement).click());
    await expect
      .poll(() => names(view).first().textContent(), { timeout: 8_000 })
      .toBe("Brand new");
    await pw(view.locator(".session")).toHaveCount(130);
    const ids = await view
      .locator(".session button")
      .evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.id));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).not.toContain("m060");
    expect(ids).toContain("m129");
    expect(ids[0]).toBe("m-new");
    // The row the person was on is the same element, and still has the focus.
    expect(await view.locator(":focus").evaluate((el) => (el as HTMLElement).dataset.id)).toBe(
      "m090",
    );
    await context.close();
  }, 60_000);

  it("opens a session and goes back, with the keyboard alone", async () => {
    const w = server.world;
    w.listing.length = 0;
    w.listAdd("k-one", 2, { title: "First one", status: "running" });
    w.listAdd("k-two", 4, { title: "Second one" });
    w.add("k-one", { title: "First one" });
    w.startTurn("k-one", "T1", "Do the first thing");
    w.step("k-one", "T1", "a", { title: "Fetch notes" });
    w.add("k-two", { title: "Second one" });
    server.calls.length = 0;
    const { page, context } = await newPage();
    const view = await open(page, {});
    await pw(view.locator(".session")).toHaveCount(2, { timeout: 15_000 });
    const second = view.getByRole("button", { name: /^Open session Second one/ });
    const first = view.getByRole("button", { name: /^Open session First one/ });
    await first.focus();
    const activeId = () =>
      view.locator(":focus").evaluate((el) => el.id || (el as HTMLElement).dataset.id);
    expect(await activeId()).toBe("k-one");
    await page.keyboard.press("Enter");
    // The session's screen, as if the card had been opened on it, and the focus on its title.
    await pw(view.locator("#title")).toHaveText("First one", { timeout: 10_000 });
    await pw(view.locator("#sessions")).toBeHidden();
    await pw(view.locator(".row.step")).toHaveCount(1, { timeout: 10_000 });
    expect(await activeId()).toBe("title");
    await pw(view.locator("#back")).toBeVisible();
    // The list reads no more while the session is on screen.
    const listCalls = listReads().length;
    await sleep(500);
    await page.keyboard.press("Shift+Tab");
    expect(await activeId()).toBe("back");
    await page.keyboard.press("Enter");
    // Back: the list where it was, the focus on the row it came from, and a read at once.
    await pw(view.locator("#sessions")).toBeVisible();
    await pw(view.locator("#title")).toHaveText("Kiro sessions");
    await pw(view.locator("#back")).toBeHidden();
    await pw(view.locator("#log")).toBeHidden();
    expect(await activeId()).toBe("k-one");
    await expect.poll(() => listReads().length, { timeout: 3_000 }).toBe(listCalls + 1);
    // The other session opens clean: nothing of the first one is left on the screen.
    await second.focus();
    await page.keyboard.press("Enter");
    await pw(view.locator("#title")).toHaveText("Second one", { timeout: 10_000 });
    await pw(view.getByText("Fetch notes")).toHaveCount(0);
    await pw(view.locator(".turn")).toHaveCount(0);
    // And the session's reads stop when the person leaves it.
    await view.locator("#back").focus();
    await page.keyboard.press("Enter");
    await pw(view.locator("#sessions")).toBeVisible();
    const k = reads("k-two").length;
    await sleep(4_000);
    expect(reads("k-two").length).toBe(k);
    await context.close();
  }, 90_000);

  it("shows HTML, a link and a very long title in the list as text, inside a card of 320 pixels", async () => {
    const w = server.world;
    w.listing.length = 0;
    const evil =
      '<img src=x onerror="window.__pwned=1"><script>window.__pwned=1</script><a href="https://evil.test/x">click</a> [md](https://evil.test/y)';
    w.listAdd("h-1", 1, { title: `<b>${evil}</b>`, repos: ["me/<i>tool</i>"] });
    w.listAdd("h-2", 2, {
      title: "T".repeat(400),
      repos: [`${"r".repeat(120)}/${"n".repeat(120)}`, "me/b".repeat(30)],
    });
    w.listAdd("h-3", 3, { title: "word ".repeat(120) });
    const { page, context } = await newPage({ width: 320, height: 700 });
    const view = await open(page, {});
    await pw(view.locator(".session")).toHaveCount(3, { timeout: 15_000 });
    await pw(names(view).first()).toHaveText(`<b>${evil}</b>`);
    await pw(view.locator(".srepos").first()).toHaveText("me/<i>tool</i>");
    const facts = await view.locator("body").evaluate((body) => ({
      scripts: body.querySelectorAll("script").length,
      images: body.querySelectorAll("img").length,
      bold: body.querySelectorAll("b, i").length,
      anchors: body.querySelectorAll("a").length,
      pwned: (window as unknown as { __pwned?: number }).__pwned,
      wide: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      rowsWide: Array.from(body.querySelectorAll(".srow")).map(
        (r) => r.scrollWidth - r.clientWidth,
      ),
      card: document.querySelector(".card")?.getBoundingClientRect().width ?? 0,
    }));
    expect(facts.scripts).toBe(1);
    expect(facts.images).toBe(0);
    expect(facts.bold).toBe(0);
    expect(facts.anchors).toBe(0);
    expect(facts.pwned).toBeUndefined();
    // Nothing widens the card: not the title of 400 letters, nor the names of the repositories.
    expect(facts.wide).toBeLessThanOrEqual(0);
    expect(facts.rowsWide.every((x) => x <= 0)).toBe(true);
    expect(facts.card).toBeLessThanOrEqual(320);
    // A long title is cut at two lines inside its row and not given the height of the page.
    const height = await names(view)
      .nth(1)
      .evaluate((el) => el.getBoundingClientRect().height);
    expect(height).toBeLessThan(80);
    await context.close();
  }, 40_000);

  it("says that the list could not be read, stops after two failures, and Refresh reads again", async () => {
    const w = server.world;
    w.listing.length = 0;
    w.listAdd("f-1", 1, { title: "After the failures" });
    server.failNext("kiro_list_sessions", 2);
    server.calls.length = 0;
    const { page, context } = await newPage();
    const view = await open(page, {});
    // The two failed reads are the page's own, 30 seconds apart.
    await pw(view.locator("#notice")).toContainText("could not be read", { timeout: 50_000 });
    await pw(view.locator("#notice")).toContainText("Choose Refresh");
    expect(listReads()).toHaveLength(2);
    await sleep(3_000);
    expect(listReads()).toHaveLength(2);
    await view.getByRole("button", { name: "Refresh" }).click();
    await pw(view.locator(".session")).toHaveCount(1, { timeout: 5_000 });
    await pw(view.locator("#notice")).toBeHidden();
    await context.close();
  }, 90_000);

  it("keeps a card that was opened on a session on it, with no way back", async () => {
    server.world.add("pinned", { title: "Pinned" });
    const { page, context } = await newPage();
    const view = await open(page, { sessionId: "pinned" });
    await pw(view.locator("#title")).toHaveText("Pinned", { timeout: 15_000 });
    await pw(view.locator("#back")).toBeHidden();
    await pw(view.locator("#sessions")).toBeHidden();
    await context.close();
  }, 40_000);

  it("reads the list every 30 seconds, and makes no call while the card is scrolled away", async () => {
    const w = server.world;
    w.listing.length = 0;
    w.listAdd("o-1", 1, { title: "Off screen" });
    server.calls.length = 0;
    const { page, context } = await newPage();
    const view = await open(page, {});
    await pw(view.locator(".session")).toHaveCount(1, { timeout: 15_000 });
    // On screen it reads again after 30 seconds.
    await expect.poll(() => listReads().length, { timeout: 40_000 }).toBe(2);
    const gap = (listReads()[1]?.at ?? 0) - (listReads()[0]?.at ?? 0);
    expect(gap).toBeGreaterThanOrEqual(29_000);
    expect(gap).toBeLessThan(35_000);

    await page.evaluate(() => {
      const spacer = document.createElement("div");
      spacer.style.height = "4000px";
      document.body.prepend(spacer);
      window.scrollTo(0, 0);
    });
    await sleep(1_500);
    const before = listReads().length;
    await sleep(36_000);
    expect(listReads().length - before).toBe(0);
    await page.evaluate(() => window.scrollTo(0, 4000));
    await expect.poll(() => listReads().length, { timeout: 3_000 }).toBeGreaterThan(before);
    await context.close();
  }, 120_000);

  it("made no request of its own, whatever it showed", () => {
    expect(fromCard).toEqual([]);
  });
});

describe.skipIf(reason !== undefined || SHOTS === undefined)("screenshots", () => {
  const combos = [
    { name: "wide-light", width: 1100, height: 1300, dark: false },
    { name: "wide-dark", width: 1100, height: 1300, dark: true },
    { name: "phone-light", width: 390, height: 1300, dark: false },
    { name: "phone-dark", width: 390, height: 1300, dark: true },
  ];

  beforeAll(async () => {
    server = await startFixtureServer();
    host = await startCardHost(server.url, "modern");
    const w = server.world;
    w.add("running", {
      title: "Fix the parser",
      links: [{ repo: "me/tool", number: 7, prState: "open" }],
      waits: [{ repo: "me/tool", number: 8 }],
    });
    w.startTurn("running", "T1", "Fix the parser so that it accepts trailing commas");
    w.step("running", "T1", "a", { title: "Fetch notes" });
    w.step("running", "T1", "b", { command: "npm test -- --run parser", status: "failed" });
    w.say("running", "T1", "The first run failed because the fixture is missing. I will add it.");
    w.step("running", "T1", "c", {
      command: "git add test/fixtures/trailing.json",
      status: "in_progress",
    });
    w.add("completed", {
      title: "Update the changelog",
      links: [{ repo: "me/tool", number: 9, prState: "merged" }],
    });
    w.startTurn("completed", "T1", "Update the changelog for 2.1");
    w.step("completed", "T1", "a", { command: "git diff v2.0..HEAD --stat" });
    w.say("completed", "T1", "The changelog now lists the three changes of this release.");
    w.endTurn("completed", "T1");
    w.add("failed", { title: "Review of me/tool#7" });
    w.startTurn("failed", "T1", "Review of me/tool#7", "github");
    w.endTurn("failed", "T1", "failed", "No Kiro key can be read for this login");
    w.add("github", {
      title: "Fix the parser",
      links: [{ repo: "me/tool", number: 7, prState: "open" }],
    });
    w.startTurn("github", "T1", "Fix the parser");
    w.step("github", "T1", "a");
    w.endTurn("github", "T1");
    w.startTurn("github", "T2", "Review asked for changes on me/tool#7", "github");
    w.step("github", "T2", "b", {
      title: "Read review",
      command: "gh api repos/me/tool/pulls/7/reviews",
    });
    w.say("github", "T2", "I changed the parser as the review asked.");
    w.endTurn("github", "T2");
    w.add("deleted", { title: "Fix the parser", showTitle: "Fix the parser", status: "deleted" });
  }, 60_000);

  afterAll(async () => {
    await host?.stop();
    await server?.close();
  });

  for (const combo of combos) {
    it(`takes ${combo.name}`, async () => {
      mkdirSync(SHOTS as string, { recursive: true });
      for (const state of ["running", "completed", "failed", "github", "deleted"]) {
        const { page, context } = await newPage(combo);
        const view = await open(page, { sessionId: state });
        await view.locator("#fresh").filter({ hasText: "Read" }).waitFor({ timeout: 15_000 });
        await view.locator("#title").waitFor();
        await sleep(800);
        // The host animates the card's height.
        await page.screenshot({ path: join(SHOTS as string, `${state}-${combo.name}.png`) });
        await context.close();
      }
    }, 120_000);
  }

  /** The list in three states: full, empty, and with more to load. */
  const listStates: Array<{
    name: string;
    fill: (w: FixtureServer["world"]) => void;
    rows: number;
  }> = [
    {
      name: "list-full",
      rows: 9,
      fill: (w) => {
        w.listAdd("s1", 0, { title: "Fix the parser", status: "running", repos: ["me/tool"] });
        w.listAdd("s2", 4, {
          title: "Needs a decision on the schema",
          status: "awaiting_permission",
          repos: ["me/tool", "me/docs"],
        });
        w.listAdd("s3", 35, {
          title: "Update the changelog for 2.1",
          status: "idle",
          repos: ["me/tool"],
        });
        w.listAdd("s4", 60 * 3, {
          title: "Review of me/tool#7",
          status: "failed",
          repos: ["me/tool"],
        });
        w.listAdd("s5", 60 * 5, { title: null, status: "provisioning", repos: [] });
        w.listAdd("s6", 60 * 26, {
          title:
            "Migrate the build to the new runner and then remove every script that the old runner needed, with a long explanation of why",
          status: "idle",
          repos: ["me/tool", "me/infrastructure-with-a-long-name", "me/another-repository"],
        });
        w.listAdd("s7", 60 * 50, { title: "Bump dependencies", status: "idle", repos: ["me/web"] });
        w.listAdd("s8", 60 * 24 * 4, {
          title: "Draft the release notes",
          status: "idle",
          repos: ["me/docs"],
        });
        w.listAdd("s9", 60 * 24 * 9, {
          title: "Investigate the flaky upload test",
          status: "idle",
          repos: ["me/tool"],
        });
      },
    },
    { name: "list-empty", rows: 0, fill: () => undefined },
    {
      name: "list-more",
      rows: 100,
      fill: (w) => {
        for (let i = 0; i < 130; i++) {
          w.listAdd(`more${i}`, i * 7, {
            title: `Session number ${i + 1}`,
            status: i === 0 ? "running" : "idle",
            repos: ["me/tool"],
          });
        }
      },
    },
  ];

  for (const combo of combos) {
    it(`takes the list in ${combo.name}`, async () => {
      mkdirSync(SHOTS as string, { recursive: true });
      for (const state of listStates) {
        server.world.listing.length = 0;
        state.fill(server.world);
        const { page, context } = await newPage(combo);
        const view = await open(page, {});
        await view.locator("#fresh").filter({ hasText: "Read" }).waitFor({ timeout: 15_000 });
        await pw(view.locator(".session")).toHaveCount(state.rows);
        await sleep(800);
        await page.screenshot({ path: join(SHOTS as string, `${state.name}-${combo.name}.png`) });
        await context.close();
      }
    }, 120_000);
  }
});

/**
 * The states that the fixes of the session page changed: a prompt that failed in the queue, a
 * prompt that is starting, a long turn that is quiet, a session opened from the list and deleted
 * since, and the list after "Load more" loaded the last page, with the focus on its first new row.
 */
describe.skipIf(reason !== undefined || SHOTS === undefined)("screenshots of the fixes", () => {
  const combos = [
    { name: "wide-light", width: 1100, height: 1300, dark: false },
    { name: "wide-dark", width: 1100, height: 1300, dark: true },
    { name: "phone-light", width: 390, height: 1300, dark: false },
    { name: "phone-dark", width: 390, height: 1300, dark: true },
  ];

  beforeAll(async () => {
    server = await startFixtureServer();
    host = await startCardHost(server.url, "modern");
    const w = server.world;
    w.add("prompt-failed", { title: "Fix the parser" });
    w.startTurn("prompt-failed", "T1", "Fix the parser so that it accepts trailing commas");
    w.step("prompt-failed", "T1", "a", { command: "npm test -- --run parser" });
    w.say("prompt-failed", "T1", "The parser accepts trailing commas now.");
    w.queuePrompt("prompt-failed", "P1", "Also update the changelog");
    w.failPrompt("prompt-failed", "P1", "session_busy");
    w.endTurn("prompt-failed", "T1");
    w.startTurn("prompt-failed", "G1", "A review asked for changes on me/tool#7", "github");
    w.step("prompt-failed", "G1", "g", { title: "Read review", command: "gh api reviews" });
    w.endTurn("prompt-failed", "G1");
    w.add("prompt-starting", { title: "Update the changelog" });
    w.queuePrompt("prompt-starting", "P1", "Update the changelog for 2.1", "delivered");
    w.add("turn-quiet", { title: "Migrate the build" });
    w.startTurn("turn-quiet", "T1", "Migrate the build to the new runner");
    w.step("turn-quiet", "T1", "a", { title: "Fetch notes" });
    w.step("turn-quiet", "T1", "b", {
      command: "npm run build -- --runner new",
      status: "in_progress",
    });
    w.add("row-deleted", { title: "Not the row's title", status: "deleted" });
    w.listAdd("row-deleted", 3, { title: "Fix the parser", status: "idle" });
    for (let i = 0; i < 104; i++) {
      w.listAdd(`page${i}`, 10 + i * 7, { title: `Session number ${i + 1}`, repos: ["me/tool"] });
    }
  }, 60_000);

  afterAll(async () => {
    await host?.stop();
    await server?.close();
  });

  for (const combo of combos) {
    it(`takes the fixed states in ${combo.name}`, async () => {
      mkdirSync(SHOTS as string, { recursive: true });
      const shot = (page: Page, name: string) =>
        page.screenshot({ path: join(SHOTS as string, `${name}-${combo.name}.png`) });

      for (const state of ["prompt-failed", "prompt-starting"]) {
        const { page, context } = await newPage(combo);
        const view = await open(page, { sessionId: state });
        await view.locator("#fresh").filter({ hasText: "Read" }).waitFor({ timeout: 15_000 });
        await sleep(800);
        await shot(page, state);
        await context.close();
      }

      {
        const { page, context } = await newPage(combo);
        await page.clock.install();
        const view = await open(page, { sessionId: "turn-quiet" });
        await view.locator("#fresh").filter({ hasText: "Read" }).waitFor({ timeout: 15_000 });
        await pw(view.locator("#title")).toHaveText("Migrate the build", { timeout: 15_000 });
        await page.clock.fastForward("14:30");
        await pw(view.locator("#fresh")).toContainText("up to a minute behind", {
          timeout: 15_000,
        });
        await sleep(800);
        await shot(page, "turn-quiet");
        await context.close();
      }

      {
        const { page, context } = await newPage(combo);
        const view = await open(page, { sessionId: "turn-quiet" });
        await view.locator("#fresh").filter({ hasText: "Read" }).waitFor({ timeout: 15_000 });
        await pw(view.locator("#title")).toHaveText("Migrate the build", { timeout: 15_000 });
        server.failNext("kiro_view_activity", 1, "turn-quiet");
        await pw(view.locator("#fresh")).toContainText("the last read failed", { timeout: 15_000 });
        await sleep(800);
        await shot(page, "turn-read-failed");
        await context.close();
      }

      {
        const { page, context } = await newPage(combo);
        const view = await open(page, {});
        await pw(view.locator(".session")).toHaveCount(100, { timeout: 15_000 });
        await view.getByRole("button", { name: /Open session Fix the parser/ }).click();
        await pw(view.locator("#notice")).toHaveText("This session was deleted.", {
          timeout: 15_000,
        });
        await sleep(800);
        await shot(page, "row-deleted");
        await context.close();
      }

      {
        const { page, context } = await newPage(combo);
        const view = await open(page, {});
        await pw(view.locator(".session")).toHaveCount(100, { timeout: 15_000 });
        await view.locator("#more").focus();
        await page.keyboard.press("Enter");
        await pw(view.locator(".session")).toHaveCount(105, { timeout: 5_000 });
        await pw(view.locator(".session").nth(100).locator("button")).toBeFocused();
        await sleep(800);
        await shot(page, "list-loaded-focus");
        await context.close();
      }
    }, 120_000);
  }
});

/** The list with a running session that has no time, and a running turn with a space after its mark. */
describe.skipIf(reason !== undefined || SHOTS === undefined)("screenshots of the list", () => {
  const combos = [
    { name: "wide-light", width: 1100, height: 1300, dark: false },
    { name: "phone-dark", width: 390, height: 1300, dark: true },
  ];

  beforeAll(async () => {
    server = await startFixtureServer();
    host = await startCardHost(server.url, "modern");
    const w = server.world;
    w.listAdd("a", 20, { title: "Migrate the build", status: "running" });
    w.listAdd("b", 25, { title: "Fix the parser", status: "idle" });
    w.listAdd("c", 40, { title: "Update the changelog", status: "awaiting_permission" });
    w.add("turn", { title: "Migrate the build" });
    w.startTurn("turn", "T1", "Migrate the build to the new runner");
  }, 60_000);

  afterAll(async () => {
    await host?.stop();
    await server?.close();
  });

  for (const combo of combos) {
    it(`takes the list and the running mark in ${combo.name}`, async () => {
      mkdirSync(SHOTS as string, { recursive: true });
      {
        const { page, context } = await newPage(combo);
        const view = await open(page, {});
        await pw(view.locator(".session")).toHaveCount(3, { timeout: 15_000 });
        await sleep(500);
        await page.screenshot({ path: join(SHOTS as string, `list-running-${combo.name}.png`) });
        await context.close();
      }
      {
        const { page, context } = await newPage(combo);
        const view = await open(page, { sessionId: "turn" });
        await pw(view.locator(".live")).toHaveText("Kiro is working", { timeout: 15_000 });
        await sleep(500);
        await page.screenshot({ path: join(SHOTS as string, `running-mark-${combo.name}.png`) });
        await context.close();
      }
    }, 60_000);
  }
});

// Keep the helper imported for readers of the file: the card is always the host's inner frame.
