/**
 * The follow-up box in the plain host (card-host.ts: the web client of the MCP Inspector as it is
 * published, full screen), against the fixture server
 * (task 2.2). One test for each worked example of design section 7 about a follow-up, and one for
 * each rule of the box: what is typed and sent, the keys, one call for one click, what the card
 * says at each step, and what a read every 3 seconds must not take from the person.
 *
 * A test asks for the script that stands between the card and the host only when it is about a
 * frame of a given width (the keys on a phone, the box and the buttons at 320, 390 and with text at
 * 200%, the screenshots). Every other test runs in the plain host.
 *
 * It runs when the Inspector is installed and Playwright has a Chromium, and is skipped, with the
 * reason, when not (docs/testing.md). With KIRO_REMOTE_SCREENSHOTS=<folder> it also writes the screenshots
 * of the pull request. Real time: the page reads every 3 seconds while a call is out.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect as pw } from "@playwright/test";
import type { BrowserContext, FrameLocator, Page } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type Card, type CardHost, startCardHost, whyNotHere } from "./card-host.ts";
import { type FixtureServer, startFixtureServer } from "./fixture-server.ts";

const reason = whyNotHere();
if (reason) {
  console.warn(`The browser test of the follow-up box is skipped: ${reason}`);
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
  // A finger is the pointer: `(pointer: coarse)`, where Return adds a line.
  const made = await host.newCard(sized ? opts : { plain: true, ...opts });
  opened.push(made.context);
  cards.set(made.page, made);
  return { page: made.page, context: made.context };
}

const open = (page: Page, args: Record<string, unknown>): Promise<FrameLocator> =>
  cardOf(page).open(args);
const settled = (page: Page): Promise<void> => cardOf(page).settled();

const sendsOf = (id: string) =>
  server.calls.filter((c) => c.tool === "kiro_send_prompt" && c.args.sessionId === id);
const promptsOf = (id: string) => server.world.prompts.filter((p) => p.sessionId === id);
const readsOf = (id: string, since = 0) =>
  server.calls.filter(
    (c) =>
      (c.tool === "kiro_view_activity" || c.tool === "kiro_get_session") &&
      c.args.sessionId === id &&
      c.at >= since,
  );

const WAITING = "Sent. The text is kept here until its turn starts.";

/** A session with a title, and a turn that runs or has ended. */
function session(id: string, over: { running?: boolean; ended?: boolean } = {}) {
  const w = server.world;
  w.add(id, { title: "Fix the parser" });
  if (over.running || over.ended) {
    w.startTurn(id, "T1", "Fix the parser so that it accepts trailing commas");
    w.step(id, "T1", "a", { title: "Fetch notes" });
    if (over.ended) {
      w.say(id, "T1", "Done.");
      w.endTurn(id, "T1");
    }
  }
}

/** Open the card on a session and wait for the box. */
async function card(id: string, opts: Parameters<typeof newPage>[0] = {}) {
  const { page, context } = await newPage(opts);
  const view = await open(page, { sessionId: id });
  await pw(view.locator("#compose")).toBeVisible({ timeout: 15_000 });
  await settled(page);
  return { page, context, view };
}

const box = (view: FrameLocator) => view.locator("#compose-text");
const sendButton = (view: FrameLocator) => view.locator("#compose-send");

/** Where the log, the box and every button outside the log are, as the card has them now. */
const placesOf = (view: FrameLocator) =>
  view.locator("body").evaluate(() => {
    const out: Record<string, number[]> = {};
    const add = (name: string, el: Element | null) => {
      const r = el?.getBoundingClientRect();
      if (el && r && r.width > 0 && r.height > 0) {
        out[name] = [Math.round(r.top + scrollY), Math.round(r.left), Math.round(r.height)];
      }
    };
    add("log", document.getElementById("log"));
    add("box", document.getElementById("compose-text"));
    for (const b of Array.from(document.querySelectorAll("button"))) {
      // The pull requests stand below the footer and come when a read says so: pull-requests.test.ts
      // holds what is above them still.
      if (!b.closest("#log") && !b.closest("#prs") && !b.closest("#del")) {
        add(`button#${b.id}`, b);
      }
    }
    return out;
  });

describe.skipIf(reason !== undefined)("the follow-up box in the plain host", () => {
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

  it("sends a follow-up from the card: one call, the text kept until its turn starts, then its turn", async () => {
    session("fu", { running: true });
    const { context, view } = await card("fu");
    // The button says what will happen, and the hint which key sends.
    await pw(sendButton(view)).toHaveText("Send after the running turn");
    await pw(view.locator("#compose-hint")).toHaveText("Enter sends. Shift+Enter adds a line.");
    await pw(sendButton(view)).toHaveAttribute("aria-disabled", "true");
    // Each state is said once to a screen reader.
    await view.locator("#announce").evaluate((el) => {
      const said: string[] = [];
      (window as unknown as { said: string[] }).said = said;
      new MutationObserver(() => {
        if (el.textContent) {
          said.push(el.textContent);
        }
      }).observe(el, { childList: true, characterData: true, subtree: true });
    });

    const text = "also update the changelog";
    await box(view).fill(text);
    await pw(sendButton(view)).toHaveAttribute("aria-disabled", "false");
    const t0 = Date.now();
    await sendButton(view).click();

    await pw(view.locator(".follow .fu-text")).toHaveText(text);
    await pw(view.locator(".follow .fu-words")).toHaveText(WAITING, { timeout: 5_000 });
    await pw(box(view)).toHaveValue("");
    expect(sendsOf("fu")).toHaveLength(1);
    expect(sendsOf("fu")[0]?.args).toMatchObject({
      sessionId: "fu",
      prompt: text,
      whenBusy: "queue",
      idempotencyKey: expect.stringMatching(/^view\.[0-9a-f]{32}$/),
    });
    // The activity and the record were read at once, and not after 3 seconds (SV-45).
    await expect.poll(() => readsOf("fu", t0).length, { timeout: 2_000 }).toBeGreaterThanOrEqual(2);
    // One entry for the running turn and one for the follow-up, which the queue shows as waiting.
    await pw(view.locator(".turn")).toHaveCount(2);
    await pw(view.locator(".turn").nth(1).locator(".ending")).toHaveText("Waiting in the queue");

    // Its turn starts: the text is no longer kept, and it is still the same one entry.
    server.world.endTurn("fu", "T1");
    server.world.startTurn("fu", "Q1", text);
    await pw(view.locator(".follow")).toHaveCount(0, { timeout: 6_000 });
    await pw(view.locator(".turn")).toHaveCount(2);
    await pw(view.locator(".turn").nth(1).locator(".asked")).toHaveText(text);
    await pw(view.locator(".turn").nth(1).locator(".live")).toHaveText("Kiro is working");
    expect(sendsOf("fu")).toHaveLength(1);
    expect(
      await view.locator("#announce").evaluate(() => (window as never as { said: string[] }).said),
    ).toEqual(["Sending\u2026", WAITING, "Your follow-up has started."]);
    await context.close();
  }, 60_000);

  it("the answer is lost before the server has it: not confirmed, locked, and Try again runs it once with the same key", async () => {
    session("lost", { running: true });
    // A host may try the call again by itself: the connection is cut every time until the test says.
    server.dropNext("kiro_send_prompt", false, 100);
    const { context, view } = await card("lost");
    const text = "also update the changelog";
    await box(view).fill(text);
    await sendButton(view).click();
    await pw(view.locator(".follow .fu-words")).toContainText(
      "Not confirmed. It may have been sent.",
      {
        timeout: 15_000,
      },
    );
    await pw(view.locator(".follow .fu-text")).toHaveText(text);
    await pw(view.locator(".follow button")).toHaveText(["Try again", "Discard", "Copy text"]);
    await pw(view.locator(".follow .fu-note")).toContainText("Discard drops the text from here");
    expect(promptsOf("lost")).toHaveLength(0);
    expect(sendsOf("lost")).toHaveLength(0);
    const cut = server.dropped.filter((c) => c.args.sessionId === "lost");
    expect(cut.length).toBeGreaterThanOrEqual(1);
    server.stopDropping("kiro_send_prompt");

    // The same button does nothing until the click ends, whatever is typed (SV-47).
    await box(view).fill("something else");
    await sendButton(view).click({ force: true });
    await pw(view.locator("#compose-note")).toHaveText(
      "The follow-up above is not confirmed. Choose Try again or Discard above before you send another.",
    );
    expect(sendsOf("lost")).toHaveLength(0);
    await pw(box(view)).toHaveValue("something else");

    await view.getByRole("button", { name: "Try again" }).click();
    await pw(view.locator(".follow .fu-words")).toHaveText(WAITING, { timeout: 8_000 });
    expect(sendsOf("lost")).toHaveLength(1);
    // The same key and the same text as the call whose connection was cut, every time it was tried.
    for (const c of cut) {
      expect(sendsOf("lost")[0]?.args).toEqual(c.args);
    }
    expect(promptsOf("lost")).toHaveLength(1);
    await context.close();
  }, 60_000);

  it("the answer is lost after the server has it: a read shows it, and the card says sent, not unconfirmed (SV-55, SV-57)", async () => {
    session("lost2", { running: true });
    server.dropNext("kiro_send_prompt", true);
    const { context, view } = await card("lost2");
    await box(view).fill("also update the changelog");
    await sendButton(view).click();
    await pw(view.locator(".follow .fu-words")).toHaveText(WAITING, { timeout: 8_000 });
    // The rejection of the call came, or comes: it does not undo an accepted action.
    await sleep(1_500);
    await pw(view.locator(".follow .fu-words")).toHaveText(WAITING);
    await pw(view.locator(".turn")).toHaveCount(2);
    expect(promptsOf("lost2")).toHaveLength(1);
    // A host may carry the call out again when the connection is cut: with the same key.
    expect(new Set(sendsOf("lost2").map((c) => c.args.idempotencyKey)).size).toBe(1);
    await context.close();
  }, 40_000);

  it("Discard says that it may have been sent, and forgets the text", async () => {
    session("discard", { ended: true });
    server.dropNext("kiro_send_prompt", false, 100);
    const { context, view } = await card("discard");
    await box(view).fill("one thing");
    await sendButton(view).click();
    await view.getByRole("button", { name: "Discard" }).click({ timeout: 15_000 });
    server.stopDropping("kiro_send_prompt");
    await pw(view.locator(".follow")).toHaveCount(0);
    await pw(view.locator("#compose-note")).toContainText("may have been sent");
    // The call went out, and its connection was cut: one click, one key, and nothing again.
    expect(
      new Set(
        server.dropped
          .filter((c) => c.args.sessionId === "discard")
          .map((c) => c.args.idempotencyKey),
      ).size,
    ).toBe(1);
    expect(sendsOf("discard")).toHaveLength(0);
    await context.close();
  }, 40_000);

  it("the same text twice: only the new prompt confirms the new click, and both stay in the log", async () => {
    const w = server.world;
    w.add("same", { title: "Say it again" });
    w.startTurn("same", "T1", "continue");
    w.endTurn("same", "T1");
    // The host answers only when the turn is over: the call is carried out and the answer is held.
    server.holdNext("kiro_send_prompt", 9_000);
    const { context, view } = await card("same");
    await pw(view.locator(".turn")).toHaveCount(1);
    await box(view).fill("continue");
    const t0 = Date.now();
    await sendButton(view).click();
    // A read shows the new prompt before the call answers, and the card says so.
    await pw(view.locator(".follow .fu-words")).toHaveText(WAITING, { timeout: 7_000 });
    expect(Date.now() - t0).toBeLessThan(8_500);
    await pw(view.locator(".turn")).toHaveCount(2);
    // T1, which was in a read before the click, has no follow-up on it; the new prompt has.
    await pw(view.locator(".turn").nth(0).locator(".follow")).toHaveCount(0);
    await pw(view.locator(".turn").nth(1).locator(".follow")).toHaveCount(1);
    expect(promptsOf("same").map((p) => p.turnId)).toEqual(["Q1"]);
    await context.close();
  }, 40_000);

  it("the view goes away: the prompt still runs, and the card opened again lists it with its text", async () => {
    session("away", { running: true });
    server.holdNext("kiro_send_prompt", 6_000);
    const { page, context, view } = await card("away");
    const text = "also update the changelog";
    await box(view).fill(text);
    await sendButton(view).click();
    await pw(view.locator(".follow .fu-text")).toHaveText(text);
    // The server has the call and has not answered: the host removes the card now.
    await expect.poll(() => sendsOf("away").length, { timeout: 5_000 }).toBe(1);
    await page.goto("about:blank");
    const again = await open(page, { sessionId: "away" });
    await pw(again.locator(".turn")).toHaveCount(2, { timeout: 15_000 });
    await pw(again.locator(".turn").nth(1).locator(".asked")).toHaveText(text);
    await pw(again.locator(".turn").nth(1).locator(".ending")).toHaveText("Waiting in the queue");
    expect(promptsOf("away")).toHaveLength(1);
    expect(promptsOf("away")[0]?.prompt).toBe(text);
    await context.close();
  }, 60_000);

  it("the session is deleted first: the follow-up is shown as not run, with its text to copy", async () => {
    session("deleted", { running: true });
    const { context, view } = await card("deleted");
    const text = "also update the changelog\nand the readme";
    await box(view).fill(text);
    await sendButton(view).click();
    await pw(view.locator(".follow .fu-words")).toHaveText(WAITING, { timeout: 8_000 });
    server.world.remove("deleted");
    await pw(view.locator(".follow .fu-words")).toHaveText("Did not run: the session was deleted", {
      timeout: 8_000,
    });
    await pw(view.locator(".follow .fu-text")).toHaveText(text);
    // Nothing can be sent to it any more, and the text can be copied or dismissed.
    await pw(view.locator("#compose")).toBeHidden();
    await pw(view.locator(".follow button")).toHaveText(["Copy text", "Dismiss"]);
    await pw(view.locator("#notice")).toHaveText("This session was deleted.");
    expect(sendsOf("deleted")).toHaveLength(1);
    await view.getByRole("button", { name: "Dismiss" }).click();
    await pw(view.locator(".follow")).toHaveCount(0);
    await pw(view.locator("#log")).toBeHidden();
    await context.close();
  }, 40_000);

  it("a prompt that fails in the queue is one entry with its reason in words, and can be sent again with a new key", async () => {
    session("queuefail", { running: true });
    const { context, view } = await card("queuefail");
    const text = "also update the changelog";
    await box(view).fill(text);
    await sendButton(view).click();
    await pw(view.locator(".follow .fu-words")).toHaveText(WAITING, { timeout: 8_000 });
    const queued = promptsOf("queuefail").find((p) => p.sessionId === "queuefail");
    server.world.failPrompt("queuefail", queued?.turnId as string, "session_failed");
    await pw(view.locator(".follow .fu-words")).toHaveText("Did not run: the session failed", {
      timeout: 8_000,
    });
    // One entry for it, and not a second one for the failed turn that core sends beside it.
    await pw(view.locator(".turn")).toHaveCount(2);
    await pw(view.locator(".turn").nth(1).locator(".ending")).toHaveCount(0);
    await pw(view.locator(".follow .fu-text")).toHaveText(text);
    await pw(view.locator(".follow button")).toHaveText(["Send again", "Copy text", "Dismiss"]);
    await view.getByRole("button", { name: "Send again" }).click();
    await expect.poll(() => sendsOf("queuefail").length).toBe(2);
    const [first, second] = sendsOf("queuefail");
    expect(second?.args.prompt).toBe(first?.args.prompt);
    expect(second?.args.idempotencyKey).not.toBe(first?.args.idempotencyKey);
    await pw(view.locator(".follow .fu-words")).toHaveText(WAITING, { timeout: 8_000 });
    await context.close();
  }, 60_000);

  it("a refusal is shown with the server's words, and the text can be sent again", async () => {
    session("refused", { ended: true });
    server.refuseNext("kiro_send_prompt", "forbidden");
    const { context, view } = await card("refused");
    await box(view).fill("one thing");
    await sendButton(view).click();
    await pw(view.locator(".follow .fu-words")).toHaveText(
      "Not sent. This login may not do that.",
      {
        timeout: 8_000,
      },
    );
    await pw(view.locator(".follow .fu-detail")).toHaveText("The server said: forbidden");
    await pw(view.locator(".follow button")).toHaveText(["Send again", "Copy text", "Dismiss"]);
    await view.getByRole("button", { name: "Send again" }).click();
    await pw(view.locator(".follow .fu-words")).toHaveText(WAITING, { timeout: 8_000 });
    expect(promptsOf("refused")).toHaveLength(1);
    await context.close();
  }, 40_000);

  /** What has the keyboard focus in the card: its id, its words and the click it belongs to. */
  const focusOf = (view: FrameLocator) =>
    view.locator("body").evaluate(() => {
      const a = document.activeElement as HTMLElement | null;
      return {
        tag: a?.tagName ?? "",
        id: a?.id ?? "",
        text: (a?.textContent ?? "").trim(),
        click: a?.dataset?.click ?? "",
      };
    });

  /** Two follow-ups that the server refused, on an idle session, each with Send again, Copy text and Dismiss. */
  async function twoRefused(id: string) {
    session(id, { ended: true });
    server.refuseNext("kiro_send_prompt", "forbidden", id);
    server.refuseNext("kiro_send_prompt", "forbidden", id);
    const opened = await card(id);
    for (const [n, text] of ["first", "second"].entries()) {
      await box(opened.view).fill(text);
      await sendButton(opened.view).click();
      await pw(opened.view.locator(".follow")).toHaveCount(n + 1, { timeout: 8_000 });
      await pw(opened.view.locator(".follow .fu-words").last()).toContainText("Not sent", {
        timeout: 8_000,
      });
    }
    return opened;
  }

  it("Dismiss from the keyboard sends the focus to the next entry when it has no follow-up, and that entry has a name (#106)", async () => {
    const id = "dismiss-name";
    session(id, { running: true });
    const { page, context, view } = await card(id);
    await box(view).fill("also update the changelog");
    await sendButton(view).click();
    await pw(view.locator(".follow .fu-words")).toHaveText(WAITING, { timeout: 8_000 });
    const queued = promptsOf(id).find((p) => p.sessionId === id);
    server.world.failPrompt(id, queued?.turnId as string, "session_failed");
    await pw(view.locator(".follow .fu-words")).toHaveText("Did not run: the session failed", {
      timeout: 8_000,
    });
    // A turn that GitHub starts after it: an entry after the follow-up's, with none of its own.
    server.world.startTurn(id, "T9", "Review the comments on the pull request", "github");
    await pw(view.locator(".turn").last()).toContainText("Review the comments", {
      timeout: 10_000,
    });
    await view.locator(".follow button", { hasText: "Dismiss" }).focus();
    await page.keyboard.press("Enter");
    await pw(view.locator(".follow")).toHaveCount(0);
    const focused = view.locator(":focus");
    await pw(focused).toHaveClass(/\bturn\b/);
    await pw(focused).toHaveAttribute("role", "group");
    await pw(focused).toHaveAccessibleName(
      /^Turn: GitHub woke this session, Review the comments on the pull request/,
    );
    await context.close();
  }, 40_000);

  it("Enter twice on Dismiss of two refused follow-ups sends nothing, with text in the box, and the next Tab reaches the next one's first button (tyjv9mk6)", async () => {
    const id = "dismiss-keys";
    const { page, context, view } = await twoRefused(id);
    await box(view).fill("typed and not to be sent");
    const dismiss = view.locator(".follow button", { hasText: "Dismiss" });
    const second = await dismiss.last().getAttribute("data-click");
    await dismiss.first().focus();
    // Enter twice, as a person who means to dismiss both: the first dismisses, the second lands
    // where Enter does nothing.
    await page.keyboard.press("Enter");
    await pw(view.locator(".follow")).toHaveCount(1);
    await page.keyboard.press("Enter");
    // A held Enter too: its repeats press nothing.
    for (let i = 0; i < 4; i++) {
      await page.keyboard.down("Enter");
      await sleep(80);
    }
    await page.keyboard.up("Enter");
    await sleep(1_000);
    expect(sendsOf(id)).toHaveLength(2);
    await pw(view.locator(".follow")).toHaveCount(1);
    await pw(box(view)).toHaveValue("typed and not to be sent");
    expect(await focusOf(view)).toMatchObject({ tag: "PRE", click: "" });
    expect(
      await view
        .locator("body")
        .evaluate(() => (document.activeElement as HTMLElement).closest(".follow") !== null),
    ).toBe(true);
    // The next Tab: the next follow-up's first button.
    await page.keyboard.press("Tab");
    expect(await focusOf(view)).toEqual({
      tag: "BUTTON",
      id: "",
      text: "Send again",
      click: second,
    });
    // Its Dismiss, from the keyboard: the focus goes to the log, and not to the box.
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    expect(await focusOf(view)).toMatchObject({ text: "Dismiss", click: second });
    await page.keyboard.press("Enter");
    await pw(view.locator(".follow")).toHaveCount(0);
    await page.keyboard.press("Enter");
    await sleep(500);
    expect(await focusOf(view)).toMatchObject({ tag: "DIV", id: "log" });
    expect(sendsOf(id)).toHaveLength(2);
    await pw(box(view)).toHaveValue("typed and not to be sent");
    await context.close();
  }, 60_000);

  it("Discard from the keyboard leaves the focus on the log, and Enter then sends nothing (tyjv9mk6)", async () => {
    session("discard-keys", { ended: true });
    server.dropNext("kiro_send_prompt", false, 100);
    const { page, context, view } = await card("discard-keys");
    await box(view).fill("one thing");
    await sendButton(view).click();
    const discard = view.getByRole("button", { name: "Discard" });
    await discard.waitFor({ timeout: 15_000 });
    await box(view).fill("the next one");
    await discard.focus();
    await page.keyboard.press("Enter");
    server.stopDropping("kiro_send_prompt");
    await pw(view.locator(".follow")).toHaveCount(0);
    await page.keyboard.press("Enter");
    await sleep(500);
    expect(await focusOf(view)).toMatchObject({ tag: "DIV", id: "log" });
    await pw(box(view)).toHaveValue("the next one");
    expect(sendsOf("discard-keys")).toHaveLength(0);
    await context.close();
  }, 40_000);

  it("copies the text, or selects it where the frame does not allow the clipboard", async () => {
    session("copy", { ended: true });
    server.dropNext("kiro_send_prompt", false, 100);
    const { context, view } = await card("copy");
    await box(view).fill("copy me\nplease");
    await sendButton(view).click();
    await view.getByRole("button", { name: "Copy text" }).dblclick({ timeout: 15_000 });
    server.stopDropping("kiro_send_prompt");
    await pw(view.getByRole("button", { name: /^(Copied|Selected)$/ })).toBeVisible();
    // A second click while it says "Copied" must not leave that word on the button for good.
    await pw(view.getByRole("button", { name: "Copy text" })).toBeVisible({ timeout: 4_000 });
    const said = await view.locator("#announce").textContent();
    expect(said).toMatch(/^(Copied\.|The text is selected\. Copy it with your keyboard\.)$/);
    if (said?.startsWith("The text")) {
      const selected = await view.locator(".fu-text").evaluate(() => String(getSelection()));
      expect(selected).toBe("copy me\nplease");
    }
    await context.close();
  }, 40_000);

  it("offers no box on a session that failed, is being deleted or is not found, and none before the first read", async () => {
    const w = server.world;
    w.add("failed", { title: "Failed", status: "failed" });
    w.add("deleting", { title: "Deleting", deleting: true, status: "running" });
    w.add("stranger", { title: "Not yours", stranger: true });
    for (const id of ["failed", "deleting", "stranger"]) {
      const { page, context } = await newPage();
      const view = await open(page, { sessionId: id });
      await pw(view.locator("#fresh")).toContainText(/Read|Not read/, { timeout: 15_000 });
      await sleep(500);
      await pw(view.locator("#compose"), id).toBeHidden();
      await pw(view.locator("#compose-send"), id).toBeHidden();
      await context.close();
    }
  }, 60_000);

  it("shows a check in Send's own box for a moment after a send is accepted, and in Copy's after a copy, and moves nothing", async () => {
    session("flash", { ended: true });
    const { context, view } = await card("flash");
    const geometry = (sel: string) =>
      view.locator(sel).evaluate((b) => {
        const r = b.getBoundingClientRect();
        return {
          box: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
          text: b.textContent,
          name: b.getAttribute("aria-label"),
        };
      });
    const before = await geometry("#compose-send");
    await box(view).fill("one more thing");
    await sendButton(view).click();
    const glyph = sendButton(view).locator(".confirm-glyph");
    await pw(glyph).toHaveCount(1, { timeout: 10_000 });
    await pw(glyph).toHaveAttribute("aria-hidden", "true");
    const during = await geometry("#compose-send");
    expect(during.box).toEqual(before.box);
    // Send is aria-disabled while the check shows, and must not be dimmed: the check is read at full contrast.
    expect(await sendButton(view).evaluate((b) => getComputedStyle(b).opacity)).toBe("1");
    // The check adds no words: the button's text is the label's (which the send itself may change).
    expect(during.text).toMatch(/^Send /);
    // The label is hidden, not removed: the box keeps its words.
    expect(
      await view
        .locator("#compose-send .send-label")
        .evaluate((l) => getComputedStyle(l).visibility),
    ).toBe("hidden");
    // Gone after its moment, and the label is back.
    await pw(glyph).toHaveCount(0, { timeout: 4_000 });
    expect(
      await view
        .locator("#compose-send .send-label")
        .evaluate((l) => getComputedStyle(l).visibility),
    ).toBe("visible");
    const after = await geometry("#compose-send");
    expect(after.box).toEqual(before.box);
    expect(after.text).toBe(during.text);
    // Typing takes it away at once.
    await box(view).fill("and another");
    await sendButton(view).click();
    await pw(glyph).toHaveCount(1, { timeout: 10_000 });
    await box(view).pressSequentially("x");
    await pw(glyph).toHaveCount(0, { timeout: 1_000 });
    await context.close();
  }, 60_000);

  it("keeps Copy's box through its check, and shows none for a text that is only selected", async () => {
    session("flashcopy", { ended: true });
    const { context, view } = await card("flashcopy");
    await box(view).fill("half a sentence");
    server.world.remove("flashcopy");
    await view.getByRole("button", { name: "Refresh" }).click();
    await pw(view.locator("#compose-copy")).toBeVisible({ timeout: 10_000 });
    const rect = () =>
      view.locator("#compose-copy").evaluate((b) => {
        const r = b.getBoundingClientRect();
        return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)];
      });
    const before = await rect();
    await view.locator("#compose-copy").click();
    const button = view.getByRole("button", { name: /^(Copied|Selected)$/ });
    await pw(button).toBeVisible();
    expect(await rect()).toEqual(before);
    const copied = (await button.textContent()) === "Copied";
    await pw(view.locator("#compose-copy .confirm-glyph")).toHaveCount(copied ? 1 : 0);
    // The check goes before the word does.
    await pw(view.locator("#compose-copy .confirm-glyph")).toHaveCount(0, { timeout: 3_000 });
    await pw(view.getByRole("button", { name: "Copy text" })).toBeVisible({ timeout: 4_000 });
    expect(await rect()).toEqual(before);
    await context.close();
  }, 60_000);

  it("takes the box away when the session is deleted, and keeps what was typed to copy", async () => {
    session("kept", { ended: true });
    const { context, view } = await card("kept");
    await box(view).fill("half a sentence that was never sent");
    const before = await placesOf(view);
    server.world.remove("kept");
    // An idle session is read every 30 seconds: ask for the read.
    await view.getByRole("button", { name: "Refresh" }).click();
    await pw(view.locator("#notice")).toHaveText("This session was deleted.", { timeout: 8_000 });
    // Locked and not replaced: the text is there to select and copy, and Send is gone.
    await pw(view.locator("#compose")).toBeVisible();
    await pw(box(view)).toHaveValue("half a sentence that was never sent");
    await pw(box(view)).toHaveAttribute("readonly", "");
    await pw(sendButton(view)).toBeHidden();
    await pw(view.locator("#compose-copy")).toBeVisible();
    await pw(view.locator("#compose-note")).toContainText("kept here so that you can copy it");
    // Losing the box moved nothing: Copy stands where Send stood, and the log and Refresh are where they were.
    expect(await placesOf(view)).toMatchObject({
      log: before.log,
      box: before.box,
      "button#refresh": before["button#refresh"],
      "button#compose-copy": before["button#compose-send"],
    });
    await context.close();
  }, 40_000);

  it("a double click, Return pressed twice and a click while the call is out make one call", async () => {
    session("once", { running: true });
    // The server gets to the call after 4 seconds: until then no read can show its effect.
    server.delayNext("kiro_send_prompt", 4_000);
    const { context, view } = await card("once");
    await box(view).fill("first");
    await sendButton(view).dblclick();
    await pw(view.locator(".follow .fu-text")).toHaveText("first");
    await sleep(500);
    expect(sendsOf("once")).toHaveLength(1);
    // A click while the call is out, with a new text typed: nothing is sent, and the text stays.
    await box(view).fill("second");
    await sendButton(view).click({ force: true });
    await box(view).press("Enter");
    await sleep(500);
    expect(sendsOf("once")).toHaveLength(1);
    await pw(box(view)).toHaveValue("second");
    await pw(sendButton(view)).toHaveAttribute("aria-disabled", "true");
    // Once the call is answered, Return pressed twice sends the second text once.
    await pw(view.locator(".follow .fu-words")).toHaveText(WAITING, { timeout: 8_000 });
    await box(view).press("Enter");
    await box(view).press("Enter");
    await sleep(500);
    expect(sendsOf("once").map((c) => c.args.prompt)).toEqual(["first", "second"]);
    expect(new Set(sendsOf("once").map((c) => c.args.idempotencyKey)).size).toBe(2);
    await context.close();
  }, 40_000);

  it("sends two lines with quotes, emoji and spaces at both ends exactly as typed, and shows them as text", async () => {
    session("exact", { ended: true });
    const { context, view } = await card("exact");
    const text = `   He said "stop" and 'go' \u{1F600}\u{1F468}\u200D\u{1F469}\u200D\u{1F467}  \n<b>bold</b> <img src=x onerror="document.title='pwned'">   `;
    await box(view).fill(text);
    await sendButton(view).click();
    await pw(view.locator(".follow .fu-words")).toHaveText(WAITING, { timeout: 8_000 });
    expect(sendsOf("exact")).toHaveLength(1);
    expect(sendsOf("exact")[0]?.args.prompt).toBe(text);
    expect(promptsOf("exact")[0]?.prompt).toBe(text);
    // Shown as typed, as text: no element came of it.
    expect(await view.locator(".follow .fu-text").evaluate((el) => el.textContent)).toBe(text);
    expect(await view.locator(".follow .fu-text *").count()).toBe(0);
    expect(await view.locator("#log b, #log img").count()).toBe(0);
    await context.close();
  }, 40_000);

  it("sends nothing for an empty text or white space alone", async () => {
    session("blank", { ended: true });
    const { context, view } = await card("blank");
    for (const text of ["", " ", "\n\n", " \t \n "]) {
      await box(view).fill(text);
      await pw(sendButton(view)).toHaveAttribute("aria-disabled", "true");
      await sendButton(view).click({ force: true });
      await box(view).press("Enter");
    }
    await sleep(300);
    expect(sendsOf("blank")).toHaveLength(0);
    await context.close();
  }, 30_000);

  it("Enter sends and Shift+Enter adds a line on a desktop; Return adds a line on a phone, and the button sends", async () => {
    session("keys", { ended: true });
    const desktop = await card("keys");
    await box(desktop.view).fill("one");
    await box(desktop.view).press("Shift+Enter");
    await box(desktop.view).pressSequentially("two");
    await pw(box(desktop.view)).toHaveValue("one\ntwo");
    expect(sendsOf("keys")).toHaveLength(0);
    await box(desktop.view).press("Enter");
    await pw(desktop.view.locator(".follow .fu-words")).toHaveText(WAITING, { timeout: 8_000 });
    expect(sendsOf("keys")[0]?.args.prompt).toBe("one\ntwo");
    await desktop.context.close();

    session("keys2", { ended: true });
    const phone = await card("keys2", { width: 390, height: 844, touch: true });
    await pw(phone.view.locator("#compose-hint")).toHaveText(
      "Return adds a line. Use the button to send.",
    );
    await box(phone.view).fill("one");
    await box(phone.view).press("Enter");
    await box(phone.view).pressSequentially("two");
    await pw(box(phone.view)).toHaveValue("one\ntwo");
    expect(sendsOf("keys2")).toHaveLength(0);
    // Ctrl+Enter sends everywhere.
    await box(phone.view).press("Control+Enter");
    await pw(phone.view.locator(".follow .fu-words")).toHaveText(WAITING, { timeout: 8_000 });
    expect(sendsOf("keys2")[0]?.args.prompt).toBe("one\ntwo");
    // The box is at least 16 pixels, so that a phone does not zoom in, and the button is a target.
    const font = await box(phone.view).evaluate((el) => getComputedStyle(el).fontSize);
    expect(Number.parseFloat(font)).toBeGreaterThanOrEqual(16);
    const target = await sendButton(phone.view).boundingBox();
    expect((target?.height ?? 0) >= 44).toBe(true);
    await phone.context.close();
  }, 60_000);

  it("holds the text, the cursor, the selection and the focus while reads arrive, also in the middle of a composed character", async () => {
    const w = server.world;
    w.add("typing", { title: "Long run" });
    w.startTurn("typing", "T1", "Run for a long time");
    // A short log, as on a session that has only begun: the rows that come in must not move the box.
    w.step("typing", "T1", "s0", { title: "Step 0" });
    const { page, context, view } = await card("typing");
    await pw(view.locator(".row.step")).toHaveCount(1, { timeout: 15_000 });
    await box(view).click();
    await view.locator("#compose-text").evaluate((el) => {
      const seen: string[] = [];
      (window as never as { seen: string[] }).seen = seen;
      for (const type of ["blur", "focus", "compositionstart", "compositionend", "change"]) {
        el.addEventListener(type, () => seen.push(type));
      }
    });
    const place = () =>
      box(view).evaluate((el) => {
        const r = el.getBoundingClientRect();
        return [r.top + (el.ownerDocument.defaultView?.scrollY ?? 0), r.width];
      });
    const before = await place();
    const from = Date.now();
    // Typed slowly, over at least three reads, while rows come in.
    let n = 0;
    const feeder = setInterval(() => {
      n += 1;
      w.step("typing", "T1", `late${n}`, { title: `Late ${n}` });
    }, 1_000);
    for (const ch of "Typing slowly while the card reads ") {
      await page.keyboard.type(ch);
      await sleep(120);
    }
    // A character that is half composed (an input method): it must survive the reads.
    const cdp = await context.newCDPSession(page);
    await cdp.send("Input.imeSetComposition", {
      text: "\u3042",
      selectionStart: 1,
      selectionEnd: 1,
    });
    await sleep(7_000);
    clearInterval(feeder);
    const state = await box(view).evaluate((el: HTMLTextAreaElement) => ({
      active: el.ownerDocument.activeElement === el,
      value: el.value,
      start: el.selectionStart,
      seen: (window as never as { seen: string[] }).seen,
    }));
    expect(
      readsOf("typing", from).filter((c) => c.tool === "kiro_view_activity").length,
    ).toBeGreaterThanOrEqual(2);
    expect(state.active).toBe(true);
    expect(state.value.startsWith("Typing slowly while the card reads ")).toBe(true);
    expect(state.seen).toContain("compositionstart");
    expect(state.seen).not.toContain("blur");
    expect(state.seen).not.toContain("compositionend");
    await cdp.send("Input.insertText", { text: "\u3042" });
    await page.keyboard.type(" and on");
    await pw(box(view)).toHaveValue("Typing slowly while the card reads \u3042 and on");
    // The box did not move, and the cursor is at the end of what was typed.
    expect(await place()).toEqual(before);
    const cursor = await box(view).evaluate((el: HTMLTextAreaElement) => [
      el.selectionStart,
      el.selectionEnd,
      el.value.length,
    ]);
    expect(cursor[0]).toBe(cursor[2]);
    expect(cursor[1]).toBe(cursor[2]);
    await context.close();
  }, 60_000);

  it("keeps a selection in the box through reads, and grows the box to a limit", async () => {
    const w = server.world;
    w.add("select", { title: "Select" });
    w.startTurn("select", "T1", "Go");
    const { page, context, view } = await card("select");
    await box(view).fill("0123456789");
    await box(view).evaluate((el: HTMLTextAreaElement) => {
      el.focus();
      el.setSelectionRange(2, 6);
    });
    const from = Date.now();
    await sleep(7_000);
    expect(readsOf("select", from).length).toBeGreaterThanOrEqual(2);
    const sel = await box(view).evaluate((el: HTMLTextAreaElement) => [
      el.selectionStart,
      el.selectionEnd,
      el.ownerDocument.activeElement === el,
    ]);
    expect(sel).toEqual([2, 6, true]);

    const one = (await box(view).boundingBox())?.height ?? 0;
    await box(view).fill(Array.from({ length: 4 }, (_, i) => `line ${i}`).join("\n"));
    const four = (await box(view).boundingBox())?.height ?? 0;
    expect(four).toBeGreaterThan(one);
    await box(view).fill(Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n"));
    const sixty = (await box(view).boundingBox())?.height ?? 0;
    expect(sixty).toBeLessThanOrEqual(200);
    expect(sixty).toBeGreaterThan(four);
    const scrolls = await box(view).evaluate(
      (el: HTMLTextAreaElement) => el.scrollHeight > el.clientHeight,
    );
    expect(scrolls).toBe(true);
    void page;
    await context.close();
  }, 40_000);

  it("reads nothing while the card is out of sight, lets a call under way finish, and shows its end when back", async () => {
    session("offscreen", { running: true });
    server.holdNext("kiro_send_prompt", 4_000);
    const { page, context, view } = await card("offscreen");
    await box(view).fill("also update the changelog");
    const t0 = Date.now();
    await sendButton(view).click();
    await expect
      .poll(() => readsOf("offscreen", t0).length, { timeout: 3_000 })
      .toBeGreaterThanOrEqual(2);
    // Scroll the card out of sight while the call is out.
    await page.evaluate(() => {
      const spacer = document.createElement("div");
      spacer.style.height = "4000px";
      document.body.prepend(spacer);
      window.scrollTo(0, 0);
    });
    await sleep(1_000);
    const away = Date.now();
    await sleep(8_000);
    expect(readsOf("offscreen", away)).toHaveLength(0);
    // The call was answered meanwhile. Back on screen, the card reads at once.
    await page.evaluate(() => window.scrollTo(0, 4000));
    await expect
      .poll(() => readsOf("offscreen", away).length, { timeout: 5_000 })
      .toBeGreaterThanOrEqual(2);
    await pw(view.locator(".follow .fu-words")).toHaveText(WAITING);
    expect(sendsOf("offscreen")).toHaveLength(1);
    await context.close();
  }, 60_000);

  it("keeps the text of a refused follow-up when Send again cannot go, says why, and sends it when it can", async () => {
    session("again", { ended: true });
    server.refuseNext("kiro_send_prompt", "forbidden");
    const { context, view } = await card("again");
    await box(view).fill("first text");
    await sendButton(view).click();
    await pw(view.locator(".follow .fu-words")).toContainText("Not sent.", { timeout: 8_000 });
    // A second follow-up goes out and is out for 4 seconds, with no effect to see.
    server.delayNext("kiro_send_prompt", 4_000, (a) => a.sessionId === "again");
    await box(view).fill("second text");
    await sendButton(view).click();
    await pw(view.locator(".follow .fu-text")).toHaveText(["first text", "second text"]);
    const again = view.getByRole("button", { name: "Send again" });
    await pw(again).toHaveAttribute("aria-disabled", "true");
    await pw(view.locator(".follow .fu-note").first()).toContainText("Send again waits until");
    await again.click({ force: true });
    await sleep(300);
    // Nothing was sent, and nothing was lost.
    await pw(view.locator(".follow .fu-text").filter({ hasText: "first text" })).toBeVisible();
    await pw(view.locator(".follow .fu-text").filter({ hasText: "second text" })).toBeVisible();
    expect(sendsOf("again")).toHaveLength(2);
    // The second is taken; Send again is now free, and the old entry goes when the new send is taken.
    const secondEntry = view.locator(".follow", { has: view.getByText("second text") });
    await pw(secondEntry.locator(".fu-words")).toHaveText(WAITING, { timeout: 8_000 });
    await pw(again).toHaveAttribute("aria-disabled", "false");
    await again.click();
    await pw(view.locator(".follow .fu-text")).toHaveText(["second text", "first text"]);
    await expect
      .poll(() => promptsOf("again").map((p) => p.prompt), { timeout: 5_000 })
      .toEqual(["second text", "first text"]);
    expect(new Set(sendsOf("again").map((c) => c.args.idempotencyKey)).size).toBe(3);
    await context.close();
  }, 60_000);

  it("asks for the turn of a follow-up that waits: it ran to its end and the session was deleted while the card was away", async () => {
    session("awaydel", { running: true });
    const { page, context, view } = await card("awaydel");
    const text = "also update the changelog";
    await box(view).fill(text);
    await sendButton(view).click();
    await pw(view.locator(".follow .fu-words")).toHaveText(WAITING, { timeout: 8_000 });
    // Out of sight: the prompt runs, ends, and the session is deleted by the automatic close.
    await page.evaluate(() => {
      const spacer = document.createElement("div");
      spacer.style.height = "4000px";
      document.body.prepend(spacer);
      window.scrollTo(0, 0);
    });
    await sleep(1_000);
    const w = server.world;
    w.endTurn("awaydel", "T1");
    w.startTurn("awaydel", "Q1", text);
    w.say("awaydel", "Q1", "Done.");
    w.endTurn("awaydel", "Q1");
    w.remove("awaydel");
    const away = Date.now();
    await page.evaluate(() => window.scrollTo(0, 4000));
    await expect
      .poll(() => readsOf("awaydel", away).length, { timeout: 5_000 })
      .toBeGreaterThanOrEqual(1);
    // It started and ended: the card does not say that it did not run.
    await pw(view.locator(".follow")).toHaveCount(0, { timeout: 5_000 });
    await pw(view.locator("body")).not.toContainText("Did not run");
    const asked = server.calls.filter(
      (c) => c.tool === "kiro_view_activity" && c.args.sessionId === "awaydel" && c.at >= away,
    );
    expect(asked[0]?.args.turns).toContain("Q1");
    await context.close();
  }, 60_000);

  it("asks for the turn of a follow-up that waits: it began long ago while the person was on the list", async () => {
    const w = server.world;
    w.add("longago", { title: "Answer here" });
    w.startTurn("longago", "T1", "Fix the parser");
    w.step("longago", "T1", "a");
    w.listAdd("longago", 1, { title: "Answer here", status: "running" });
    const { page, context } = await newPage();
    const view = await open(page, {});
    const row = view.getByRole("button", { name: /^Open session Answer here/ });
    await row.click({ timeout: 15_000 });
    await pw(view.locator("#compose")).toBeVisible({ timeout: 15_000 });
    const text = "also update the changelog";
    await box(view).fill(text);
    await sendButton(view).click();
    await pw(view.locator(".follow .fu-words")).toHaveText(WAITING, { timeout: 8_000 });
    await view.locator("#back").click();
    await pw(view.locator("#sessions")).toBeVisible();
    // While the person is on the list the prompt runs, and a later turn writes more than 200 events.
    w.endTurn("longago", "T1");
    w.startTurn("longago", "Q1", text);
    w.endTurn("longago", "Q1");
    w.startTurn("longago", "T3", "A long one");
    for (let i = 0; i < 230; i++) {
      w.step("longago", "T3", `x${i}`, { title: `Step ${i}` });
    }
    w.endTurn("longago", "T3");
    await row.click();
    await pw(view.locator("#title")).toHaveText("Answer here", { timeout: 10_000 });
    await pw(view.locator(".turn .asked").first()).toBeVisible({ timeout: 10_000 });
    // The card was shown its turn, because it asked for it: the text is no longer "kept until it starts".
    await pw(view.locator(".follow")).toHaveCount(0, { timeout: 8_000 });
    await pw(view.locator("body")).not.toContainText("The text is kept here");
    await context.close();
  }, 60_000);

  it("reads again for a send after two failed reads: the card does not stay on 'Sent.' for good", async () => {
    session("failedreads", { running: true });
    const { context, view } = await card("failedreads");
    // Two reads fail, as they do when the connection drops: the card stops, and says so.
    server.failNext("kiro_view_activity", 2, "failedreads");
    await pw(view.locator("#notice")).toContainText("could not be read", { timeout: 15_000 });
    const stopped = readsOf("failedreads").length;
    await box(view).fill("also update the changelog");
    await sendButton(view).click();
    await pw(view.locator(".follow .fu-words")).toHaveText(WAITING, { timeout: 8_000 });
    expect(readsOf("failedreads").length).toBeGreaterThan(stopped);
    // Its turn runs: the card reads on and shows it.
    server.world.endTurn("failedreads", "T1");
    server.world.startTurn("failedreads", "Q1", "also update the changelog");
    await pw(view.locator(".follow")).toHaveCount(0, { timeout: 8_000 });
    await context.close();
  }, 60_000);

  /** Sample the places from now on, as often as the browser answers. */
  function sampler(view: FrameLocator) {
    const traces: Array<Record<string, number[]>> = [];
    let on = true;
    const loop = (async () => {
      while (on) {
        try {
          traces.push(await placesOf(view));
        } catch {
          // The frame is not there yet.
        }
        await sleep(50);
      }
    })();
    return {
      async stop() {
        on = false;
        await loop;
        return traces;
      },
    };
  }

  /** Every name with the places it was seen at, when it was seen at more than one. */
  const movers = (traces: Array<Record<string, number[]>>) => {
    const seen = new Map<string, Set<string>>();
    for (const t of traces) {
      for (const [name, at] of Object.entries(t)) {
        seen.set(name, (seen.get(name) ?? new Set()).add(at.join(",")));
      }
    }
    return [...seen].filter(([, at]) => at.size > 1).map(([name, at]) => [name, [...at]]);
  };

  const atEnd = (view: FrameLocator) =>
    view.locator("#log").evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 24);

  for (const where of [
    { name: "on a phone", opts: { width: 390, height: 844, touch: true } },
    // 900 pixels is only a desktop width: the plain host's full screen is one.
    { name: "on a desktop", opts: {} },
  ]) {
    it(`moves neither the log, the box nor a button, from the first paint, ${where.name}`, async () => {
      const id = `still-${where.name.replace(/\s/g, "")}`;
      const w = server.world;
      w.add(id, {
        title:
          "A title that is long enough to wrap onto a second line, and then some more words after it",
        repos: ["me/tool", "me/another-repository-with-a-long-name", "me/docs"],
        links: [{ repo: "me/tool", number: 7, prState: "open" }],
      });
      w.startTurn(id, "T1", "Run");
      w.step(id, "T1", "s0", { title: "Step 0" });
      // The first reads are slow, so that the card is sampled as it first is, before it knows anything.
      server.delayNext("kiro_view_activity", 1_200, (a) => a.sessionId === id);
      server.delayNext("kiro_get_session", 2_400, (a) => a.sessionId === id);
      const { page, context } = await newPage(where.opts);
      const view = await open(page, { sessionId: id });
      const trace = sampler(view);
      await pw(view.locator("#compose")).toBeVisible({ timeout: 15_000 });
      await pw(view.getByRole("link", { name: "me/tool#7" })).toBeVisible({ timeout: 10_000 });
      // The log is of one height and shows a great part of itself: not 38 pixels of 629.
      const height = await view.locator("#log").evaluate((el) => el.clientHeight);
      expect(height).toBeGreaterThanOrEqual(350);

      await box(view).click();
      // Rows come in at three reads.
      for (let i = 1; i <= 3; i++) {
        w.step(id, "T1", `r${i}`, { title: `Row ${i}` });
        await sleep(3_200);
      }
      // A read fails: the notice comes, and goes at the next good read.
      server.failNext("kiro_view_activity", 1, id);
      await pw(view.locator("#notice")).toContainText("The last read failed", { timeout: 8_000 });
      await pw(view.locator("#notice")).toBeHidden({ timeout: 8_000 });
      // A first message, from the box with the focus in it, its turn's start, a second message.
      await box(view).fill("first message");
      await sendButton(view).click();
      await pw(view.locator(".follow .fu-words")).toHaveText(WAITING, { timeout: 8_000 });
      expect(await atEnd(view)).toBe(true);
      w.endTurn(id, "T1");
      w.startTurn(id, "Q1", "first message");
      await pw(view.locator(".follow")).toHaveCount(0, { timeout: 8_000 });
      await box(view).fill("second message");
      await sendButton(view).click();
      await pw(view.locator(".follow .fu-words")).toHaveText(WAITING, { timeout: 8_000 });
      expect(await atEnd(view)).toBe(true);
      expect(await view.locator("#log").evaluate((el) => el.clientHeight)).toBe(height);

      const traces = await trace.stop();
      expect(traces.length).toBeGreaterThan(100);
      // From the first sample, the log has one place and one height; once the box and the buttons
      // are there, each has one place.
      expect(movers(traces)).toEqual([]);
      // The first sample is of a card that has read nothing: its log and the box's place are there
      // already (the box unseen), where they stay.
      expect(traces[0]?.log).toEqual(traces.at(-1)?.log);
      expect(traces[0]?.box).toEqual(traces.at(-1)?.box);
      expect(traces[0]?.["button#refresh"]).toEqual(traces.at(-1)?.["button#refresh"]);
      await context.close();
    }, 90_000);
  }

  it("shows a great part of the log whatever else is going on: 30 lines written while a draft is in the box", async () => {
    const w = server.world;
    w.add("thirty", { title: "Thirty" });
    w.startTurn("thirty", "T1", "Run");
    const { page, context, view } = await card("thirty", { width: 390, height: 844, touch: true });
    await box(view).click();
    await page.keyboard.type("a draft that is not sent");
    const high = await view.locator("#log").evaluate((el) => el.clientHeight);
    const lines = Array.from({ length: 30 }, (_, i) => `Line ${i + 1} of the answer`).join("\n");
    w.say("thirty", "T1", lines);
    await pw(view.locator(".row.said .text")).toContainText("Line 30 of the answer", {
      timeout: 8_000,
    });
    const shown = await view.locator("#log").evaluate((el) => ({
      height: el.clientHeight,
      end: el.scrollHeight - el.scrollTop - el.clientHeight < 24,
      content: el.scrollHeight,
    }));
    expect(shown.height).toBe(high);
    expect(shown.height).toBeGreaterThanOrEqual(350);
    expect(shown.content).toBeGreaterThan(shown.height);
    // It follows its end: the last line is in view.
    expect(shown.end).toBe(true);
    // The person leaves the box and the turn ends: nothing changes in the log's height.
    await view.locator("#title").click();
    w.endTurn("thirty", "T1");
    await pw(view.locator(".ending")).toContainText("Finished", { timeout: 8_000 });
    expect(await view.locator("#log").evaluate((el) => el.clientHeight)).toBe(high);
    await context.close();
  }, 60_000);

  it("takes a click with the mouse on Refresh and on Send again from an empty box that has the focus", async () => {
    session("mouse", { ended: true });
    server.refuseNext("kiro_send_prompt", "forbidden");
    const { page, context, view } = await card("mouse", { width: 390, height: 1500, touch: true });
    await box(view).fill("first text");
    await sendButton(view).click();
    await pw(view.locator(".follow .fu-words")).toContainText("Not sent.", { timeout: 8_000 });
    // The refused entry made the card taller.
    await settled(page);
    // The mouse goes down, waits, and goes up: nothing may have moved under it.
    const place = (target: ReturnType<FrameLocator["locator"]>) =>
      target.evaluate((el) => Math.round(el.getBoundingClientRect().top + scrollY));
    const press = async (target: ReturnType<FrameLocator["locator"]>) => {
      await box(view).focus();
      const at = await target.boundingBox();
      const before = await place(target);
      await page.mouse.move(
        (at?.x ?? 0) + (at?.width ?? 0) / 2,
        (at?.y ?? 0) + (at?.height ?? 0) / 2,
      );
      await page.mouse.down();
      // The box has lost the focus now: the button is where it was.
      expect(await place(target)).toBe(before);
      await sleep(400);
      expect(await place(target)).toBe(before);
      await page.mouse.up();
    };
    const reads = readsOf("mouse").length;
    await press(view.getByRole("button", { name: "Refresh" }));
    await expect.poll(() => readsOf("mouse").length, { timeout: 3_000 }).toBeGreaterThan(reads);
    await press(view.getByRole("button", { name: "Send again" }));
    await expect.poll(() => sendsOf("mouse").length, { timeout: 3_000 }).toBe(2);
    expect(sendsOf("mouse")[1]?.args.prompt).toBe("first text");
    await context.close();
  }, 60_000);

  it("follows its end, and lets a person who has scrolled up read on, after a send as on main", async () => {
    const w = server.world;
    w.add("follow", { title: "Follow" });
    w.startTurn("follow", "T1", "Run");
    for (let i = 0; i < 40; i++) {
      w.step("follow", "T1", `s${i}`, { title: `Step ${i}` });
    }
    const { context, view } = await card("follow", { width: 390, height: 844, touch: true });
    await pw(view.locator(".row.step")).toHaveCount(40, { timeout: 15_000 });
    expect(await atEnd(view)).toBe(true);
    // A person who has scrolled up is not moved by a new row, and is offered a way down.
    await view.locator("#log").evaluate((el) => {
      el.scrollTop = 0;
    });
    w.step("follow", "T1", "new1", { title: "New row" });
    await pw(view.locator("#jump")).toBeVisible({ timeout: 8_000 });
    expect(await view.locator("#log").evaluate((el) => el.scrollTop)).toBeLessThan(24);
    // Sending shows what was sent, at the end, and the way down is not left standing.
    await box(view).fill("a message");
    await sendButton(view).click();
    await pw(view.locator(".follow .fu-words")).toHaveText(WAITING, { timeout: 8_000 });
    expect(await atEnd(view)).toBe(true);
    await pw(view.locator("#jump")).toBeHidden();
    // And it follows its end again when rows come.
    w.step("follow", "T1", "new2", { title: "Another new row" });
    await pw(view.getByText("Another new row")).toBeVisible({ timeout: 8_000 });
    expect(await atEnd(view)).toBe(true);
    await context.close();
  }, 60_000);

  it("takes the line about the box away when the person goes back to the list", async () => {
    const w = server.world;
    w.add("tolist", { title: "Back to the list" });
    w.listAdd("tolist", 1, { title: "Back to the list" });
    server.dropNext("kiro_send_prompt", false, 100);
    const { page, context } = await newPage();
    const view = await open(page, {});
    await view
      .getByRole("button", { name: /^Open session Back to the list/ })
      .click({ timeout: 15_000 });
    await pw(view.locator("#compose")).toBeVisible({ timeout: 15_000 });
    await settled(page);
    await box(view).fill("one thing");
    await sendButton(view).click();
    await pw(view.locator("#compose-note")).toContainText("is not confirmed", { timeout: 15_000 });
    server.stopDropping("kiro_send_prompt");
    await view.locator("#back").click();
    await pw(view.locator("#sessions")).toBeVisible();
    await pw(view.locator("#compose-note")).toBeHidden();
    await pw(view.getByText("is not confirmed").filter({ visible: true })).toHaveCount(0);
    await context.close();
  }, 60_000);

  for (const width of [320, 390]) {
    it(`shows the whole status word with three repositories at ${width} pixels, and the title's second line whole`, async () => {
      const id = `meta${width}`;
      const w = server.world;
      w.add(id, {
        title: "A title that is long enough to take two lines in a card this narrow, at least",
        repos: ["me/tool", "me/another-repository-with-a-long-name", "me/docs"],
      });
      w.startTurn(id, "T1", "Run");
      const { context, view } = await card(id, { width, height: 844, touch: true });
      const status = await view.locator("#status").evaluate((el) => {
        // The page breaks long words anywhere, so a status that is squeezed breaks inside itself
        // ("Runni", "ng") and its second line is cut off: the word must lie on one line.
        const range = document.createRange();
        range.selectNodeContents(el);
        const lines = new Set(Array.from(range.getClientRects()).map((r) => Math.round(r.top)));
        return {
          text: el.textContent,
          cut: lines.size !== 1,
          right: el.getBoundingClientRect().right,
          repos: (el.nextElementSibling as HTMLElement).getBoundingClientRect().left,
        };
      });
      expect(status.text).toBe("Running");
      expect(status.cut).toBe(false);
      expect(status.right).toBeLessThanOrEqual(status.repos);
      // The host's line height for headings: the title is two of its lines, whatever it is.
      for (const lh of ["1.3", "1.4", "1.6"]) {
        const title = await view.locator("#title").evaluate((el, v) => {
          document.documentElement.style.setProperty("--font-heading-sm-line-height", v);
          const line = Number.parseFloat(getComputedStyle(el).lineHeight);
          return { height: el.clientHeight, line };
        }, lh);
        expect(Math.abs(title.height - 2 * title.line), lh).toBeLessThan(1);
      }
      await context.close();
    }, 40_000);
  }

  it("keeps Send inside the card with text at 200% at 390 pixels", async () => {
    session("bigtext", { running: true });
    const { context, view } = await card("bigtext", { width: 390, height: 844, touch: true });
    const inside = await view.locator("body").evaluate(() => {
      document.body.style.fontSize = "28px";
      const card = (document.getElementById("card") as HTMLElement).getBoundingClientRect();
      const send = (document.getElementById("compose-send") as HTMLElement).getBoundingClientRect();
      return { left: send.left >= card.left - 0.5, right: send.right <= card.right + 0.5 };
    });
    expect(inside).toEqual({ left: true, right: true });
    await context.close();
  }, 40_000);

  it("keeps the height of Send, and so the footer, when its label changes with text at 200% at 390 pixels (5p6rsd2e)", async () => {
    session("labels", { running: true });
    const { page, context, view } = await card("labels", { width: 390, height: 844, touch: true });
    await view.locator("body").evaluate(() => {
      document.body.style.fontSize = "28px";
    });
    await pw(sendButton(view)).toHaveText("Send after the running turn");
    const measure = () =>
      view.locator("body").evaluate(() => {
        const top = (sel: string) =>
          Math.round((document.querySelector(sel) as HTMLElement).getBoundingClientRect().top);
        const send = (
          document.getElementById("compose-send") as HTMLElement
        ).getBoundingClientRect();
        return {
          sendHeight: Math.round(send.height),
          sendWidth: Math.round(send.width),
          footer: top(".foot"),
          refresh: top("#refresh"),
        };
      });
    const before = await measure();
    // The turn ends: the button now says "Send now", which takes one line where the other takes two.
    server.world.say("labels", "T1", "Done.");
    server.world.endTurn("labels", "T1");
    await pw(sendButton(view)).toHaveText("Send now", { timeout: 15_000 });
    await settled(page);
    expect(await measure()).toEqual(before);
    await context.close();
  }, 40_000);

  it("makes no request of its own", async () => {
    session("quiet", { ended: true });
    const { page, context } = await newPage();
    const requests: string[] = [];
    page.on("request", (r) => {
      if (r.frame().parentFrame()?.parentFrame() && !/^(data|blob):/.test(r.url())) {
        requests.push(r.url());
      }
    });
    const view = await open(page, { sessionId: "quiet" });
    await pw(view.locator("#compose")).toBeVisible({ timeout: 15_000 });
    await box(view).fill("go");
    await sendButton(view).click();
    await pw(view.locator(".follow .fu-words")).toHaveText(WAITING, { timeout: 8_000 });
    expect(requests).toEqual([]);
    await context.close();
  }, 40_000);
});

describe.skipIf(reason !== undefined || SHOTS === undefined)(
  "screenshots of the follow-up box",
  () => {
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

    const text =
      "Also update the changelog,\nand say in the readme that the parser now takes\ntrailing commas.";

    const states: Array<{
      name: string;
      run: (id: string, view: FrameLocator) => Promise<void>;
      make: (id: string) => void;
    }> = [
      {
        name: "empty",
        make: (id) => session(id, { ended: true }),
        run: async () => undefined,
      },
      {
        name: "typed",
        make: (id) => session(id, { ended: true }),
        run: async (_id, view) => {
          await box(view).fill(text);
        },
      },
      {
        name: "sending",
        make: (id) => {
          session(id, { ended: true });
          server.delayNext("kiro_send_prompt", 90_000, (a) => a.sessionId === id);
        },
        run: async (_id, view) => {
          await box(view).fill(text);
          await sendButton(view).click();
          await pw(view.locator(".follow .fu-words")).toHaveText("Sending\u2026");
        },
      },
      {
        name: "queued-behind-a-running-turn",
        make: (id) => session(id, { running: true }),
        run: async (_id, view) => {
          await box(view).fill(text);
          await sendButton(view).click();
          await pw(view.locator(".follow .fu-words")).toHaveText(WAITING, { timeout: 8_000 });
        },
      },
      {
        name: "refused",
        make: (id) => {
          session(id, { ended: true });
          server.refuseNext("kiro_send_prompt", "forbidden");
        },
        run: async (_id, view) => {
          await box(view).fill(text);
          await sendButton(view).click();
          await pw(view.locator(".follow .fu-words")).toContainText("Not sent.", {
            timeout: 8_000,
          });
        },
      },
      {
        name: "not-confirmed",
        make: (id) => {
          session(id, { ended: true });
          server.dropNext("kiro_send_prompt", false, 100);
        },
        run: async (_id, view) => {
          await box(view).fill(text);
          await sendButton(view).click();
          await pw(view.locator(".follow .fu-words")).toContainText("Not confirmed.", {
            timeout: 15_000,
          });
          server.stopDropping("kiro_send_prompt");
        },
      },
      {
        name: "failed-in-the-queue",
        make: (id) => session(id, { running: true }),
        run: async (id, view) => {
          await box(view).fill(text);
          await sendButton(view).click();
          await pw(view.locator(".follow .fu-words")).toHaveText(WAITING, { timeout: 8_000 });
          const turnId = promptsOf(id).at(-1)?.turnId as string;
          server.world.failPrompt(id, turnId, "session_failed");
          await pw(view.locator(".follow .fu-words")).toContainText("Did not run", {
            timeout: 8_000,
          });
        },
      },
      {
        name: "just-begun",
        make: (id) => {
          server.world.add(id, { title: "Fix the parser" });
          server.world.startTurn(id, "T1", "Fix the parser so that it accepts trailing commas");
          server.world.step(id, "T1", "a", { title: "Fetch notes", status: "in_progress" });
        },
        run: async (_id, view) => {
          await pw(view.locator(".row.step")).toHaveCount(1, { timeout: 8_000 });
        },
      },
      {
        name: "long-log",
        make: (id) => {
          const w = server.world;
          w.add(id, { title: "Fix the parser" });
          w.startTurn(id, "T1", "Fix the parser so that it accepts trailing commas");
          for (let i = 0; i < 30; i++) {
            w.step(id, "T1", `s${i}`, {
              title: `Step ${i + 1}`,
              command: `npm test -- --shard ${i + 1}`,
            });
          }
          w.say(
            id,
            "T1",
            "All shards pass now. The parser takes trailing commas in arrays and objects.",
          );
        },
        run: async (_id, view) => {
          await pw(view.locator(".row.step")).toHaveCount(30, { timeout: 8_000 });
        },
      },
      {
        name: "three-repositories",
        make: (id) => {
          const w = server.world;
          w.add(id, {
            title: "Make the parser take trailing commas in arrays, objects and argument lists",
            repos: ["me/tool", "me/another-repository-with-a-long-name", "me/docs"],
          });
          w.startTurn(id, "T1", "Fix the parser so that it accepts trailing commas");
          w.step(id, "T1", "a", { title: "Fetch notes", status: "in_progress" });
        },
        run: async (_id, view) => {
          await pw(view.locator(".row.step")).toHaveCount(1, { timeout: 8_000 });
        },
      },
      {
        name: "no-box",
        make: (id) => {
          session(id, { ended: true });
          server.world.get(id).status = "failed";
        },
        run: async (_id, view) => {
          await pw(view.locator("#status")).toHaveText("Failed", { timeout: 8_000 });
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
          if (state.name !== "no-box") {
            await pw(view.locator("#compose")).toBeVisible({ timeout: 15_000 });
          }
          await state.run(id, view);
          // The host animates the card's height.
          await sleep(1_000);
          await page.screenshot({ path: join(SHOTS as string, `${state.name}-${combo.name}.png`) });
          await context.close();
        }
      }, 240_000);
    }
  },
);
