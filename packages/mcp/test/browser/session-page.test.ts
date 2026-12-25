/**
 * The page in basic-host, the reference host of ext-apps, against the fixture server.
 * Real time: the page reads every 3 seconds while a turn runs, and the scenarios wait for it.
 *
 * It runs when basic-host is built and Playwright has a Chromium, and is skipped, with the
 * reason, when not (docs/testing.md). With KIRO_REMOTE_SCREENSHOTS=<folder> it also writes the
 * screenshots of the pull request.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect as pw } from "@playwright/test";
import { type Browser, type BrowserContext, chromium, type Page, type Request } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { open, type RunningHost, startBasicHost, viewOf, whyNotHere } from "./basic-host.ts";
import { type FixtureServer, startFixtureServer } from "./fixture-server.ts";

const reason = await whyNotHere();
if (reason) {
  console.warn(`The browser test of the sessions page is skipped: ${reason}`);
}
const SHOTS = process.env.KIRO_REMOTE_SCREENSHOTS;

let server: FixtureServer;
let host: RunningHost;
let browser: Browser;
/** Requests that the card itself made: none may leave it, the host makes the calls for it. */
const fromCard: string[] = [];
const opened: BrowserContext[] = [];
const githubOpened: string[] = [];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function newPage(
  opts: { width?: number; height?: number; dark?: boolean; reduced?: boolean } = {},
): Promise<{ page: Page; context: BrowserContext }> {
  const context = await browser.newContext({
    viewport: { width: opts.width ?? 1100, height: opts.height ?? 800 },
    colorScheme: opts.dark ? "dark" : "light",
    reducedMotion: opts.reduced ? "reduce" : "no-preference",
  });
  // A pull request opens in a new window: nothing is fetched from GitHub in a test.
  await context.route("https://github.com/**", (route) => {
    githubOpened.push(route.request().url());
    return route.abort();
  });
  opened.push(context);
  const page = await context.newPage();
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

const reads = (id: string, tools = ["kiro_view_activity", "kiro_get_session"]) =>
  server.calls.filter((c) => tools.includes(c.tool) && c.args.sessionId === id);

describe.skipIf(reason !== undefined)("the page in basic-host", () => {
  beforeAll(async () => {
    server = await startFixtureServer();
    host = await startBasicHost(server.url);
    browser = await chromium.launch();
  }, 60_000);

  // A test that fails must not leave its card reading.
  afterEach(async () => {
    await Promise.all(opened.splice(0).map((c) => c.close().catch(() => undefined)));
  });

  afterAll(async () => {
    await browser?.close();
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
    const view = await open(page, host.url, { sessionId: "run" });
    await expect
      .poll(() => view.locator("#title").textContent(), { timeout: 15_000 })
      .toBe("Fix the parser");
    await pw(view.locator("#status")).toHaveText("Running");
    await pw(view.locator(".turn .who")).toHaveText("You");
    await pw(view.locator(".turn .asked")).toContainText("trailing commas");
    await pw(view.locator(".cmd:not([hidden])").first()).toHaveText("npm test -- --run parser");
    await pw(view.locator(".live")).toHaveText("Running");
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
    await pw(view.getByText("Run Command (completed)")).toBeVisible();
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
    const view = await open(page, host.url, { sessionId: "away" });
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
    await expect.poll(() => reads("away").length, { timeout: 3_000 }).toBeGreaterThan(before);
    const back = reads("away").slice(before);
    expect(back.map((c) => c.tool)).toContain("kiro_view_activity");
    expect(back.map((c) => c.tool)).toContain("kiro_get_session");
    await context.close();
  }, 60_000);

  it("shows a turn that GitHub started and ended between two reads", async () => {
    const w = server.world;
    w.add("gh", { title: "Review me" });
    w.startTurn("gh", "T1", "First task");
    w.endTurn("gh", "T1");
    const { page, context } = await newPage();
    const view = await open(page, host.url, { sessionId: "gh" });
    await pw(view.locator(".turn")).toHaveCount(1, { timeout: 15_000 });
    await pw(view.locator(".who.github")).toHaveCount(0);
    w.startTurn("gh", "T2", "A review asked for changes", "github");
    w.step("gh", "T2", "r1", { title: "Read review", command: "gh api reviews" });
    w.say("gh", "T2", "I addressed the comments.");
    w.endTurn("gh", "T2");
    const recordReads = reads("gh", ["kiro_get_session"]).length;
    await view.getByRole("button", { name: "Refresh" }).click();
    await pw(view.locator(".who.github")).toHaveText("GitHub", { timeout: 5_000 });
    await pw(view.locator(".turn").nth(1).locator(".ending")).toContainText("Finished");
    await pw(view.getByText("I addressed the comments.")).toBeVisible();
    expect(reads("gh", ["kiro_get_session"]).length).toBeGreaterThan(recordReads);
    await context.close();
  }, 60_000);

  it("shows a turn that failed, with its reason", async () => {
    const w = server.world;
    w.add("fail", { title: "No key" });
    w.startTurn("fail", "T1", "Review of me/tool#7", "github");
    w.endTurn("fail", "T1", "failed", "No Kiro key can be read for this login");
    const { page, context } = await newPage();
    const view = await open(page, host.url, { sessionId: "fail" });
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
    const view = await open(page, host.url, { sessionId: "stale" });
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
    const view = await open(page, host.url, { sessionId: "gone" });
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
    const second = await open(other.page, host.url, { sessionId: "gone2" });
    await pw(second.locator("#title")).toHaveText("Title from the opening call", {
      timeout: 15_000,
    });
    await pw(second.locator("#notice")).toHaveText("This session was deleted.");
    await context.close();
  }, 60_000);

  it("says that a session cannot be found, and reads no more", async () => {
    server.world.add("theirs", { stranger: true });
    const { page, context } = await newPage();
    const view = await open(page, host.url, { sessionId: "theirs" });
    await pw(view.locator("#title")).toHaveText("Session not found", { timeout: 15_000 });
    await pw(view.locator("#notice")).toContainText("cannot be found");
    const n = reads("theirs").length;
    await sleep(5_000);
    expect(reads("theirs").length).toBe(n);
    await context.close();
  }, 40_000);

  it("stops after two failed reads, says what to do, and Refresh brings it back", async () => {
    server.world.add("flaky", { title: "Flaky" });
    server.failNext("kiro_view_activity", 2, "flaky");
    const { page, context } = await newPage();
    const view = await open(page, host.url, { sessionId: "flaky" });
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
    const view = await open(page, host.url, { sessionId: "html" });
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
    const view = await open(page, host.url, { sessionId: "a11y" });
    await pw(view.locator(".row.step")).toHaveCount(1, { timeout: 15_000 });
    const log = view.locator("#log");
    await pw(log).toHaveAttribute("role", "log");
    await pw(log).toHaveAttribute("aria-live", "polite");
    await pw(log).toHaveAttribute("aria-relevant", "additions");
    await pw(view.locator("#notice")).toHaveAttribute("role", "status");
    const animation = await view
      .locator(".live")
      .evaluate((el) => getComputedStyle(el, "::before").animationName);
    expect(animation).toBe("none");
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
    const view = await open(page, host.url, { sessionId: "long" });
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
    const view = await open(page, host.url, { sessionId: "deep" });
    await pw(view.locator("#earlier")).toHaveText("Earlier activity is in Kiro Web.", {
      timeout: 15_000,
    });
    await pw(view.locator(".row.step")).toHaveCount(200);
    await context.close();
  }, 40_000);

  it("made no request of its own, whatever it showed", () => {
    expect(fromCard).toEqual([]);
  });
});

describe.skipIf(reason !== undefined || SHOTS === undefined)("screenshots", () => {
  const combos = [
    { name: "wide-light", width: 1100, height: 800, dark: false },
    { name: "wide-dark", width: 1100, height: 800, dark: true },
    { name: "phone-light", width: 390, height: 844, dark: false },
    { name: "phone-dark", width: 390, height: 844, dark: true },
  ];

  beforeAll(async () => {
    server = await startFixtureServer();
    host = await startBasicHost(server.url);
    browser = await chromium.launch();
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
    await browser?.close();
    await host?.stop();
    await server?.close();
  });

  for (const combo of combos) {
    it(`takes ${combo.name}`, async () => {
      mkdirSync(SHOTS as string, { recursive: true });
      for (const state of ["running", "completed", "failed", "github", "deleted"]) {
        const { page, context } = await newPage(combo);
        const view = await open(page, host.url, { sessionId: state });
        await view.locator("#fresh").filter({ hasText: "Updated" }).waitFor({ timeout: 15_000 });
        await view.locator("#title").waitFor();
        await sleep(800);
        // The host animates the card's height.
        await page.screenshot({ path: join(SHOTS as string, `${state}-${combo.name}.png`) });
        await context.close();
      }
    }, 120_000);
  }
});

// Keep the helper imported for readers of the file: the card is always the host's inner frame.
void viewOf;
