/**
 * Deleting a session from the card in the plain host (card-host.ts: the web client of the MCP
 * Inspector as it is published, full screen), against the fixture server (task 3.3): the last line of the page, "Delete this session", opens a box that
 * says what is lost and only what is there, Delete now makes one call, and Keep it closes it.
 * Opening changes nothing on the server. Closing it, or a change of what would be lost, closes it,
 * and a tap that comes after that deletes nothing. A double tap on the line, a double tap on Delete
 * now and an Enter held down reach the server once at most. A lost answer is settled by the next
 * read, a refusal is said, a second card and one opened again show the session as being deleted or
 * deleted and offer nothing, and a server whose activity has no `deleting` offers no delete.
 *
 * A test asks for the script that stands between the card and the host only when it is about a
 * host that behaves in a certain way: a frame of a given width (the touch tests at 320, 390 and
 * 900 pixels, nothing moving above the line at 390 and at 200% text, the screenshots), or a host
 * that takes notes for the model (the note that names the delete). Every other test runs in the
 * plain host.
 *
 * It runs when the Inspector is installed and Playwright has a Chromium, and is skipped, with the
 * reason, when not (docs/testing.md). With KIRO_REMOTE_SCREENSHOTS=<folder> it also writes the screenshots
 * of the task. Real time: the page reads every 3 seconds while a call is out.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect as pw } from "@playwright/test";
import type { BrowserContext, FrameLocator, Page } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type Card, type CardHost, startCardHost, whyNotHere } from "./card-host.ts";
import { type FixtureServer, startFixtureServer } from "./fixture-server.ts";
import type { FixtureSession } from "./fixture-world.ts";

const reason = whyNotHere();
if (reason) {
  console.warn(`The browser test of the delete is skipped: ${reason}`);
}
const SHOTS = process.env.KIRO_REMOTE_SCREENSHOTS;

let server: FixtureServer;
let host: CardHost;
const opened: BrowserContext[] = [];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The card that a page belongs to, so that a helper can take the page the test already holds. */
const cards = new WeakMap<Page, Card>();
const cardOf = (page: Page): Card => cards.get(page) as Card;

/**
 * A card in the plain host (the Inspector as it is published, full screen), or, for a test that is
 * about a frame of a given width, in the host with the script that gives it that width.
 */
async function newPage(
  opts: { width?: number; height?: number; dark?: boolean; touch?: boolean } = {},
): Promise<{ page: Page; context: BrowserContext }> {
  const sized = opts.width !== undefined || opts.height !== undefined;
  const made = await host.newCard(sized ? opts : { plain: true, ...opts });
  opened.push(made.context);
  cards.set(made.page, made);
  return { page: made.page, context: made.context };
}

const open = (page: Page, args: Record<string, unknown>): Promise<FrameLocator> =>
  cardOf(page).open(args);
const settled = (page: Page): Promise<void> => cardOf(page).settled();

/** What a session has that a delete would end. */
interface Has {
  turn?: boolean;
  prompts?: number;
  waits?: number;
  links?: number;
}

/** A session of me/tool, with what a delete would end. */
function session(id: string, has: Has = {}, over: Partial<FixtureSession> = {}) {
  server.world.add(id, {
    title: "Fix the parser",
    repos: ["me/tool", "me/docs"],
    links: Array.from({ length: has.links ?? 0 }, (_, i) => ({
      repo: "me/tool",
      number: 20 + i,
      prState: "open",
    })),
    waits: Array.from({ length: has.waits ?? 0 }, (_, i) => ({ repo: "me/docs", number: 30 + i })),
    ...over,
  });
  if (has.turn) {
    server.world.startTurn(id, "T1", "Fix the parser so that it accepts trailing commas");
    server.world.step(id, "T1", "a", { title: "Fetch notes" });
  }
  for (let i = 0; i < (has.prompts ?? 0); i++) {
    server.world.queuePrompt(id, `Q${i + 1}`, `Then do the next thing ${i + 1}`);
  }
  // A session of another status than the turn's gives it.
  if (over.status !== undefined) {
    server.world.get(id).status = over.status;
  }
}

/** Open the card on a session and wait for its delete line. */
async function card(id: string, opts: Parameters<typeof newPage>[0] = {}) {
  const { page, context } = await newPage(opts);
  const view = await open(page, { sessionId: id });
  await pw(view.locator("#del-panel")).toBeVisible({ timeout: 15_000 });
  await settled(page);
  return { page, context, view };
}

const summary = (view: FrameLocator) => view.locator("#del-summary");
const now = (view: FrameLocator) => view.locator("#del-now");
const keep = (view: FrameLocator) => view.locator("#del-keep");
const words = (view: FrameLocator) => view.locator("#del-place-words");
const isOpen = (view: FrameLocator) =>
  view.locator("#del-panel").evaluate((d: HTMLDetailsElement) => d.open);
const deletesOf = (id: string) =>
  server.calls.filter((c) => c.tool === "kiro_delete_session" && c.args.sessionId === id);
/** The deletes that the server took, which a replay of a key is not. */
const takenOf = (id: string) => server.world.deletes.filter((d) => d.sessionId === id);
/** The same id for the focus: what has the keyboard now, inside the card. */
const focused = (view: FrameLocator) =>
  view.locator("body").evaluate(() => document.activeElement?.id ?? "");

/**
 * Press Delete now as a person does: once it is there, and after the card has held still. Delete
 * now takes a pointer press only when the card's height has not changed for 700 ms.
 */
async function pressNow(view: FrameLocator) {
  await pw(now(view)).toBeVisible({ timeout: 10_000 });
  await sleep(800);
  await now(view).click();
}

/** A finger on the screen at a page point, held for `holdMs`: touchstart, then touchend. */
async function touch(page: Page, x: number, y: number, holdMs = 60) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x, y }],
  });
  await sleep(holdMs);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await cdp.detach();
}

/** Scroll the card up by `px` and a little more, from where it is (not past its top). */
const scrollUp = (view: FrameLocator, px: number) =>
  view.locator("body").evaluate((_, by) => scrollBy(0, -by - 2), px);

/**
 * A point of the page where a tap lands on the card: inside the box of the card's frame, which is
 * smaller than the host's window. A tap outside it would delete nothing for the wrong reason.
 */
async function expectInFrame(page: Page, at: { x: number; y: number }) {
  const frame = await page.locator("iframe[data-card-frame]").boundingBox();
  expect(frame, "the card's frame").not.toBeNull();
  const f = frame as { x: number; y: number; width: number; height: number };
  expect(at.x, "inside the card's frame").toBeGreaterThan(f.x);
  expect(at.x, "inside the card's frame").toBeLessThan(f.x + f.width);
  expect(at.y, "inside the card's frame").toBeGreaterThan(f.y);
  expect(at.y, "inside the card's frame").toBeLessThan(f.y + f.height);
}

interface Box {
  x: number;
  y: number;
  top: number;
  left: number;
  width: number;
  height: number;
}

const centre = async (l: ReturnType<FrameLocator["locator"]>): Promise<Box> => {
  const b = await l.boundingBox();
  if (!b) {
    throw new Error("not on screen");
  }
  return {
    x: b.x + b.width / 2,
    y: b.y + b.height / 2,
    top: b.y,
    left: b.x,
    width: b.width,
    height: b.height,
  };
};

/**
 * A point inside `source` that is on `target` once everything from `source` down has moved up by
 * `shift` pixels, or null when there is none: where a finger aimed at `source` lifts on `target`.
 */
function aimAcross(source: Box, target: Box, shift: number): { x: number; y: number } | null {
  const lo = Math.max(source.top, target.top - shift) + 2;
  const hi = Math.min(source.top + source.height, target.top + target.height - shift) - 2;
  const left = Math.max(source.left, target.left) + 2;
  const right = Math.min(source.left + source.width, target.left + target.width) - 2;
  return lo < hi && left < right ? { x: (left + right) / 2, y: (lo + hi) / 2 } : null;
}

const LOST_ALL = "The transcript, one waiting prompt and one wait for a pull request are lost.";
const STAYS = "What Kiro has pushed to GitHub stays there.";

describe.skipIf(reason !== undefined)("deleting a session in the plain host", () => {
  beforeAll(async () => {
    server = await startFixtureServer();
    host = await startCardHost(server.url, "modern");
  }, 60_000);

  afterEach(async () => {
    server.world.github = "on";
    server.world.withoutDeleting = false;
    for (const s of server.world.sessions.values()) {
      s.links = [];
    }
    await Promise.all(opened.splice(0).map((c) => c.close().catch(() => undefined)));
  });

  afterAll(async () => {
    await host?.stop();
    await server?.close();
  });

  it("is the last line of the page, below the pull requests, and quiet until opened", async () => {
    session("closed");
    const { view } = await card("closed");
    await pw(summary(view)).toHaveText("Delete this session");
    await pw(now(view)).toBeHidden();
    await pw(keep(view)).toBeHidden();
    await pw(view.locator("#del-place")).toBeHidden();
    const order = await view.locator("body").evaluate(() => {
      const top = (id: string) => document.getElementById(id)?.getBoundingClientRect().top ?? -1;
      return { prs: top("pr-summary"), del: top("del-summary"), foot: top("refresh") };
    });
    expect(order.del).toBeGreaterThan(order.prs);
    expect(order.prs).toBeGreaterThan(order.foot);
    expect(deletesOf("closed")).toHaveLength(0);
  }, 60_000);

  it("says only what is there: a turn, a waiting prompt, a wait, and a link that is not lost", async () => {
    const cases: Array<[string, Has, string | null, string]> = [
      ["nothing", {}, null, "The transcript is lost."],
      ["a-turn", { turn: true }, "Kiro stops at once.", "The transcript is lost."],
      ["a-prompt", { prompts: 1 }, null, "The transcript and one waiting prompt are lost."],
      ["two-prompts", { prompts: 2 }, null, "The transcript and 2 waiting prompts are lost."],
      ["a-wait", { waits: 1 }, null, "The transcript and one wait for a pull request are lost."],
      ["a-link", { links: 1 }, null, "The transcript is lost."],
      ["all", { turn: true, prompts: 1, waits: 1, links: 1 }, "Kiro stops at once.", LOST_ALL],
    ];
    for (const [id, has, stops, lost] of cases) {
      session(id, has);
      const { view, context } = await card(id);
      await summary(view).click();
      await pw(now(view)).toBeVisible();
      await pw(view.locator("#del-lost")).toHaveText(lost);
      await pw(view.locator("#del-stays")).toHaveText(STAYS);
      if (stops === null) {
        await pw(view.locator("#del-stops")).toBeHidden();
      } else {
        await pw(view.locator("#del-stops")).toHaveText(stops);
      }
      await pw(keep(view)).toBeVisible();
      // Opening changed nothing on the server.
      expect(deletesOf(id)).toHaveLength(0);
      await context.close();
    }
  }, 120_000);

  it("keeps the focus on the line when it opens, and Keep it closes it and returns there", async () => {
    session("keep");
    const { view } = await card("keep");
    await summary(view).click();
    await pw(now(view)).toBeVisible();
    expect(await focused(view)).toBe("del-summary");
    await keep(view).click();
    await pw(now(view)).toBeHidden();
    expect(await isOpen(view)).toBe(false);
    expect(await focused(view)).toBe("del-summary");
    await sleep(500);
    expect(deletesOf("keep")).toHaveLength(0);
    // The line opens again, and closes with a second click on it.
    await summary(view).click();
    await pw(now(view)).toBeVisible();
    await summary(view).click();
    await pw(now(view)).toBeHidden();
  }, 60_000);

  it("deletes with one call, says Being deleted, takes every action away, and then says that it is deleted", async () => {
    session("delete", { turn: true, prompts: 1, waits: 1, links: 1 });
    const { view } = await card("delete");
    await pw(view.locator("#compose")).toBeVisible();
    await summary(view).click();
    await pressNow(view);
    await pw(view.locator("#status")).toHaveText("Being deleted", { timeout: 10_000 });
    await pw(view.locator("#del-panel")).toBeHidden();
    await pw(view.locator("#compose")).toBeHidden();
    await pw(view.locator("#pr-panel")).toBeHidden();
    await pw(view.locator("#pulls button:visible")).toHaveCount(0);
    await pw(view.locator("#notice")).toHaveText("This session is being deleted.");
    expect(deletesOf("delete")).toHaveLength(1);
    expect(takenOf("delete")).toHaveLength(1);
    expect(deletesOf("delete")[0]?.args.idempotencyKey).toMatch(/^view\.[0-9a-f]{32}$/);
    server.world.remove("delete");
    await pw(view.locator("#notice")).toHaveText("This session was deleted.", { timeout: 15_000 });
    await pw(view.locator("#status")).toHaveText("Deleted");
    await pw(view.locator("#del")).toBeHidden();
    expect(deletesOf("delete")).toHaveLength(1);
  }, 90_000);

  it("deletes a failed session too", async () => {
    session("failed", {}, { status: "failed" });
    const { view } = await card("failed");
    await pw(view.locator("#compose")).toBeHidden();
    await summary(view).click();
    await pw(view.locator("#del-lost")).toHaveText("The transcript is lost.");
    await pressNow(view);
    await pw(view.locator("#status")).toHaveText("Being deleted", { timeout: 10_000 });
    expect(takenOf("failed")).toHaveLength(1);
  }, 60_000);

  it("puts Delete now below the line, never under the finger that opened it", async () => {
    session("double-line");
    // The double click and the double tap on the line are pressed in every-button.test.ts.
    const touch = await card("double-line", { width: 390, height: 844, touch: true });
    await touch.view.locator("#del-summary").tap();
    await pw(now(touch.view)).toBeVisible();
    const b = await now(touch.view).boundingBox();
    const s = await touch.view.locator("#del-summary").boundingBox();
    expect((b?.y ?? 0) >= (s?.y ?? 0) + (s?.height ?? 0)).toBe(true);
    expect(deletesOf("double-line")).toHaveLength(0);
  }, 60_000);

  it("closes when a turn starts, says so, and a tap at that moment deletes nothing", async () => {
    session("turn-starts");
    const { page, view } = await card("turn-starts");
    await summary(view).click();
    await pw(now(view)).toBeVisible();
    await pw(view.locator("#del-stops")).toBeHidden();
    const box = await now(view).boundingBox();
    server.world.startTurn("turn-starts", "T1", "A turn that GitHub started");
    await view.locator("#refresh").click();
    await pw(now(view)).toBeHidden({ timeout: 10_000 });
    expect(await isOpen(view)).toBe(false);
    await pw(view.locator("#del-changed")).toHaveText(
      "What would be lost changed, so the delete was closed. Open it again to read it.",
    );
    // The tap that was on its way lands where the button was.
    await page.mouse.click((box?.x ?? 0) + 10, (box?.y ?? 0) + 10);
    await sleep(500);
    expect(deletesOf("turn-starts")).toHaveLength(0);
    // Opened again by the person, it says what is lost now.
    await summary(view).click();
    await pw(view.locator("#del-stops")).toHaveText("Kiro stops at once.");
    await pw(view.locator("#del-changed")).toBeHidden();
  }, 60_000);

  it("closes when a prompt is queued, and when a wait is made or removed", async () => {
    session("queue-grows", {}, {});
    const { view } = await card("queue-grows");
    await summary(view).click();
    await pw(view.locator("#del-lost")).toHaveText("The transcript is lost.");
    server.world.queuePrompt("queue-grows", "Q1", "Do the next thing");
    await view.locator("#refresh").click();
    await pw(now(view)).toBeHidden({ timeout: 10_000 });
    await pw(view.locator("#del-changed")).toBeVisible();
    await summary(view).click();
    await pw(view.locator("#del-lost")).toHaveText(
      "The transcript and one waiting prompt are lost.",
    );
    server.world.get("queue-grows").waits.push({ repo: "me/docs", number: 3 });
    await view.locator("#refresh").click();
    await pw(now(view)).toBeHidden({ timeout: 10_000 });
    expect(deletesOf("queue-grows")).toHaveLength(0);
  }, 60_000);

  it("closes when the person leaves the session and returns to it", async () => {
    server.world.listAdd("away", 5, { title: "Away" });
    session("away", { prompts: 1 });
    const { page, context } = await newPage();
    const view = await open(page, {});
    await view.locator("button.srow", { hasText: "Away" }).click();
    await pw(view.locator("#del-panel")).toBeVisible({ timeout: 15_000 });
    await summary(view).click();
    await pw(now(view)).toBeVisible();
    await view.locator("#back").click();
    await view.locator("button.srow", { hasText: "Away" }).click();
    await pw(view.locator("#del-panel")).toBeVisible({ timeout: 15_000 });
    expect(await isOpen(view)).toBe(false);
    await pw(now(view)).toBeHidden();
    expect(deletesOf("away")).toHaveLength(0);
    await context.close();
  }, 60_000);

  it("settles a lost answer by the next read when the delete was carried out", async () => {
    session("lost-after", { turn: true });
    const { view } = await card("lost-after");
    server.dropNext("kiro_delete_session", true);
    await summary(view).click();
    await pressNow(view);
    // The next read finds the session being deleted: the click is accepted, and says nothing more.
    await pw(view.locator("#status")).toHaveText("Being deleted", { timeout: 20_000 });
    await pw(view.locator("#del-place")).toBeHidden();
    // The host's transport may send a request again after a cut connection: it is the same key,
    // and the server carries the delete out once.
    expect(takenOf("lost-after")).toHaveLength(1);
    expect(new Set(deletesOf("lost-after").map((c) => c.args.idempotencyKey)).size).toBe(1);
  }, 60_000);

  it("is not confirmed when the answer is lost before it was carried out, and Try again uses the same key", async () => {
    session("lost-before");
    const { view } = await card("lost-before");
    server.dropNext("kiro_delete_session", false, 100);
    await summary(view).click();
    await pressNow(view);
    await pw(words(view)).toContainText("No answer came, so the session may be being deleted", {
      timeout: 30_000,
    });
    server.stopDropping("kiro_delete_session");
    await pw(view.locator("#del-place-buttons button")).toHaveText(["Try again", "Discard"]);
    await pw(view.locator("#del-panel")).toBeHidden();
    expect(takenOf("lost-before")).toHaveLength(0);
    await view.locator('#del-place-buttons button[data-act="retry"]').click();
    await pw(view.locator("#status")).toHaveText("Being deleted", { timeout: 20_000 });
    // The cut calls never reached the handler: the fixture keeps them apart.
    const cut = server.dropped.filter(
      (c) => c.tool === "kiro_delete_session" && c.args.sessionId === "lost-before",
    );
    const calls = [...cut, ...deletesOf("lost-before")];
    expect(cut.length).toBeGreaterThanOrEqual(1);
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(new Set(calls.map((c) => c.args.idempotencyKey)).size).toBe(1);
    expect(takenOf("lost-before")).toHaveLength(1);
  }, 60_000);

  it("says a refusal in words, offers the delete again, and uses a new key for it", async () => {
    session("refused");
    const { view } = await card("refused");
    server.refuseNext("kiro_delete_session", "forbidden");
    await summary(view).click();
    await pressNow(view);
    await pw(words(view)).toHaveText("Not deleted: this login may not delete it.", {
      timeout: 10_000,
    });
    await pw(view.locator("#del-panel")).toBeVisible();
    expect(await isOpen(view)).toBe(false);
    await pw(view.locator("#status")).not.toHaveText("Being deleted");
    // An error with a reason that the card has no words for: the server's own words are shown.
    server.refuseNext("kiro_delete_session", "session is busy and whenBusy=reject");
    await summary(view).click();
    await pressNow(view);
    await pw(view.locator("#del-place-detail")).toHaveText(
      "The server said: session is busy and whenBusy=reject",
      { timeout: 10_000 },
    );
    await view.locator('#del-place-buttons button[data-act="dismiss"]').click();
    await pw(view.locator("#del-place")).toBeHidden();
    await summary(view).click();
    await pressNow(view);
    await pw(view.locator("#status")).toHaveText("Being deleted", { timeout: 10_000 });
    const keys = deletesOf("refused").map((c) => c.args.idempotencyKey);
    expect(new Set(keys).size).toBe(3);
  }, 90_000);

  it("says that the session is being deleted for a follow-up and a pull request refused so", async () => {
    session("racing", { turn: true });
    const { view } = await card("racing");
    const text = "session_deleting: session racing is being deleted, so nothing else can change it";
    server.refuseNext("kiro_send_prompt", text);
    await view.locator("#compose-text").fill("one more thing");
    await view.locator("#compose-send").click();
    await pw(view.locator(".fu-words")).toHaveText("Not sent. The session is being deleted.", {
      timeout: 10_000,
    });
    server.refuseNext("kiro_link_pull_request", text);
    await view.locator("#pr-summary").click();
    await view.locator("#pr-field").fill("me/tool#7");
    await view.locator("#pr-link").click();
    await pw(view.locator("#pr-place-words")).toHaveText(
      "Not linked me/tool#7: the session is being deleted.",
      { timeout: 10_000 },
    );
  }, 60_000);

  it("shows a second card on the same session as being deleted, with nothing to do", async () => {
    session("two-cards", { turn: true, prompts: 1 });
    const first = await card("two-cards");
    const second = await card("two-cards");
    await summary(second.view).click();
    await pw(now(second.view)).toBeVisible();
    await summary(first.view).click();
    await pressNow(first.view);
    await pw(first.view.locator("#status")).toHaveText("Being deleted", { timeout: 10_000 });
    // The second card learns of it by a read: its box closes with the line, and nothing is offered.
    await second.view.locator("#refresh").click();
    await pw(second.view.locator("#status")).toHaveText("Being deleted", { timeout: 10_000 });
    await pw(second.view.locator("#del")).toBeHidden();
    await pw(second.view.locator("#compose")).toBeHidden();
    await pw(second.view.locator("#pr-panel")).toBeHidden();
    await pw(now(second.view)).toBeHidden();
    expect(deletesOf("two-cards")).toHaveLength(1);
  }, 90_000);

  it("shows a card that is opened again while the session is deleted, or being deleted, with nothing to do", async () => {
    session("again", { turn: true });
    server.world.get("again").deleting = true;
    const during = await newPage();
    const viewDuring = await open(during.page, { sessionId: "again" });
    await pw(viewDuring.locator("#status")).toHaveText("Being deleted", { timeout: 15_000 });
    await pw(viewDuring.locator("#notice")).toHaveText("This session is being deleted.");
    await pw(viewDuring.locator("#del")).toBeHidden();
    await pw(viewDuring.locator("#compose")).toBeHidden();
    server.world.remove("again");
    const after = await newPage();
    const viewAfter = await open(after.page, { sessionId: "again" });
    await pw(viewAfter.locator("#notice")).toHaveText("This session was deleted.", {
      timeout: 15_000,
    });
    await pw(viewAfter.locator("#del")).toBeHidden();
    expect(deletesOf("again")).toHaveLength(0);
  }, 60_000);

  it("ends in the same place when the session is deleted by someone else while the answer is lost", async () => {
    session("someone-else", { prompts: 1 });
    const { view } = await card("someone-else");
    server.dropNext("kiro_delete_session", false, 100);
    await summary(view).click();
    await pressNow(view);
    await pw(words(view)).toContainText("No answer came", { timeout: 30_000 });
    server.stopDropping("kiro_delete_session");
    server.world.remove("someone-else");
    await pw(view.locator("#notice")).toHaveText("This session was deleted.", { timeout: 20_000 });
    await pw(view.locator("#del-place")).toBeHidden();
    await pw(view.locator("#del")).toBeHidden();
  }, 60_000);

  it("offers no delete on a server whose activity has no `deleting`, and the rest as before", async () => {
    server.world.withoutDeleting = true;
    session("old-server", { prompts: 1 });
    const { page, context } = await newPage();
    const view = await open(page, { sessionId: "old-server" });
    await pw(view.locator("#compose")).toBeVisible({ timeout: 15_000 });
    await pw(view.locator("#pr-panel")).toBeVisible();
    await sleep(500);
    await pw(view.locator("#del")).toBeHidden();
    await pw(summary(view)).toBeHidden();
    expect(deletesOf("old-server")).toHaveLength(0);
    await context.close();
  }, 60_000);

  it("moves nothing above it: not when it opens, closes or changes, at 900 and 390 pixels, and with text at 200%", async () => {
    // 900 pixels is only a desktop width: the plain host's full screen (1008 pixels) is one. The
    // phone is a frame of a given width, which the script gives.
    for (const [name, opts, big, fits] of [
      ["wide", {}, false, 1008],
      ["phone", { width: 390, height: 844, touch: true }, false, 390],
      ["phone-200", { width: 390, height: 844, touch: true }, true, 390],
    ] as const) {
      const id = `still-${name}`;
      session(id, { turn: true, prompts: 1, waits: 1, links: 1 });
      const { view } = await card(id, opts);
      if (big) {
        await view.locator("body").evaluate(() => {
          document.body.style.fontSize = "28px";
        });
      }
      const above = () =>
        view.locator("body").evaluate(() => {
          const out: Record<string, number> = {};
          for (const el of Array.from(document.querySelectorAll<HTMLElement>("[id]"))) {
            const own = el.closest("#del");
            if (own || el.id === "announce" || el.id === "notice") {
              continue;
            }
            const r = el.getBoundingClientRect();
            if (r.width > 0) {
              out[el.id] = Math.round(r.top + scrollY);
            }
          }
          return out;
        });
      const before = await above();
      await summary(view).click();
      await pw(now(view)).toBeVisible();
      expect(await above(), `${name}: opening`).toEqual(before);
      await keep(view).click();
      await pw(now(view)).toBeHidden();
      expect(await above(), `${name}: closing`).toEqual(before);
      await summary(view).click();
      await pw(now(view)).toBeVisible({ timeout: 10_000 });
      server.world.queuePrompt(id, "Q9", "One more");
      await view.locator("#refresh").click();
      await pw(view.locator("#del-changed")).toBeVisible({ timeout: 10_000 });
      expect(await above(), `${name}: a change`).toEqual(before);
      // The buttons fit the card.
      await summary(view).click();
      for (const b of [now(view), keep(view)]) {
        const { right, frame } = await b.evaluate((el) => ({
          right: el.getBoundingClientRect().right,
          frame: innerWidth,
        }));
        expect(frame).toBe(fits);
        expect(right).toBeLessThanOrEqual(fits);
      }
      server.world.get(id).queue = [];
    }
  }, 180_000);
});

/** A fresh server and host for a describe of its own. */
function serve() {
  beforeAll(async () => {
    server = await startFixtureServer();
    host = await startCardHost(server.url, "modern");
  }, 60_000);
  afterEach(async () => {
    await Promise.all(opened.splice(0).map((c) => c.close().catch(() => undefined)));
  });
  afterAll(async () => {
    await host?.stop();
    await server?.close();
  });
}

describe.skipIf(reason !== undefined)("a tap that is not aimed at Delete now", () => {
  serve();
  const widths = [
    { name: "320", width: 320, height: 700 },
    { name: "390", width: 390, height: 844 },
    { name: "900", width: 900, height: 1400 },
  ];

  for (const w of widths) {
    it(`deletes nothing when the page jumps at the touch that closes the box, at ${w.name}`, async () => {
      const id = `jump-${w.name}`;
      session(id, {}, { status: "failed" });
      const { page, context } = await newPage({ width: w.width, height: w.height, touch: true });
      // The card's clock runs an hour on, so that it stops reading and asks for a touch.
      await context.clock.install();
      const view = await open(page, { sessionId: id });
      await pw(view.locator("#del-panel")).toBeVisible({ timeout: 15_000 });
      await summary(view).tap();
      await pw(now(view)).toBeVisible({ timeout: 10_000 });
      await context.clock.fastForward("01:01:00");
      await pw(view.locator("#notice")).toContainText("Touch the card", { timeout: 10_000 });
      await settled(page).catch(() => undefined);
      await now(view).scrollIntoViewIfNeeded();
      await context.clock.resume();
      await sleep(300);
      // The touch takes the notice away, the page moves up, and the finger lifts where Delete now is.
      const notice = await centre(view.locator("#notice"));
      const line = await centre(summary(view));
      const aim = aimAcross(line, await centre(now(view)), notice.height + 8);
      if (w.width < 900) {
        expect(aim, "a point on the line that lifts on Delete now").not.toBeNull();
      }
      const at = aim ?? line;
      await expectInFrame(page, at ?? line);
      await touch(page, at?.x ?? 0, at?.y ?? 0, 120);
      await sleep(800);
      expect(deletesOf(id)).toHaveLength(0);
    }, 90_000);

    it(`deletes nothing for a double tap on Dismiss of a refused link with the box open, at ${w.name}`, async () => {
      const id = `dismiss-${w.name}`;
      session(id);
      server.refuseNext("kiro_link_pull_request", "repos not permitted: other/repo");
      const { page, view } = await card(id, { width: w.width, height: w.height, touch: true });
      await view.locator("#pr-summary").tap();
      await view.locator("#pr-field").fill("other/repo#3");
      await view.locator("#pr-link").tap();
      await pw(view.locator("#pr-place-words")).toContainText("Not linked", { timeout: 10_000 });
      await view.locator("#pr-summary").tap();
      await summary(view).tap();
      await pw(now(view)).toBeVisible({ timeout: 10_000 });
      await sleep(900);
      await settled(page).catch(() => undefined);
      await now(view).scrollIntoViewIfNeeded();
      await sleep(300);
      // A card that is scrolled to its end takes back the height of a part above it that goes, by
      // scrolling, and nothing then moves under the finger. The person has scrolled up a little, as
      // a frame that grows with the card would show it.
      await scrollUp(view, (await centre(view.locator("#pr-place"))).height + 6);
      await sleep(200);
      const place = await centre(view.locator("#pr-place"));
      const dismiss = await centre(view.locator('#pr-place-buttons button[data-act="dismiss"]'));
      // A point on Dismiss that, once the place has gone, is on Delete now; else the middle of it
      // (at 390 and 900 the refusal's words take one line less here, and no such point is left).
      const at = aimAcross(dismiss, await centre(now(view)), place.height + 6) ?? dismiss;
      if (w.width === 320) {
        expect(aimAcross(dismiss, await centre(now(view)), place.height + 6)).not.toBeNull();
      }
      await expectInFrame(page, at);
      await touch(page, at.x, at.y);
      await sleep(200);
      await touch(page, at.x, at.y);
      await sleep(800);
      await pw(view.locator("#pr-place")).toBeHidden();
      expect(deletesOf(id)).toHaveLength(0);
    }, 90_000);

    it(`deletes nothing when a read settles an unlink with the box open, with a finger down or a tap just after, at ${w.name}`, async () => {
      for (const how of ["finger-down", "tap-after"] as const) {
        const id = `settle-${how}-${w.name}`;
        session(id, { links: 1 });
        const { page, view } = await card(id, { width: w.width, height: w.height, touch: true });
        server.dropNext("kiro_unlink_pull_request", false, 100);
        await view.locator('#pulls button[data-act="unlink"]').tap();
        await pw(view.locator("#pr-place-words")).toContainText("may be unlinked", {
          timeout: 20_000,
        });
        server.stopDropping("kiro_unlink_pull_request");
        await summary(view).tap();
        await pw(now(view)).toBeVisible({ timeout: 10_000 });
        await settled(page).catch(() => undefined);
        await now(view).scrollIntoViewIfNeeded();
        await sleep(300);
        const place = await centre(view.locator("#pr-place"));
        const button = await centre(now(view));
        // Where Delete now will be once the place has gone.
        const after = { x: button.x, y: button.y - (place.height + 6) };
        await expectInFrame(page, after);
        const cdp = await page.context().newCDPSession(page);
        // The unlink was carried out after all, elsewhere: the next read settles the click.
        server.world.get(id).links = [];
        if (how === "finger-down") {
          await cdp.send("Input.dispatchTouchEvent", {
            type: "touchStart",
            touchPoints: [after],
          });
        }
        // The fast reads settle the click: the place goes.
        await pw(view.locator("#pr-place")).toBeHidden({ timeout: 15_000 });
        if (how === "finger-down") {
          await sleep(100);
          await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        } else {
          const moved = await centre(now(view));
          await touch(page, moved.x, moved.y);
        }
        await cdp.detach();
        await sleep(800);
        expect(deletesOf(id), how).toHaveLength(0);
      }
    }, 120_000);

    it(`deletes once for a tap aimed at Delete now, and once for Enter held down, at ${w.name}`, async () => {
      const id = `aimed-${w.name}`;
      session(id);
      const { page, view } = await card(id, { width: w.width, height: w.height, touch: true });
      await summary(view).tap();
      await pw(now(view)).toBeVisible({ timeout: 10_000 });
      await now(view).scrollIntoViewIfNeeded();
      await sleep(800);
      const at = await centre(now(view));
      await expectInFrame(page, at);
      await touch(page, at.x, at.y);
      await pw(view.locator("#status")).toHaveText("Being deleted", { timeout: 10_000 });
      expect(deletesOf(id)).toHaveLength(1);

      const keyId = `keys-${w.name}`;
      session(keyId);
      const k = await card(keyId, { width: w.width, height: w.height, touch: true });
      await summary(k.view).focus();
      await k.page.keyboard.press("Enter");
      await pw(now(k.view)).toBeVisible({ timeout: 10_000 });
      await now(k.view).focus();
      // At once, without waiting for the card to hold still: a key has no finger to land.
      for (let i = 0; i < 6; i++) {
        await k.page.keyboard.down("Enter");
      }
      await k.page.keyboard.up("Enter");
      await pw(k.view.locator("#status")).toHaveText("Being deleted", { timeout: 10_000 });
      await sleep(500);
      expect(deletesOf(keyId)).toHaveLength(1);
    }, 90_000);
  }
});

describe.skipIf(reason !== undefined)("a box that is opened reads what would be lost", () => {
  serve();

  it("names a wait made elsewhere since the last read", async () => {
    session("wait-elsewhere");
    const { view } = await card("wait-elsewhere");
    await sleep(500);
    server.world.get("wait-elsewhere").waits.push({ repo: "me/docs", number: 3 });
    await summary(view).click();
    await pw(view.locator("#del-lost")).toHaveText(
      "The transcript and one wait for a pull request are lost.",
      { timeout: 10_000 },
    );
    await pw(now(view)).toBeVisible();
  }, 60_000);

  it("says that Kiro stops at once for a turn started elsewhere since the last read", async () => {
    session("turn-elsewhere");
    const { view } = await card("turn-elsewhere");
    await sleep(500);
    server.world.startTurn("turn-elsewhere", "T9", "A turn from the chat");
    await summary(view).click();
    await pw(view.locator("#del-stops")).toHaveText("Kiro stops at once.", { timeout: 10_000 });
    await pw(now(view)).toBeVisible();
  }, 60_000);

  it("says Reading with Keep it alone while an answer takes 3 seconds", async () => {
    session("slow");
    const { view } = await card("slow");
    await sleep(500);
    server.delayNext("kiro_get_session", 3_000, (a) => a.sessionId === "slow");
    await summary(view).click();
    await pw(view.locator("#del-lost")).toHaveText("Reading what would be lost\u2026");
    await pw(now(view)).toBeHidden();
    await pw(keep(view)).toBeVisible();
    await pw(view.locator("#del-stays")).toBeHidden();
    await sleep(1_500);
    await pw(now(view)).toBeHidden();
    await pw(view.locator("#del-lost")).toHaveText("The transcript is lost.", { timeout: 10_000 });
    await pw(now(view)).toBeVisible();
  }, 60_000);

  it("offers no Delete now while the reads fail after the session was left and opened again", async () => {
    server.world.listAdd("failing", 5, { title: "Failing" });
    session("failing", { prompts: 1 });
    const { page, context } = await newPage();
    const view = await open(page, {});
    await view.locator("button.srow", { hasText: "Failing" }).click();
    await pw(view.locator("#del-panel")).toBeVisible({ timeout: 15_000 });
    await view.locator("#back").click();
    server.world.get("failing").waits.push({ repo: "me/docs", number: 3 });
    server.failNext("kiro_view_activity", 100, "failing");
    server.failNext("kiro_get_session", 100, "failing");
    await view.locator("button.srow", { hasText: "Failing" }).click();
    await pw(view.locator("#del-panel")).toBeVisible({ timeout: 15_000 });
    await summary(view).click();
    await pw(view.locator("#del-lost")).toHaveText(
      "What would be lost could not be read. The card tries again.",
      { timeout: 15_000 },
    );
    await pw(now(view)).toBeHidden();
    server.failNext("kiro_view_activity", 0, "failing");
    server.failNext("kiro_get_session", 0, "failing");
    // The card stops after reads that fail, and Refresh reads again; a read that works brings it.
    await view.locator("#refresh").click();
    await pw(view.locator("#del-lost")).toHaveText(
      "The transcript, one waiting prompt and one wait for a pull request are lost.",
      { timeout: 30_000 },
    );
    await pw(now(view)).toBeVisible();
    expect(deletesOf("failing")).toHaveLength(0);
    await context.close();
  }, 90_000);
});

describe.skipIf(reason !== undefined)("a session that is gone shows no click of the delete", () => {
  serve();

  it("says only Deleted when it was deleted elsewhere before the card read it", async () => {
    session("raced");
    const { view } = await card("raced");
    await summary(view).click();
    await pw(now(view)).toBeVisible({ timeout: 10_000 });
    server.world.remove("raced");
    await sleep(800);
    // The card may have read it already, and then there is nothing to press.
    await now(view)
      .click({ timeout: 2_000 })
      .catch(() => undefined);
    await pw(view.locator("#notice")).toHaveText("This session was deleted.", { timeout: 20_000 });
    await pw(view.locator("#del-place")).toBeHidden();
    await pw(view.locator("#del")).toBeHidden();
  }, 60_000);

  it("says that a delete Kiro never confirmed may still exist in Kiro Web, and keeps its words for the others (zxknrn7e)", async () => {
    session("unconfirmed");
    const { view } = await card("unconfirmed");
    server.world.remove("unconfirmed", "unconfirmed");
    await view.locator("#refresh").click();
    await pw(view.locator("#notice")).toHaveText(
      "This session was deleted here, but Kiro never confirmed it. It may still exist in Kiro Web.",
      { timeout: 20_000 },
    );
    await pw(view.locator("#del")).toBeHidden();

    session("external");
    const other = await card("external");
    server.world.remove("external", "external");
    await other.view.locator("#refresh").click();
    await pw(other.view.locator("#notice")).toHaveText("This session was deleted.", {
      timeout: 20_000,
    });

    // A plain delete: the words of today (an older server without the field is in delete-accepted.test.ts).
    session("older");
    const older = await card("older");
    server.world.remove("older");
    await older.view.locator("#refresh").click();
    await pw(older.view.locator("#notice")).toHaveText("This session was deleted.", {
      timeout: 20_000,
    });
  }, 90_000);

  it("drops a refusal when the session is then deleted elsewhere", async () => {
    session("refused-then-gone");
    const { view } = await card("refused-then-gone");
    server.refuseNext("kiro_delete_session", "forbidden");
    await summary(view).click();
    await pressNow(view);
    await pw(words(view)).toHaveText("Not deleted: this login may not delete it.", {
      timeout: 10_000,
    });
    server.world.remove("refused-then-gone");
    await view.locator("#refresh").click();
    await pw(view.locator("#notice")).toHaveText("This session was deleted.", { timeout: 20_000 });
    await pw(view.locator("#del-place")).toBeHidden();
  }, 60_000);

  it("tells the model in its note that the person asked to delete the session", async () => {
    // A host that takes notes for the model: the script declares it and records what it is handed.
    const id = "01MAPK8SH6V2AHZ7HHZQ9EWZ77";
    session(id);
    const made = await host.newCard({});
    opened.push(made.context);
    const view = await made.open({ sessionId: id });
    await pw(view.locator("#del-panel")).toBeVisible({ timeout: 15_000 });
    await made.settled();
    await summary(view).click();
    await pressNow(view);
    await pw(view.locator("#status")).toHaveText("Being deleted", { timeout: 10_000 });
    await pw
      .poll(
        async () =>
          (await made.contexts())
            .map((c) => (c.content ?? []).map((x) => x.text).join(""))
            .at(-1) ?? "",
        { timeout: 10_000 },
      )
      .toBe(`In the Kiro sessions view, the person: asked to delete session \`${id}\`.`);
  }, 60_000);
});

describe.skipIf(reason !== undefined || SHOTS === undefined)("screenshots of the delete", () => {
  const combos = [
    { name: "390-light", width: 390, height: 1300, dark: false, touch: true },
    { name: "390-dark", width: 390, height: 1300, dark: true, touch: true },
    { name: "900-light", width: 900, height: 1300, dark: false, touch: false },
    { name: "900-dark", width: 900, height: 1300, dark: true, touch: false },
  ];

  beforeAll(async () => {
    server = await startFixtureServer();
    host = await startCardHost(server.url, "modern");
  }, 60_000);

  afterAll(async () => {
    await host?.stop();
    await server?.close();
  });

  const everything: Has = { turn: true, prompts: 1, waits: 1, links: 1 };
  const states: Array<{
    name: string;
    make: (id: string) => void;
    run: (id: string, view: FrameLocator) => Promise<void>;
  }> = [
    { name: "closed", make: (id) => session(id, everything), run: async () => undefined },
    {
      name: "open-everything",
      make: (id) => session(id, everything),
      run: async (_id, view) => {
        await summary(view).click();
        await pw(now(view)).toBeVisible();
      },
    },
    {
      name: "reading",
      make: (id) => session(id, everything),
      run: async (id, view) => {
        await sleep(500);
        server.delayNext("kiro_get_session", 90_000, (a) => a.sessionId === id);
        await summary(view).click();
        await pw(view.locator("#del-lost")).toHaveText("Reading what would be lost\u2026");
      },
    },
    {
      name: "open-transcript-only",
      make: (id) => session(id),
      run: async (_id, view) => {
        await summary(view).click();
        await pw(now(view)).toBeVisible();
      },
    },
    {
      name: "being-deleted",
      make: (id) => session(id, everything),
      run: async (_id, view) => {
        await summary(view).click();
        await pressNow(view);
        await pw(view.locator("#status")).toHaveText("Being deleted", { timeout: 10_000 });
      },
    },
    {
      name: "deleted",
      make: (id) => session(id, everything),
      run: async (id, view) => {
        await summary(view).click();
        await pressNow(view);
        await pw(view.locator("#status")).toHaveText("Being deleted", { timeout: 10_000 });
        server.world.remove(id);
        await pw(view.locator("#status")).toHaveText("Deleted", { timeout: 20_000 });
      },
    },
    {
      name: "unconfirmed",
      make: (id) => session(id, everything),
      run: async (id, view) => {
        server.world.remove(id, "unconfirmed");
        await pw(view.locator("#status")).toHaveText("Deleted", { timeout: 20_000 });
        await pw(view.locator("#notice")).toContainText("may still exist in Kiro Web");
      },
    },
  ];

  for (const combo of combos) {
    it(`takes the states in ${combo.name}`, async () => {
      mkdirSync(SHOTS as string, { recursive: true });
      for (const state of states) {
        const id = `${state.name}-${combo.name}`;
        state.make(id);
        const { page, context } = await newPage(combo);
        const view = await open(page, { sessionId: id });
        await pw(view.locator("#fresh")).toContainText("Read", { timeout: 15_000 });
        await pw(view.locator("#del-panel")).toBeVisible({ timeout: 15_000 });
        await state.run(id, view);
        // The host animates the card's height.
        await sleep(1_200);
        await settled(page).catch(() => undefined);
        // The whole page: the delete stands last, under a phone's fold.
        await page.screenshot({
          path: join(SHOTS as string, `${state.name}-${combo.name}.png`),
          fullPage: true,
        });
        await context.close();
      }
    }, 300_000);
  }
});
