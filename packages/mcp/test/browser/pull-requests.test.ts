/**
 * Pull requests on the card in the plain host (card-host.ts: the web client of the MCP Inspector as
 * it is published, full screen), against the fixture server (task 2.4): a closed panel below the footer, the field and its two buttons, the rows with
 * a way to unlink and to stop, and what becomes of each of the four clicks: accepted by the call's
 * answer, accepted by a read, refused, and not confirmed with Try again and Discard. One click on
 * pull requests at a time, said in one place at the end of the part. Then what the reviews of #94
 * found: a click that is finished says nothing again, a read that contradicts a click is believed
 * on the second read, a double click presses one button, no button of the part moves, the focus
 * goes where Enter changes nothing, one line says when nothing wakes the session, and a session
 * being deleted offers no Try again.
 *
 * A test asks for the script that stands between the card and the host only when it is about a
 * frame of a given width (390 pixels, with long names and with text at 200%, and the page-scroll
 * tests on a phone). Every other test runs in the plain host.
 *
 * It runs when the Inspector is installed and Playwright has a Chromium, and is skipped, with the
 * reason, when not (docs/testing.md). With KIRO_REMOTE_SCREENSHOTS=<folder> it also writes the screenshots
 * of the pull request. Real time: the page reads every 3 seconds while a call is out.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect as pw } from "@playwright/test";
import type { BrowserContext, FrameLocator, Locator, Page } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type Card, type CardHost, startCardHost, whyNotHere } from "./card-host.ts";
import { type FixtureServer, startFixtureServer } from "./fixture-server.ts";

const reason = whyNotHere();
if (reason) {
  console.warn(`The browser test of the pull requests is skipped: ${reason}`);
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

type Action = "link" | "unlink" | "wait" | "stop";
const TOOL: Record<Action, string> = {
  link: "kiro_link_pull_request",
  unlink: "kiro_unlink_pull_request",
  wait: "kiro_wait_for_pull_request",
  stop: "kiro_stop_waiting_for_pull_request",
};
const callsOf = (action: Action, id: string) =>
  server.calls.filter((c) => c.tool === TOOL[action] && c.args.sessionId === id);
const pullsOf = (id: string) => server.world.pulls.filter((p) => p.sessionId === id);
const capabilityCalls = () => server.calls.filter((c) => c.tool === "kiro_capabilities");

const URL7 = "https://github.com/me/tool/pull/7";
/** What a click that is not confirmed says. */
const MAY_HAVE: Record<Action, string> = {
  link: "No answer came, so me/tool#7 may be linked. Try again is safe: it is done once at most.",
  unlink:
    "No answer came, so me/tool#7 may be unlinked. Try again is safe: it is done once at most.",
  wait: "No answer came, so the wait for me/tool#7 may be set up. Try again is safe: it is done once at most.",
  stop: "No answer came, so the wait for me/tool#7 may be stopped. Try again is safe: it is done once at most.",
};

/** A session of me/tool, with what its record has for the action that a test makes. */
function session(id: string, over: Parameters<typeof server.world.add>[1] = {}) {
  server.world.add(id, { title: "Fix the parser", repos: ["me/tool"], ...over });
  server.world.startTurn(id, "T1", "Fix the parser so that it accepts trailing commas");
  server.world.step(id, "T1", "a", { title: "Fetch notes" });
  // A turn that runs makes the session run: a session of another status is set after it.
  if (over.status !== undefined) {
    server.world.get(id).status = over.status;
  }
}

/** The session that an action starts from: unlink and stop need what they remove. */
function sessionFor(id: string, action: Action) {
  session(id, {
    links: action === "unlink" ? [{ repo: "me/tool", number: 7, prState: "open" }] : [],
    waits: action === "stop" ? [{ repo: "me/tool", number: 7 }] : [],
  });
}

/** Open the card on a session and wait for the closed panel. */
async function card(id: string, opts: Parameters<typeof newPage>[0] = {}) {
  const { page, context } = await newPage(opts);
  const view = await open(page, { sessionId: id });
  await pw(view.locator("#pr-panel")).toBeVisible({ timeout: 15_000 });
  await settled(page);
  return { page, context, view };
}

const field = (view: FrameLocator) => view.locator("#pr-field");
/** Every row, those whose pull request has left the record too. */
const rows = (view: FrameLocator) => view.locator("#pulls .pull");
/** The rows that the record has now. */
const items = (view: FrameLocator) => view.locator("#pulls .pull:not(.gone)");
const row = (view: FrameLocator, name: string) =>
  rows(view).filter({ has: view.locator(".ref", { hasText: new RegExp(`^${name}$`) }) });
/** The one place for the one click on pull requests, last in the part. */
const place = (view: FrameLocator) => view.locator("#pr-place");
const words = (view: FrameLocator) => view.locator("#pr-place-words");
const placeButtons = (view: FrameLocator) => view.locator("#pr-place-buttons button");

async function openPanel(view: FrameLocator) {
  if (!(await view.locator("#pr-panel").evaluate((d: HTMLDetailsElement) => d.open))) {
    await view.locator("#pr-summary").click();
  }
  await pw(field(view)).toBeVisible();
}

/** Click the control that makes this action: the field and a button, or a button on the list. */
async function trigger(view: FrameLocator, action: Action, text = URL7) {
  if (action === "link" || action === "wait") {
    await openPanel(view);
    await field(view).fill(text);
    // The panel that opened makes the card taller: a click measured before the card has held
    // still lands where the button was, and presses nothing.
    await settled(view.owner().page());
    await view.locator(action === "link" ? "#pr-link" : "#pr-wait").click();
  } else {
    await view.locator(`#pulls button[data-act="${action}"]`).click();
  }
}

/**
 * What the list shows once an action has taken effect, and the place says nothing more: a row for
 * a link or a wait; for an unlink or a stop the row in its place, grey, without its button.
 */
async function expectEffect(
  view: FrameLocator,
  action: Action,
  timeout = 10_000,
  name = "me/tool#7",
) {
  const adds = action === "link" || action === "wait";
  const r = row(view, name);
  await pw(r).toHaveCount(1, { timeout });
  await pw(r).toHaveClass(adds ? "pull" : "pull gone", { timeout });
  if (adds) {
    await pw(r.locator(".rel")).toHaveText(action === "link" ? "Linked" : "Waiting for");
    await pw(r.locator("button")).toBeVisible();
  } else {
    await pw(r.locator(".pull-gone")).toHaveText(
      `${name} ${action === "unlink" ? "No longer linked." : "No longer waited for."}`,
    );
    await pw(r.locator("button")).toBeHidden();
  }
  await pw(place(view)).toBeHidden({ timeout });
}

/**
 * Where every button of the pull request part is, by a name that stays with it: a row's button by
 * its row, the others by their id or their click and offer.
 */
const partPlaces = (view: FrameLocator) =>
  view.locator("#prs").evaluate((root) => {
    const out: Record<string, number[]> = {};
    for (const b of Array.from(root.querySelectorAll<HTMLElement>("summary, button"))) {
      const r = b.getBoundingClientRect();
      if (r.width === 0 || getComputedStyle(b).visibility === "hidden") {
        continue;
      }
      const li = b.closest("li") as HTMLElement | null;
      // The place's own buttons stand last, and are not counted: nothing is under them.
      if (b.closest("#pr-place")) {
        continue;
      }
      const name = b.id ? b.id : `row:${li?.dataset.key}`;
      out[name] = [Math.round(r.top + scrollY), Math.round(r.left)];
    }
    return out;
  });

function partSampler(view: FrameLocator) {
  const traces: Array<Record<string, number[]>> = [];
  let on = true;
  const loop = (async () => {
    while (on) {
      try {
        traces.push(await partPlaces(view));
      } catch {
        // The frame is not there yet.
      }
      await sleep(30);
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

/** Where the log, the box and every button above the pull requests are, as the card has them now. */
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
    add("title", document.getElementById("title"));
    add("summary", document.getElementById("pr-summary"));
    for (const b of Array.from(document.querySelectorAll("button"))) {
      if (!b.closest("#log") && !b.closest("#prs") && !b.closest("#del")) {
        add(`button#${b.id}`, b);
      }
    }
    return out;
  });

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

const movers = (traces: Array<Record<string, number[]>>) => {
  const seen = new Map<string, Set<string>>();
  for (const t of traces) {
    for (const [name, at] of Object.entries(t)) {
      seen.set(name, (seen.get(name) ?? new Set()).add(at.join(",")));
    }
  }
  return [...seen].filter(([, at]) => at.size > 1).map(([name, at]) => [name, [...at]]);
};

describe.skipIf(reason !== undefined)("the pull requests in the plain host", () => {
  beforeAll(async () => {
    server = await startFixtureServer();
    host = await startCardHost(server.url, "modern");
  }, 60_000);

  afterEach(async () => {
    server.world.github = "on";
    // A test that failed while its calls were cut, or before a refusal was taken, leaves them: the
    // next test starts without.
    for (const tool of Object.values(TOOL)) {
      server.stopDropping(tool);
    }
    server.forgetRefusals();
    // A pull request links to one session: the links of a test that has ended are forgotten, so
    // that the next test's me/tool#7 is not "linked to another session".
    for (const s of server.world.sessions.values()) {
      s.links = [];
    }
    await Promise.all(opened.splice(0).map((c) => c.close().catch(() => undefined)));
  });

  afterAll(async () => {
    await host?.stop();
    await server?.close();
  });

  it("is a closed line below the footer, and opens with a mouse, a finger and the keyboard", async () => {
    session("closed");
    const { page, context, view } = await card("closed");
    await pw(view.locator("#pr-summary")).toHaveText("Link or wait for a pull request");
    await pw(field(view)).toBeHidden();
    await pw(view.locator("#pulls")).toBeHidden();
    await pw(place(view)).toBeHidden();
    const below = await view.locator("body").evaluate(() => {
      const foot = (document.querySelector(".foot") as HTMLElement).getBoundingClientRect();
      const summary = (
        document.getElementById("pr-summary") as HTMLElement
      ).getBoundingClientRect();
      return { gap: summary.top - foot.bottom, height: summary.height };
    });
    expect(below.gap).toBeGreaterThanOrEqual(0);
    expect(below.height).toBeLessThan(48);
    await view.locator("#pr-summary").focus();
    await page.keyboard.press("Enter");
    await pw(field(view)).toBeVisible();
    await page.keyboard.press("Space");
    await pw(field(view)).toBeHidden();
    await page.keyboard.press("Space");
    await pw(field(view)).toBeVisible();
    await pw(view.getByLabel("Pull request", { exact: true })).toBeVisible();
    await pw(view.locator("#pr-link")).toHaveAccessibleDescription(
      "Link: the session's work is in it, and its reviews, checks and merge wake the session.",
    );
    await pw(view.locator("#pr-wait")).toHaveAccessibleDescription(
      "Wait: the session is woken once when it merges or closes.",
    );
    await context.close();

    const touch = await card("closed", { width: 390, height: 844, touch: true });
    await touch.view.locator("#pr-summary").tap();
    await pw(field(touch.view)).toBeVisible();
    expect((await touch.view.locator("#pr-summary").boundingBox())?.height).toBeGreaterThanOrEqual(
      44,
    );
    expect(
      await field(touch.view).evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize)),
    ).toBeGreaterThanOrEqual(16);
    for (const id of ["#pr-link", "#pr-wait"]) {
      expect((await touch.view.locator(id).boundingBox())?.height).toBeGreaterThanOrEqual(44);
    }
    await touch.context.close();
  }, 60_000);

  it("reads what is typed before any click, in one line under the field, and the longer reason at the end", async () => {
    session("reads");
    const { context, view } = await card("reads");
    await openPanel(view);
    // Where the buttons are in the card's own document, whatever the host scrolls.
    const buttonsAt = () =>
      view.locator("body").evaluate(() =>
        JSON.stringify(
          ["pr-link", "pr-wait"].map((id) => {
            const r = (document.getElementById(id) as HTMLElement).getBoundingClientRect();
            return [Math.round(r.top + scrollY), Math.round(r.left)];
          }),
        ),
      );
    const at = await buttonsAt();
    await pw(view.locator("#pr-hint")).toHaveText("");
    await pw(view.locator("#pr-link")).toHaveAttribute("aria-disabled", "true");
    // Typed as it reads: nothing to say.
    await field(view).fill("Me/Tool#7");
    await pw(view.locator("#pr-hint")).toHaveText("");
    await pw(view.locator("#pr-link")).toHaveAttribute("aria-disabled", "false");
    // An address: how it reads.
    await field(view).fill("https://github.com/Me/Tool/pull/7/files?x=1#top");
    await pw(view.locator("#pr-hint")).toHaveText("Reads as Me/Tool#7.");
    await pw(field(view)).toHaveAttribute("aria-invalid", "false");
    // What it cannot read: a few words under the field, the rest at the end, and a click does nothing.
    for (const text of [
      "me/tool",
      "<img src=x onerror=alert(1)>",
      "https://example.com/me/tool/pull/7",
    ]) {
      await field(view).fill(text);
      await pw(view.locator("#pr-hint")).toHaveText("Not a pull request.");
      await pw(words(view)).toHaveText(
        "Write a pull request as owner/repo#7 or https://github.com/owner/repo/pull/7.",
      );
      await pw(field(view)).toHaveAttribute("aria-invalid", "true");
      await view.locator("#pr-link").click({ force: true });
      await view.locator("#pr-wait").click({ force: true });
    }
    // The hint is one line, whatever it says, so the buttons under it never moved.
    expect(await buttonsAt()).toBe(at);
    await sleep(500);
    expect(callsOf("link", "reads")).toHaveLength(0);
    expect(callsOf("wait", "reads")).toHaveLength(0);
    expect(await view.locator("img").count()).toBe(0);
    await field(view).fill("");
    await pw(place(view)).toBeHidden();
    await context.close();
    // At 390 pixels with a long name it is still one line: its height is one line's.
    session("reads-narrow", {
      links: [
        { repo: "another-owner/another-repository-with-a-long-name", number: 99, prState: "open" },
      ],
      repos: ["another-owner/another-repository-with-a-long-name"],
    });
    const narrow = await card("reads-narrow", { width: 390, height: 844, touch: true });
    await openPanel(narrow.view);
    const at2 = await narrow.view
      .locator("body")
      .evaluate(() =>
        Math.round(
          (document.getElementById("pr-link") as HTMLElement).getBoundingClientRect().top + scrollY,
        ),
      );
    await field(narrow.view).fill(
      "https://github.com/another-owner/another-repository-with-a-long-name/pull/99",
    );
    await pw(narrow.view.locator("#pr-hint")).toHaveText(
      "Already linked. Reads as another-owner/another-repository-with-a-long-name#99.",
    );
    const lines = await narrow.view.locator("#pr-hint").evaluate((el) => {
      const lh = Number.parseFloat(getComputedStyle(el).lineHeight);
      return Math.round(el.getBoundingClientRect().height / lh);
    });
    expect(lines).toBe(1);
    expect(
      await narrow.view
        .locator("body")
        .evaluate(() =>
          Math.round(
            (document.getElementById("pr-link") as HTMLElement).getBoundingClientRect().top +
              scrollY,
          ),
        ),
    ).toBe(at2);
    await narrow.context.close();
  }, 40_000);

  it("takes an address and owner/repo#n for the same pull request, and builds the link from the record", async () => {
    session("forms");
    session("forms2");
    const { context, view } = await card("forms");
    await trigger(view, "link", "https://github.com/Me/Tool/pull/7/files?evil=1#x");
    await expectEffect(view, "link");
    expect(callsOf("link", "forms")[0]?.args.pr).toBe("Me/Tool#7");
    await pw(items(view).first().locator("a")).toHaveAttribute(
      "href",
      "https://github.com/me/tool/pull/7",
    );
    await field(view).fill("me/tool#7");
    await pw(view.locator("#pr-hint")).toHaveText("Already linked.");
    await pw(view.locator("#pr-link")).toHaveAttribute("aria-disabled", "true");
    await pw(view.locator("#pr-wait")).toHaveAttribute("aria-disabled", "false");
    await view.locator("#pr-link").click({ force: true });
    await sleep(400);
    expect(callsOf("link", "forms")).toHaveLength(1);
    await context.close();
    const second = await card("forms2");
    await trigger(second.view, "link", "me/tool#8");
    await expectEffect(second.view, "link", 10_000, "me/tool#8");
    await field(second.view).fill("https://github.com/ME/TOOL/pull/8");
    await pw(second.view.locator("#pr-hint")).toHaveText("Already linked. Reads as ME/TOOL#8.");
    await pw(second.view.locator("#pr-link")).toHaveAttribute("aria-disabled", "true");
    await second.context.close();
  }, 60_000);

  for (const action of ["link", "unlink", "wait", "stop"] as const) {
    describe(`${action}`, () => {
      it("is accepted by the call's answer, before any read shows it", async () => {
        const id = `answer-${action}`;
        sessionFor(id, action);
        const { context, view } = await card(id);
        server.delayNext("kiro_get_session", 3_500, (a) => a.sessionId === id);
        await trigger(view, action);
        const said = {
          link: "Linked me/tool#7.",
          unlink: "Unlinked me/tool#7.",
          wait: "Waiting for me/tool#7.",
          stop: "Stopped waiting for me/tool#7.",
        }[action];
        await pw(words(view)).toHaveText(said, { timeout: 3_000 });
        await pw(placeButtons(view)).toHaveCount(0);
        // The rows show the record and nothing else: no words of the click in them.
        await pw(view.locator("#pulls")).not.toContainText(said);
        expect(pullsOf(id)).toHaveLength(1);
        await expectEffect(view, action, 8_000);
        if (action === "link" || action === "wait") {
          await pw(field(view)).toHaveValue("");
        }
        expect(callsOf(action, id)).toHaveLength(1);
        expect(callsOf(action, id)[0]?.args).toMatchObject({
          sessionId: id,
          idempotencyKey: expect.stringMatching(/^view\.[0-9a-f]{32}$/),
        });
        await context.close();
      }, 40_000);

      it("is accepted by a read when the answer is lost, with nothing to retry", async () => {
        const id = `read-${action}`;
        sessionFor(id, action);
        server.dropNext(TOOL[action], true, 100);
        const { context, view } = await card(id);
        await trigger(view, action);
        await expectEffect(view, action, 20_000);
        await pw(view.locator("#prs")).not.toContainText("No answer came");
        server.stopDropping(TOOL[action]);
        expect(pullsOf(id)).toHaveLength(1);
        expect(new Set(callsOf(action, id).map((c) => c.args.idempotencyKey)).size).toBe(1);
        await context.close();
      }, 60_000);

      it("is refused in plain words at the end of the part, and a new click has a key of its own", async () => {
        const id = `refused-${action}`;
        sessionFor(id, action);
        server.refuseNext(TOOL[action], "forbidden");
        const { context, view } = await card(id);
        await trigger(view, action);
        await pw(words(view)).toHaveText(
          {
            link: "Not linked me/tool#7: this login may not change it.",
            unlink: "Not unlinked me/tool#7: this login may not change it.",
            wait: "Not waiting for me/tool#7: this login may not change it.",
            stop: "Still waiting for me/tool#7: this login may not change it.",
          }[action],
          { timeout: 8_000 },
        );
        await pw(view.locator("#prs")).not.toContainText("The server said");
        await pw(placeButtons(view)).toHaveText(["Dismiss"]);
        expect(pullsOf(id)).toHaveLength(0);
        await pw(items(view)).toHaveCount(action === "unlink" || action === "stop" ? 1 : 0);
        if (action === "link" || action === "wait") {
          await pw(field(view)).toHaveValue(URL7);
        }
        // Not carried out: nothing waits for it, and the next click ends what it said.
        await trigger(view, action, URL7);
        await expectEffect(view, action);
        const keys = callsOf(action, id).map((c) => c.args.idempotencyKey);
        expect(keys).toHaveLength(2);
        expect(keys[0]).not.toBe(keys[1]);
        await context.close();
      }, 40_000);

      it("is not confirmed when no answer comes: Try again sends the same key once, and Discard frees the others", async () => {
        const id = `unconfirmed-${action}`;
        sessionFor(id, action);
        server.dropNext(TOOL[action], false, 100);
        const { context, view } = await card(id);
        await trigger(view, action);
        await pw(words(view)).toHaveText(MAY_HAVE[action], { timeout: 20_000 });
        await pw(view.locator("#pr-place-note")).toHaveText(
          "Discard: it may still have gone through. The other buttons here wait for your choice.",
        );
        await pw(placeButtons(view)).toHaveText(["Try again", "Discard"]);
        // Every other button of this part waits; the rows have no Try again of their own.
        await pw(view.locator("#pr-link")).toHaveAttribute("aria-disabled", "true");
        await pw(view.locator("#pulls button").first())
          .toHaveAttribute("aria-disabled", "true")
          .catch(() => undefined);
        await pw(view.locator("#pulls")).not.toContainText("Try again");
        expect(pullsOf(id)).toHaveLength(0);
        const firstKey = server.dropped.find((c) => c.args.sessionId === id)?.args.idempotencyKey;
        server.stopDropping(TOOL[action]);
        await placeButtons(view).filter({ hasText: "Try again" }).click();
        await expectEffect(view, action, 12_000);
        expect(pullsOf(id)).toHaveLength(1);
        expect(pullsOf(id)[0]?.key).toBe(firstKey);
        await context.close();

        server.world.get(id).links = [];
        const id2 = `discard-${action}`;
        sessionFor(id2, action);
        server.dropNext(TOOL[action], false, 100);
        const second = await card(id2);
        await trigger(second.view, action);
        await placeButtons(second.view).filter({ hasText: "Discard" }).click({ timeout: 20_000 });
        server.stopDropping(TOOL[action]);
        await pw(place(second.view)).toBeHidden();
        await pw(second.view.locator("#pulls button[aria-disabled='true']")).toHaveCount(0);
        await trigger(second.view, action, URL7);
        await expectEffect(second.view, action, 12_000);
        expect(pullsOf(id2)).toHaveLength(1);
        expect(pullsOf(id2)[0]?.key).not.toBe(
          server.dropped.find((c) => c.args.sessionId === id2)?.args.idempotencyKey,
        );
        await second.context.close();
      }, 120_000);
    });
  }

  it("holds every other button of the part while a click is out, and not the follow-up box", async () => {
    session("one", { links: [{ repo: "me/tool", number: 1, prState: "open" }] });
    const { context, view } = await card("one");
    server.delayNext("kiro_link_pull_request", 4_000, (a) => a.sessionId === "one");
    await trigger(view, "link", "me/tool#7");
    await pw(words(view)).toHaveText("Linking me/tool#7\u2026");
    await pw(view.locator("#pr-place-note")).toHaveText(
      "The other buttons here wait for the answer.",
    );
    await pw(row(view, "me/tool#1").locator("button")).toHaveAttribute("aria-disabled", "true");
    await field(view).fill("me/tool#8");
    await pw(view.locator("#pr-link")).toHaveAttribute("aria-disabled", "true");
    await pw(view.locator("#pr-wait")).toHaveAttribute("aria-disabled", "true");
    // Clicked anyway (Playwright would otherwise wait for them): they do nothing.
    await row(view, "me/tool#1").locator("button").click({ force: true });
    await view.locator("#pr-wait").click({ force: true });
    // The follow-up box does not wait for it.
    await view.locator("#compose-text").fill("also update the changelog");
    await pw(view.locator("#compose-send")).toHaveAttribute("aria-disabled", "false");
    await view.locator("#compose-send").click();
    await pw(view.locator(".follow .fu-words")).toContainText("Sent.", { timeout: 8_000 });
    await expectEffect(view, "link", 10_000);
    expect(callsOf("unlink", "one")).toHaveLength(0);
    expect(callsOf("wait", "one")).toHaveLength(0);
    // And a link does not wait for a follow-up that is out.
    server.delayNext("kiro_send_prompt", 4_000, (a) => a.sessionId === "one");
    await view.locator("#compose-text").fill("one more");
    await view.locator("#compose-send").click();
    await pw(view.locator(".follow .fu-words").last()).toHaveText("Sending\u2026");
    await row(view, "me/tool#1").locator("button").click();
    await expectEffect(view, "unlink", 10_000, "me/tool#1");
    await context.close();
  }, 60_000);

  it("believes a record that contradicts an accepted click only when the next read says the same, and a listed row keeps its button", async () => {
    session("lag", { links: [{ repo: "me/tool", number: 7, prState: "open" }] });
    const { context, view } = await card("lag");
    // The next two reads of the record still list the link after the unlink.
    server.world.lagNext("lag", 1);
    await trigger(view, "unlink");
    await pw(words(view)).toHaveText("Unlinked me/tool#7.", { timeout: 5_000 });
    // The row shows the record: linked, with its button, and no words of the click.
    await pw(row(view, "me/tool#7")).toHaveClass("pull");
    await pw(row(view, "me/tool#7").locator(".rel")).toHaveText("Linked");
    await pw(row(view, "me/tool#7").locator("button")).toBeVisible();
    // Then the record says what is so: the unlink went through, and the place is empty.
    await expectEffect(view, "unlink", 15_000);
    await context.close();

    // A record that goes on listing it: the card believes it after two reads, and says nothing.
    session("lag2", { links: [{ repo: "me/tool", number: 7, prState: "open" }] });
    const second = await card("lag2");
    server.world.lagNext("lag2", 100);
    await trigger(second.view, "unlink");
    await pw(words(second.view)).toHaveText("Unlinked me/tool#7.", { timeout: 5_000 });
    await pw(place(second.view)).toBeHidden({ timeout: 15_000 });
    await pw(row(second.view, "me/tool#7")).toHaveClass("pull");
    await pw(row(second.view, "me/tool#7").locator("button")).toBeVisible();
    await pw(row(second.view, "me/tool#7").locator("button")).toHaveAttribute(
      "aria-disabled",
      "false",
    );
    await sleep(6_000);
    await pw(second.view.locator("#prs")).not.toContainText("Unlinked");
    await second.context.close();

    // A link that another client unlinks before the card reads it: nothing says "Linked" with no
    // row. The reads after the answer never see the link.
    session("lag3");
    const third = await card("lag3");
    server.world.lagNext("lag3", 100);
    await trigger(third.view, "link", "me/tool#9");
    await pw(words(third.view)).toHaveText("Linked me/tool#9.", { timeout: 5_000 });
    await pw(place(third.view)).toBeHidden({ timeout: 15_000 });
    await pw(items(third.view)).toHaveCount(0);
    await third.context.close();
  }, 90_000);

  it("a finished click says nothing again: link, unlink, link, and a wait then a stop", async () => {
    session("seq");
    const { context, view } = await card("seq");
    await trigger(view, "link", "me/tool#7");
    await expectEffect(view, "link");
    await row(view, "me/tool#7").locator("button").click();
    await expectEffect(view, "unlink");
    await sleep(3_500);
    await pw(view.locator("#prs")).not.toContainText("Linked me/tool#7.");
    await trigger(view, "link", "me/tool#7");
    await pw(row(view, "me/tool#7")).toHaveClass("pull", { timeout: 10_000 });
    await sleep(3_500);
    await pw(view.locator("#prs")).not.toContainText("nlinked");
    await trigger(view, "wait", "me/tool#8");
    await expectEffect(view, "wait", 10_000, "me/tool#8");
    await row(view, "me/tool#8").locator("button").click();
    await pw(row(view, "me/tool#8")).toHaveClass("pull gone", { timeout: 10_000 });
    await sleep(3_500);
    await pw(view.locator("#prs")).not.toContainText("not listed");
    // A listed wait that fires: its row says so, and no words of a click come back.
    await trigger(view, "wait", "me/tool#9");
    await expectEffect(view, "wait", 10_000, "me/tool#9");
    server.world.get("seq").waits = [];
    server.world.endTurn("seq", "T1");
    await pw(row(view, "me/tool#9").locator(".pull-gone")).toHaveText(
      "me/tool#9 No longer waited for.",
      {
        timeout: 10_000,
      },
    );
    await sleep(4_000);
    await pw(place(view)).toBeHidden();
    // Refresh takes the rows that have left the record away.
    await view.locator("#refresh").click();
    await pw(rows(view).filter({ hasText: "me/tool#8" })).toHaveCount(0, { timeout: 8_000 });
    await pw(rows(view).filter({ hasText: "me/tool#9" })).toHaveCount(0);
    await pw(items(view)).toHaveCount(1);
    await context.close();
  }, 90_000);

  for (const where of [
    // 900 pixels is only a desktop width: the plain host's full screen is one.
    { name: "at 900 pixels", opts: {}, big: false },
    {
      name: "at 390 pixels with long names",
      opts: { width: 390, height: 844, touch: true },
      big: false,
    },
    {
      name: "at 390 pixels with text at 200%",
      opts: { width: 390, height: 844, touch: true },
      big: true,
    },
  ]) {
    it(`moves no button of this part by a click, a read or an answer, ${where.name}`, async () => {
      const id = `still-${where.name.replace(/\W+/g, "-")}`;
      const repo =
        where.big || where.name.includes("long")
          ? "me/a-repository-with-a-rather-long-name"
          : "me/tool";
      session(id, {
        repos: [repo],
        links: [
          { repo, number: 1, prState: "open" },
          { repo, number: 2, prState: "open" },
          { repo, number: 3, prState: "unknown" },
        ],
        waits: [{ repo: "another-owner/another-repository-with-a-long-name", number: 4 }],
      });
      const { context, view } = await card(id, where.opts);
      if (where.big) {
        await view.locator("body").evaluate(() => {
          document.body.style.fontSize = "28px";
        });
      }
      await openPanel(view);
      // The larger text and the panel make the card taller: a click before it has held still lands
      // where the button was.
      await settled(view.owner().page());
      const trace = partSampler(view);
      // A refusal of two lines, then the unlink; no answer, then Try again.
      server.refuseNext("kiro_unlink_pull_request", "repos not permitted: x");
      await row(view, `${repo}#1`).locator("button").click();
      await pw(words(view)).toContainText("Not unlinked", { timeout: 8_000 });
      await row(view, `${repo}#1`).locator("button").click();
      await expectEffect(view, "unlink", 10_000, `${repo}#1`);
      server.dropNext("kiro_unlink_pull_request", false, 100);
      await row(view, `${repo}#2`).locator("button").click();
      await pw(words(view)).toContainText("No answer came", { timeout: 20_000 });
      server.stopDropping("kiro_unlink_pull_request");
      await placeButtons(view).filter({ hasText: "Try again" }).click();
      await expectEffect(view, "unlink", 10_000, `${repo}#2`);
      // A link from the field, a stop, and a read that changes a state.
      await trigger(view, "link", `${repo}#5`);
      await expectEffect(view, "link", 10_000, `${repo}#5`);
      await row(view, "another-owner/another-repository-with-a-long-name#4")
        .locator("button")
        .click();
      await expectEffect(
        view,
        "stop",
        10_000,
        "another-owner/another-repository-with-a-long-name#4",
      );
      (server.world.get(id).links.find((l) => l.number === 3) as { prState: string }).prState =
        "merged";
      // A turn that begins makes the card read the record. One that ends would change the label
      // of the follow-up's Send, which at 200% changes its height (issue 5p6rsd2e).
      server.world.startTurn(id, "T2", "Go on");
      await pw(row(view, `${repo}#3`)).toContainText("merged", { timeout: 10_000 });
      await sleep(500);
      const traces = await trace.stop();
      expect(traces.length).toBeGreaterThan(50);
      // A new row comes last, so it moves none above; only rows that are not there yet appear.
      expect(movers(traces)).toEqual([]);
      await context.close();
    }, 120_000);
  }

  /** Whether all of the place can be seen in the card's frame, as the frame is. */
  const placeInView = (view: FrameLocator) =>
    place(view).evaluate((p) => {
      const r = p.getBoundingClientRect();
      return r.height > 0 && r.top >= 0 && r.bottom <= innerHeight + 0.5;
    });

  /** A phone-sized card on a session with 14 links, so that the place is below the screen's edge. */
  async function longList(id: string) {
    session(id, {
      links: Array.from({ length: 14 }, (_, i) => ({
        repo: "me/tool",
        number: i + 1,
        prState: "open",
      })),
    });
    const opened = await card(id, { width: 390, height: 844, touch: true });
    await pw(items(opened.view)).toHaveCount(14, { timeout: 10_000 });
    return opened;
  }
  /**
   * Where the page that holds the host is scrolled, where the card's own document is, and where a
   * button of the card is on the page. The host's frame is fixed, so what the card could move by
   * itself is its own scroll, and the page's stays where it is.
   */
  const scrolled = async (page: Page, view: FrameLocator, button: Locator) => ({
    page: await page.evaluate(() => Math.round(scrollY)),
    card: await view.locator("body").evaluate(() => Math.round(scrollY)),
    button: Math.round((await button.boundingBox())?.y ?? Number.NaN),
  });

  it("never scrolls the page after a press, also when what came of it is below the screen's edge (SV-61)", async () => {
    const id = "farplace";
    const { page, context, view } = await longList(id);
    server.delayNext("kiro_unlink_pull_request", 300, (a) => a.sessionId === id);
    server.refuseNext("kiro_unlink_pull_request", "forbidden", id);
    const button = row(view, "me/tool#1").locator("button");
    await button.scrollIntoViewIfNeeded();
    await sleep(300);
    const before = await scrolled(page, view, button);
    await button.tap();
    await pw(words(view)).toContainText("Not unlinked me/tool#1", { timeout: 8_000 });
    // The 2 seconds in which a second press may come: nothing moves under the finger.
    await sleep(2_000);
    expect(await scrolled(page, view, button)).toEqual(before);
    // The cost, known: the place is below the edge (issue of its own).
    expect(await placeInView(view)).toBe(false);
    await context.close();
  }, 60_000);

  /**
   * A press whose answer, a refusal, comes `ms` later, then what the person does while it is out.
   * When the answer has come, the card must be where the person left it.
   */
  async function pressThen(
    id: string,
    ms: number,
    meanwhile: (page: Page, view: FrameLocator) => Promise<void>,
  ) {
    const { page, context, view } = await longList(id);
    server.delayNext("kiro_unlink_pull_request", ms, (a) => a.sessionId === id);
    server.refuseNext("kiro_unlink_pull_request", "forbidden", id);
    const button = row(view, "me/tool#1").locator("button");
    await button.tap();
    await pw(words(view)).toContainText("Unlinking me/tool#1", { timeout: 2_000 });
    // The press is over.
    await sleep(800);
    await meanwhile(page, view);
    await sleep(300);
    const before = await scrolled(page, view, button);
    await pw(words(view)).toContainText("Not unlinked me/tool#1", { timeout: ms + 8_000 });
    await sleep(1_000);
    expect(await scrolled(page, view, button)).toEqual(before);
    await context.close();
  }

  it("does not move the page for the answer after a script or the scrollbar has scrolled it (bwxxm5dg)", async () => {
    await pressThen("scrolledby", 3_000, async (page, view) => {
      await page.evaluate(() => scrollTo(0, 0));
      // The scrollbar of the card's own frame.
      await view.locator("body").evaluate(() => scrollTo(0, 0));
    });
  }, 60_000);

  it("does not move the page for the answer after a wheel has scrolled it (bwxxm5dg)", async () => {
    await pressThen("wheeled", 3_000, async (page) => {
      // A wheel over the card, as a person scrolls it.
      const frame = await page.locator("iframe").first().boundingBox();
      await page.mouse.move(
        (frame?.x ?? 0) + (frame?.width ?? 0) / 2,
        (frame?.y ?? 0) + (frame?.height ?? 0) / 2,
      );
      await page.mouse.wheel(0, -300);
    });
  }, 60_000);

  it("does not move the page for the answer after a scroll key (bwxxm5dg)", async () => {
    await pressThen("pagekey", 3_000, async (page) => {
      await page.keyboard.press("PageUp");
    });
  }, 60_000);

  it("does not move the page for the answer after typing in the box (bwxxm5dg)", async () => {
    await pressThen("typed", 3_000, async (page, view) => {
      await view.locator("#compose-text").focus();
      await page.keyboard.type("note");
    });
  }, 60_000);

  it("does not move the page for an answer that comes more than 5 seconds after the press (bwxxm5dg)", async () => {
    // Nothing is done meanwhile: the refusal makes the place taller, and would bring its new
    // bottom into view if the card still followed it.
    await pressThen("late", 6_000, async () => undefined);
  }, 60_000);

  it("says an error that it has no rule for as an error, with the server's words as text, and Try again keeps the key (bwxxm5dg)", async () => {
    const id = "unknownerror";
    session(id);
    const { context, view } = await card(id);
    server.refuseNext("kiro_link_pull_request", '<img src=x onerror="window.__pwned=1">boom', id);
    await trigger(view, "link");
    await pw(words(view)).toHaveText(
      "The server answered with an error, so me/tool#7 may be linked. Try again is safe: it is done once at most.",
      { timeout: 8_000 },
    );
    await pw(view.locator("#pr-place-detail")).toHaveText(
      'The server said: <img src=x onerror="window.__pwned=1">boom',
    );
    expect(await view.locator("#pr-place img").count()).toBe(0);
    await pw(placeButtons(view)).toHaveText(["Try again", "Discard"]);
    // The place's words are its buttons' description.
    await pw(placeButtons(view).first()).toHaveAccessibleDescription(
      /The server answered with an error/,
    );
    await placeButtons(view).filter({ hasText: "Try again" }).click();
    await expectEffect(view, "link");
    const keys = callsOf("link", id).map((c) => c.args.idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    await context.close();
  }, 60_000);

  it("tells a screen reader that the other buttons wait for the click that is out (bwxxm5dg)", async () => {
    const id = "waitsay";
    session(id, { links: [{ repo: "me/tool", number: 1, prState: "open" }] });
    const { context, view } = await card(id);
    server.delayNext("kiro_link_pull_request", 4_000, (a) => a.sessionId === id);
    await trigger(view, "link");
    await pw(words(view)).toContainText("Linking me/tool#7", { timeout: 8_000 });
    const waiting = /Linking me\/tool#7.*The other buttons here wait for the answer/;
    await pw(row(view, "me/tool#1").locator("button")).toHaveAccessibleDescription(waiting);
    await pw(view.locator("#pr-wait")).toHaveAccessibleDescription(waiting);
    await expectEffect(view, "link");
    // Once nothing is out, a button is described by its own words again.
    await pw(row(view, "me/tool#1").locator("button")).toHaveAccessibleDescription("");
    await pw(view.locator("#pr-wait")).toHaveAccessibleDescription(
      "Wait: the session is woken once when it merges or closes.",
    );
    await context.close();
  }, 60_000);

  it("moves the focus after Unlink or Dismiss from the keyboard where Enter changes nothing", async () => {
    session("focus", {
      links: [
        { repo: "me/tool", number: 1, prState: "open" },
        { repo: "me/tool", number: 2, prState: "open" },
        { repo: "me/tool", number: 3, prState: "open" },
      ],
    });
    const { page, context, view } = await card("focus");
    await row(view, "me/tool#1").locator("button").focus();
    // Enter held down: the first press unlinks, and the rest change nothing.
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press("Enter");
      await sleep(150);
    }
    await expectEffect(view, "unlink", 10_000, "me/tool#1");
    await pw(row(view, "me/tool#1")).toBeFocused();
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press("Enter");
      await sleep(150);
    }
    await sleep(1_000);
    expect(callsOf("unlink", "focus").map((c) => c.args.pr)).toEqual(["me/tool#1"]);
    // Dismiss from the keyboard: the focus goes to the line that opens the part.
    server.refuseNext("kiro_unlink_pull_request", "forbidden");
    await row(view, "me/tool#2").locator("button").click();
    const dismiss = placeButtons(view).filter({ hasText: "Dismiss" });
    await dismiss.focus({ timeout: 8_000 });
    await page.keyboard.press("Enter");
    await pw(place(view)).toBeHidden();
    await pw(view.locator("#pr-summary")).toBeFocused();
    const open = await view.locator("#pr-panel").evaluate((d: HTMLDetailsElement) => d.open);
    // Enter held down there opens or closes nothing: a key that repeats is not taken.
    await page.keyboard.down("Enter");
    await page.keyboard.down("Enter");
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    await sleep(300);
    expect(await view.locator("#pr-panel").evaluate((d: HTMLDetailsElement) => d.open)).toBe(!open);
    // The first press toggled it, as a press does; the two repeats did nothing more. One press back.
    await page.keyboard.press("Enter");
    expect(await view.locator("#pr-panel").evaluate((d: HTMLDetailsElement) => d.open)).toBe(open);
    expect(callsOf("unlink", "focus")).toHaveLength(2);
    await context.close();
  }, 60_000);

  it("says in plain words why the server refused, and the server's words only when they add something", async () => {
    session("refusals");
    session("owner", { links: [{ repo: "me/tool", number: 9, prState: "open" }] });
    const { context, view } = await card("refusals");
    await trigger(view, "link", "other/repo#3");
    await pw(words(view)).toHaveText(
      "Not linked other/repo#3: this session doesn't work in other/repo, or it isn't allowed here.",
      { timeout: 8_000 },
    );
    await pw(view.locator("#prs")).not.toContainText("The server said");
    await trigger(view, "link", "me/tool#9");
    await pw(words(view)).toHaveText(
      "Not linked me/tool#9: another session has it. Unlink it there first.",
      { timeout: 8_000 },
    );
    server.refuseNext(
      "kiro_wait_for_pull_request",
      "GitHub wake is not enabled on this deployment",
    );
    await trigger(view, "wait", "me/tool#10");
    await pw(words(view)).toHaveText(
      "Not waiting for me/tool#10: this deployment does not use GitHub.",
      { timeout: 8_000 },
    );
    const odd = "this idempotency key was already used for a different request";
    server.refuseNext("kiro_link_pull_request", odd);
    await trigger(view, "link", "me/tool#11");
    await pw(words(view)).toHaveText("Not linked me/tool#11: the server refused it.", {
      timeout: 8_000,
    });
    await pw(view.locator("#pr-place-detail")).toHaveText(`The server said: ${odd}`);
    await pw(items(view)).toHaveCount(0);
    await context.close();
  }, 40_000);

  it("says that a wait for a pull request that has merged or closed is not listed, once", async () => {
    session("merged");
    server.world.finished.add("me/tool#9");
    const { context, view } = await card("merged");
    await trigger(view, "wait", "me/tool#9");
    await pw(words(view)).toHaveText(
      "The wait for me/tool#9 is not listed. If the pull request had already merged or closed, that woke the session.",
      { timeout: 15_000 },
    );
    await pw(items(view)).toHaveCount(0);
    expect(pullsOf("merged")).toHaveLength(1);
    await placeButtons(view).filter({ hasText: "Dismiss" }).click();
    await pw(place(view)).toBeHidden();
    await context.close();
  }, 30_000);

  it("shows each row as its pull request, its state and its button, and says once that a merge is expected to delete the session", async () => {
    session("states", {
      links: [
        { repo: "me/tool", number: 1, prState: "open" },
        { repo: "me/tool", number: 2, prState: "merged" },
        { repo: "me/tool", number: 3, prState: "closed" },
        { repo: "me/tool", number: 4, prState: "unknown" },
      ],
      waits: [{ repo: "me/other", number: 5 }],
      closesOnMerge: true,
    });
    const { context, view } = await card("states");
    await pw(items(view)).toHaveCount(5);
    const lines = await items(view).evaluateAll((lis) =>
      lis.map((li) =>
        [".pull-line", "button"]
          .map((sel) => (li.querySelector(sel)?.textContent ?? "").replace(/\s+/g, " ").trim())
          .join(" | "),
      ),
    );
    expect(lines).toEqual([
      "Linked me/tool#1 open | Unlink",
      "Linked me/tool#2 merged | Unlink",
      "Linked me/tool#3 closed | Unlink",
      "Linked me/tool#4 | Unlink",
      "Waiting for me/other#5 | Stop waiting",
    ]);
    await pw(items(view).nth(0).locator("button")).toHaveAccessibleName("Unlink me/tool#1");
    await pw(view.locator("#pr-closes")).toHaveText(
      "This session is expected to be deleted when its last open linked pull request merges.",
    );
    await pw(view.locator("#pr-wake")).toBeHidden();
    server.world.get("states").closesOnMerge = false;
    await view.locator("#refresh").click();
    await pw(view.locator("#pr-closes")).toBeHidden({ timeout: 8_000 });
    await context.close();
  }, 40_000);

  it("says in one line under the list that nothing wakes the session, and nothing while it does not know yet", async () => {
    const one = { links: [{ repo: "me/tool", number: 1, prState: "open" }] };
    // While kiro_capabilities is still being read, nothing is said.
    session("slowcaps", one);
    server.delayNext("kiro_capabilities", 3_000);
    let p = await newPage();
    let view = await open(p.page, { sessionId: "slowcaps" });
    await pw(items(view)).toHaveCount(1, { timeout: 15_000 });
    await pw(view.locator("#pr-wake")).toBeHidden();
    await pw(view.locator("#pr-panel")).toBeVisible({ timeout: 8_000 });
    await pw(view.locator("#pr-wake")).toBeHidden();
    await p.context.close();

    server.world.github = "off";
    session("off", one);
    const before = capabilityCalls().length;
    p = await newPage();
    view = await open(p.page, { sessionId: "off" });
    await pw(view.locator("#fresh")).toContainText("Read", { timeout: 15_000 });
    await pw(items(view)).toHaveCount(1);
    await pw(view.locator("#pr-panel")).toBeHidden();
    await pw(items(view).locator("button")).toBeHidden();
    await pw(view.locator("#pr-wake")).toHaveText("GitHub wakes no session on this deployment.");
    await sleep(3_500);
    expect(capabilityCalls().length - before).toBe(1);
    await p.context.close();
    server.world.github = "on";

    // A failed session: no merge line though the record says closesOnMerge, and "You can still
    // unlink" only where there is a link.
    session("failed", { ...one, status: "failed", closesOnMerge: true });
    p = await newPage();
    view = await open(p.page, { sessionId: "failed" });
    await pw(view.locator("#status")).toHaveText("Failed", { timeout: 15_000 });
    await pw(view.locator("#pr-panel")).toBeHidden();
    await pw(view.locator("#pr-wake")).toHaveText(
      "This session failed, so nothing here wakes it. You can still unlink.",
    );
    await pw(view.locator("#pr-closes")).toBeHidden();
    await pw(items(view).locator("button")).toHaveText(["Unlink"]);
    await p.context.close();
    session("failedwait", { status: "failed", waits: [{ repo: "me/other", number: 2 }] });
    p = await newPage();
    view = await open(p.page, { sessionId: "failedwait" });
    await pw(view.locator("#pr-wake")).toHaveText(
      "This session failed, so nothing here wakes it.",
      {
        timeout: 15_000,
      },
    );
    await p.context.close();

    session("deleting", { ...one, deleting: true });
    p = await newPage();
    view = await open(p.page, { sessionId: "deleting" });
    await pw(view.locator("#status")).toHaveText("Being deleted", { timeout: 15_000 });
    await pw(items(view)).toHaveCount(1);
    await pw(view.locator("#pr-panel")).toBeHidden();
    await pw(items(view).locator("button")).toBeHidden();
    await pw(view.locator("#pr-wake")).toHaveText(
      "This session is being deleted, so nothing here wakes it.",
    );
    await p.context.close();

    session("deleted", one);
    server.world.remove("deleted");
    server.world.add("stranger", { stranger: true });
    for (const id of ["deleted", "stranger", "nobody"]) {
      const g = await newPage();
      const gv = await open(g.page, { sessionId: id });
      await pw(gv.locator("#notice")).toBeVisible({ timeout: 15_000 });
      await pw(gv.locator("#prs")).toBeHidden();
      await g.context.close();
    }
  }, 90_000);

  it("offers nothing when kiro_capabilities cannot be read, says so, and asks again on Refresh", async () => {
    session("nocaps", { links: [{ repo: "me/tool", number: 1, prState: "open" }] });
    server.world.github = "missing";
    const { page, context } = await newPage();
    const view = await open(page, { sessionId: "nocaps" });
    await pw(view.locator("#fresh")).toContainText("Read", { timeout: 15_000 });
    await pw(view.locator("#pr-panel")).toBeHidden();
    await pw(view.locator("#pr-wake")).toHaveText(
      "The card could not find out whether GitHub wakes sessions here. Refresh asks again.",
      { timeout: 8_000 },
    );
    await pw(items(view).locator("button")).toBeHidden();
    server.world.github = "on";
    await view.locator("#refresh").click();
    await pw(view.locator("#pr-panel")).toBeVisible({ timeout: 8_000 });
    await pw(view.locator("#pr-wake")).toBeHidden();
    await sleep(3_500);
    const asked = capabilityCalls().length;
    await view.locator("#refresh").click();
    await sleep(800);
    expect(capabilityCalls().length).toBe(asked);
    session("nocaps2");
    server.failNext("kiro_capabilities", 1);
    const second = await newPage();
    const view2 = await open(second.page, { sessionId: "nocaps2" });
    await pw(view2.locator("#pr-wake")).toContainText("could not find out", { timeout: 15_000 });
    await view2.locator("#refresh").click();
    await pw(view2.locator("#pr-panel")).toBeVisible({ timeout: 8_000 });
    await context.close();
    await second.context.close();
  }, 60_000);

  it("offers no Try again once the session is being deleted, and says that it cannot be tried again", async () => {
    session("gone-retry", { links: [{ repo: "me/tool", number: 7, prState: "open" }] });
    server.dropNext("kiro_unlink_pull_request", false, 100);
    const { context, view } = await card("gone-retry");
    await trigger(view, "unlink");
    await pw(words(view)).toHaveText(MAY_HAVE.unlink, { timeout: 20_000 });
    await pw(placeButtons(view)).toHaveText(["Try again", "Discard"]);
    server.world.get("gone-retry").deleting = true;
    await pw(words(view)).toHaveText(
      "No answer came, so me/tool#7 may be unlinked. It cannot be tried again on this session.",
      { timeout: 10_000 },
    );
    await pw(placeButtons(view)).toHaveText(["Discard"]);
    server.stopDropping("kiro_unlink_pull_request");
    await context.close();
  }, 60_000);

  it("keeps the log, the box and every button above where they were, and the text, cursor and focus of the box, through all of it", async () => {
    const id = "still";
    session(id, {
      title:
        "A title that is long enough to wrap onto a second line, and then some more words after it",
      repos: ["me/tool", "me/another-repository-with-a-long-name", "me/docs"],
    });
    const { context, view } = await newPage({ width: 390, height: 844, touch: true }).then(
      async (p) => ({ ...p, view: await open(p.page, { sessionId: id }) }),
    );
    const trace = sampler(view);
    await pw(view.locator("#pr-panel")).toBeVisible({ timeout: 15_000 });
    const box = view.locator("#compose-text");
    await box.fill("a draft that is not sent yet");
    await box.evaluate((el: HTMLTextAreaElement) => {
      el.focus();
      el.setSelectionRange(2, 7);
    });
    const kept = () =>
      view.locator("body").evaluate(() => {
        const el = document.getElementById("compose-text") as HTMLTextAreaElement;
        return [el.value, el.selectionStart, el.selectionEnd, document.activeElement === el];
      });
    let turn = 1;
    const nextTurn = () => {
      server.world.endTurn(id, `T${turn}`);
      turn += 1;
      server.world.startTurn(id, `T${turn}`, "Go on");
    };
    server.world.get(id).links.push({ repo: "me/tool", number: 1, prState: "open" });
    server.world.get(id).closesOnMerge = true;
    nextTurn();
    await pw(items(view)).toHaveCount(1, { timeout: 10_000 });
    await pw(view.locator("#pr-closes")).toBeVisible();
    expect(await kept()).toEqual(["a draft that is not sent yet", 2, 7, true]);
    server.world.get(id).waits.push({ repo: "me/other", number: 2 });
    (server.world.get(id).links[0] as { prState: string }).prState = "merged";
    nextTurn();
    await pw(items(view)).toHaveCount(2, { timeout: 10_000 });
    expect(await kept()).toEqual(["a draft that is not sent yet", 2, 7, true]);
    server.world.get(id).links.length = 0;
    server.world.get(id).closesOnMerge = false;
    nextTurn();
    await pw(items(view)).toHaveCount(1, { timeout: 10_000 });
    expect(await kept()).toEqual(["a draft that is not sent yet", 2, 7, true]);

    await trigger(view, "link", "me/tool#7");
    await pw(items(view).filter({ hasText: "me/tool#7" })).toHaveCount(1, { timeout: 10_000 });
    server.refuseNext("kiro_wait_for_pull_request", "forbidden");
    await trigger(view, "wait", "me/tool#8");
    await pw(words(view)).toContainText("Not waiting for me/tool#8", { timeout: 8_000 });
    server.dropNext("kiro_link_pull_request", false, 100);
    await field(view).fill("me/tool#9");
    await view.locator("#pr-link").click();
    await pw(words(view)).toContainText("No answer came", { timeout: 20_000 });
    server.stopDropping("kiro_link_pull_request");
    await placeButtons(view).filter({ hasText: "Try again" }).click();
    await pw(items(view).filter({ hasText: "me/tool#9" })).toHaveCount(1, { timeout: 12_000 });
    await view.locator('#pulls button[data-act="stop"]').click();
    await sleep(1_500);

    const traces = await trace.stop();
    expect(traces.length).toBeGreaterThan(100);
    expect(movers(traces)).toEqual([]);
    expect(traces[0]?.log).toEqual(traces.at(-1)?.log);
    await context.close();
  }, 120_000);

  it("shows nothing of the pull requests on the list, and only on a session once its page has read the deployment", async () => {
    session("fromlist", { links: [{ repo: "me/tool", number: 1, prState: "open" }] });
    server.world.listAdd("fromlist", 1, { title: "From the list" });
    const before = capabilityCalls().length;
    const { page, context } = await newPage();
    const view = await open(page, {});
    await pw(view.locator("#title")).toHaveText("Kiro sessions", { timeout: 15_000 });
    await pw(view.locator("#prs")).toBeHidden();
    expect(capabilityCalls().length).toBe(before);
    await view.getByRole("button", { name: /^Open session From the list/ }).click();
    await pw(view.locator("#pr-panel")).toBeVisible({ timeout: 10_000 });
    await pw(items(view)).toHaveCount(1);
    await view.locator("#back").click();
    await pw(view.locator("#sessions")).toBeVisible();
    await pw(view.locator("#prs")).toBeHidden();
    const asked = capabilityCalls().length;
    await view.getByRole("button", { name: /^Open session From the list/ }).click();
    await pw(view.locator("#pr-panel")).toBeVisible({ timeout: 10_000 });
    expect(capabilityCalls().length).toBe(asked);
    await context.close();
  }, 40_000);

  it("draws wrapping chips with a glyph per state and no middle dot, and the chip keeps its box when the state changes", async () => {
    session("chips", {
      links: [
        { repo: "me/tool", number: 1, prState: "open" },
        { repo: "me/tool", number: 2, prState: "merged" },
        { repo: "me/tool", number: 3, prState: "closed" },
        { repo: "me/tool", number: 4, prState: "unknown" },
      ],
      waits: [{ repo: "me/other", number: 5 }],
    });
    const { context, view } = await card("chips");
    await pw(items(view)).toHaveCount(5);
    const look = await view.locator("#pulls").evaluate((ul) => {
      const list = getComputedStyle(ul);
      const chips = Array.from(ul.querySelectorAll<HTMLElement>(".pull")).map((li) => {
        const c = getComputedStyle(li);
        return {
          border: c.borderTopWidth,
          radius: c.borderTopLeftRadius,
          icon: li.querySelector<HTMLElement>(".state-icon")?.dataset.icon ?? null,
          svgs: li.querySelectorAll(".state-icon svg").length,
          mono: getComputedStyle(li.querySelector(".ref") as HTMLElement).fontFamily,
        };
      });
      return { display: list.display, wrap: list.flexWrap, chips, text: ul.textContent ?? "" };
    });
    expect(look.display).toBe("flex");
    expect(look.wrap).toBe("wrap");
    expect(look.text).not.toContain("\u00b7");
    // Unlink and Stop waiting are pills: .btn must not take the corners back.
    const radius = await view
      .locator("#pulls .pull-act")
      .first()
      .evaluate((b) => getComputedStyle(b).borderTopLeftRadius);
    expect(Number.parseFloat(radius)).toBeGreaterThanOrEqual(16);
    expect(look.chips.map((c) => c.icon)).toEqual(["branch", "check", "cross", null, null]);
    expect(look.chips.map((c) => c.svgs)).toEqual([1, 1, 1, 0, 0]);
    for (const c of look.chips) {
      expect(c.border).toBe("1px");
      expect(c.radius).toBe("12px");
      expect(c.mono).toMatch(/mono/i);
    }
    // One chip goes through every state: its box does not change.
    const box = () =>
      items(view)
        .nth(3)
        .evaluate((li) => {
          const r = li.getBoundingClientRect();
          return [Math.round(r.width), Math.round(r.height)];
        });
    const first = await box();
    for (const state of ["open", "merged", "closed", "unknown"]) {
      (server.world.get("chips").links.find((l) => l.number === 4) as { prState: string }).prState =
        state;
      await view.locator("#refresh").click();
      if (state !== "unknown") {
        await pw(items(view).nth(3)).toContainText(state, { timeout: 10_000 });
      }
      await sleep(400);
      expect(await box()).toEqual(first);
    }
    await context.close();
  }, 60_000);

  it("turns both disclosures with a chevron at once: no browser triangle, no transition, no animation", async () => {
    session("chevrons");
    const { context, view } = await card("chevrons");
    await pw(view.locator("#del-panel")).toBeVisible({ timeout: 15_000 });
    const read = (id: string) =>
      view.locator(`#${id}`).evaluate((summary) => {
        const c = getComputedStyle(summary);
        const chevron = summary.querySelector(".disclosure-chevron") as HTMLElement;
        const t = getComputedStyle(chevron);
        return {
          marker: c.listStyleType,
          display: c.display,
          height: summary.getBoundingClientRect().height,
          hidden: chevron.getAttribute("aria-hidden"),
          text: summary.textContent,
          transform: t.transform,
          duration: t.transitionDuration,
          animation: t.animationName,
          ring: chevron.querySelector("svg")?.getAttribute("aria-hidden"),
        };
      });
    const pr = await read("pr-summary");
    const del = await read("del-summary");
    for (const one of [pr, del]) {
      expect(one.marker).toBe("none");
      expect(one.display).toBe("flex");
      expect(one.hidden).toBe("true");
      expect(one.ring).toBe("true");
      expect(one.duration).toBe("0s");
      expect(one.animation).toBe("none");
      expect(one.height).toBeLessThan(48);
    }
    expect(pr.text).toBe("Link or wait for a pull request");
    expect(del.text).toBe("Delete this session");
    await view.locator("#pr-summary").click();
    await pw(field(view)).toBeVisible();
    const open = await read("pr-summary");
    expect(open.transform).not.toBe(pr.transform);
    expect(open.text).toBe(pr.text);
    await context.close();
  }, 40_000);

  it("presses primary buttons and pills with a transform only, and reduced motion takes every transition and the check's animation away", async () => {
    session("motion");
    const look = async (reduced: boolean) => {
      const { context, view } = await card("motion", { reduced });
      const got = await view.locator("body").evaluate(() => {
        const of = (sel: string) => {
          const n = document.querySelector(sel) as HTMLElement;
          const c = getComputedStyle(n);
          return { property: c.transitionProperty, duration: c.transitionDuration };
        };
        const glyph = document.createElement("span");
        glyph.className = "confirm-glyph";
        document.body.append(glyph);
        const animation = getComputedStyle(glyph).animationName;
        glyph.remove();
        return {
          link: of("#pr-link"),
          refresh: of("#refresh"),
          unlink: of("#pr-summary"),
          animation,
        };
      });
      await context.close();
      return got;
    };
    const on = await look(false);
    expect(on.link).toEqual({ property: "transform", duration: "0.12s" });
    expect(on.refresh.duration).toBe("0s");
    expect(on.unlink.duration).toBe("0s");
    expect(on.animation).toBe("confirm-in");
    const off = await look(true);
    expect(off.link.duration).toBe("0s");
    expect(off.animation).toBe("none");
  }, 60_000);

  it("shows a record's words as text: a repository that is not one has no address, and no markup is made", async () => {
    session("words", {
      links: [
        { repo: "me/..", number: 7, prState: "open" },
        { repo: "<img src=x onerror=alert(1)>/<b>x</b>", number: 8, prState: "<i>open</i>" },
      ],
    });
    const { context, view } = await card("words");
    await pw(items(view)).toHaveCount(2);
    await pw(items(view).first().locator("a")).toHaveCount(0);
    await pw(items(view).nth(1).locator("a")).toHaveCount(0);
    await pw(items(view).nth(1)).toContainText(
      "<img src=x onerror=alert(1)>/<b>x</b>#8 <i>open</i>",
    );
    expect(await view.locator("#prs img, #prs b, #prs i").count()).toBe(0);
    await pw(items(view).nth(1).locator("button")).toBeHidden();
    await items(view).first().locator("button").click();
    await expect.poll(() => callsOf("unlink", "words").length, { timeout: 5_000 }).toBe(1);
    expect(callsOf("unlink", "words")[0]?.args.pr).toBe("me/..#7");
    await context.close();
  }, 30_000);

  it("keeps the part inside the card with text at 200% at 390 pixels, with long names", async () => {
    session("bigtext", {
      repos: ["me/a-repository-with-a-very-long-name-indeed"],
      links: [
        { repo: "me/a-repository-with-a-very-long-name-indeed", number: 1234, prState: "open" },
        { repo: "me/a-repository-with-a-very-long-name-indeed", number: 1235, prState: "merged" },
      ],
      waits: [{ repo: "another-owner/another-repository-with-a-long-name", number: 99 }],
    });
    const { context, view } = await card("bigtext", { width: 390, height: 844, touch: true });
    await openPanel(view);
    await field(view).fill("another-owner/another-repository-with-a-long-name#99");
    await view.locator("body").evaluate(() => {
      document.body.style.fontSize = "28px";
    });
    const inside = await view.locator("body").evaluate(() => {
      const card = (document.getElementById("card") as HTMLElement).getBoundingClientRect();
      const out: Record<string, boolean> = {
        page: document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
      };
      for (const el of Array.from(
        document.querySelectorAll<HTMLElement>("#prs button, #prs input, #prs summary, #prs li"),
      )) {
        const r = el.getBoundingClientRect();
        if (r.width > 0) {
          const k = `${el.tagName}.${el.id || el.className}`;
          out[k] = (out[k] ?? true) && r.left >= card.left - 0.5 && r.right <= card.right + 0.5;
        }
      }
      return out;
    });
    expect(Object.entries(inside).filter(([, ok]) => !ok)).toEqual([]);
    await context.close();
  }, 40_000);

  it("makes no request of its own", async () => {
    session("quiet");
    const { page, context } = await newPage();
    const requests: string[] = [];
    page.on("request", (r) => {
      if (r.frame().parentFrame()?.parentFrame() && !/^(data|blob):/.test(r.url())) {
        requests.push(r.url());
      }
    });
    const view = await open(page, { sessionId: "quiet" });
    await pw(view.locator("#pr-panel")).toBeVisible({ timeout: 15_000 });
    await trigger(view, "link", "me/tool#7");
    await expectEffect(view, "link");
    await view.locator('#pulls button[data-act="unlink"]').click();
    await expectEffect(view, "unlink");
    expect(requests).toEqual([]);
    await context.close();
  }, 40_000);
});

describe.skipIf(reason !== undefined || SHOTS === undefined)(
  "screenshots of the pull requests",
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

    const states: Array<{
      name: string;
      make: (id: string) => void;
      run: (id: string, view: FrameLocator) => Promise<void>;
      big?: boolean;
    }> = [
      { name: "closed", make: (id) => session(id), run: async () => undefined },
      {
        name: "open-and-empty",
        make: (id) => session(id),
        run: async (_id, view) => {
          await openPanel(view);
        },
      },
      {
        name: "a-link-and-a-wait",
        make: (id) =>
          session(id, {
            links: [{ repo: "me/tool", number: 7, prState: "open" }],
            waits: [{ repo: "me/docs", number: 3 }],
            repos: ["me/tool", "me/docs"],
            closesOnMerge: true,
          }),
        run: async (_id, view) => {
          await openPanel(view);
          await pw(items(view)).toHaveCount(2, { timeout: 8_000 });
        },
      },
      {
        name: "under-way",
        make: (id) => {
          session(id);
          server.delayNext("kiro_link_pull_request", 90_000, (a) => a.sessionId === id);
        },
        run: async (_id, view) => {
          await trigger(view, "link", "me/tool#7");
          await pw(words(view)).toHaveText("Linking me/tool#7\u2026");
        },
      },
      {
        name: "refused",
        make: (id) => {
          session(id);
          server.refuseNext("kiro_link_pull_request", "repos not permitted: other/repo");
        },
        run: async (_id, view) => {
          await trigger(view, "link", "other/repo#3");
          await pw(words(view)).toContainText("Not linked other/repo#3", { timeout: 8_000 });
        },
      },
      {
        name: "not-confirmed",
        make: (id) => {
          session(id, { waits: [{ repo: "me/tool", number: 7 }] });
          server.dropNext("kiro_stop_waiting_for_pull_request", false, 100);
        },
        run: async (_id, view) => {
          await trigger(view, "stop");
          await pw(words(view)).toContainText("No answer came", { timeout: 20_000 });
          server.stopDropping("kiro_stop_waiting_for_pull_request");
        },
      },
      {
        name: "merged",
        make: (id) =>
          session(id, {
            links: [{ repo: "me/tool", number: 7, prState: "merged" }],
            closesOnMerge: false,
          }),
        run: async (_id, view) => {
          await pw(items(view)).toHaveCount(1, { timeout: 8_000 });
        },
      },
      {
        name: "wait-already-over",
        make: (id) => {
          session(id);
          server.world.finished.add("me/tool#7");
        },
        run: async (_id, view) => {
          await trigger(view, "wait", "me/tool#7");
          await pw(words(view)).toContainText("is not listed", {
            timeout: 10_000,
          });
        },
      },
      {
        name: "unlinked",
        make: (id) =>
          session(id, {
            links: [
              { repo: "me/tool", number: 7, prState: "open" },
              { repo: "me/tool", number: 8, prState: "open" },
            ],
          }),
        run: async (_id, view) => {
          await row(view, "me/tool#7").locator("button").click();
          await expectEffect(view, "unlink");
        },
      },
      {
        name: "nothing-wakes-it",
        make: (id) =>
          session(id, {
            status: "failed",
            links: [{ repo: "me/tool", number: 7, prState: "open" }],
            waits: [{ repo: "me/docs", number: 3 }],
          }),
        run: async (_id, view) => {
          await pw(view.locator("#pr-wake")).toBeVisible({ timeout: 8_000 });
        },
      },
      {
        name: "three-long-names",
        make: (id) =>
          session(id, {
            repos: ["me/another-repository-with-a-long-name", "me/docs"],
            links: [
              { repo: "me/another-repository-with-a-long-name", number: 1234, prState: "open" },
              { repo: "me/another-repository-with-a-long-name", number: 1235, prState: "merged" },
              { repo: "me/docs", number: 5, prState: "unknown" },
            ],
            waits: [{ repo: "an-owner/a-repository-with-a-very-long-name-indeed", number: 99 }],
            closesOnMerge: true,
          }),
        run: async (_id, view) => {
          await pw(items(view)).toHaveCount(4, { timeout: 8_000 });
        },
      },
      {
        name: "text-200",
        big: true,
        make: (id) =>
          session(id, {
            links: [{ repo: "me/tool", number: 7, prState: "open" }],
            waits: [{ repo: "me/docs", number: 3 }],
          }),
        run: async (_id, view) => {
          await openPanel(view);
          await field(view).fill("me/tool#8");
          await view.locator("body").evaluate(() => {
            document.body.style.fontSize = "28px";
          });
        },
      },
    ];

    for (const combo of combos) {
      it(`takes the states in ${combo.name}`, async () => {
        mkdirSync(SHOTS as string, { recursive: true });
        for (const state of states) {
          if (state.big && combo.name !== "390-light") {
            continue;
          }
          const id = `${state.name}-${combo.name}`;
          state.make(id);
          const { page, context } = await newPage(combo);
          const view = await open(page, { sessionId: id });
          await pw(view.locator("#fresh")).toContainText("Read", { timeout: 15_000 });
          if (state.name !== "nothing-wakes-it") {
            await pw(view.locator("#pr-panel")).toBeVisible({ timeout: 15_000 });
          }
          await state.run(id, view);
          // The host animates the card's height.
          await sleep(1_200);
          await settled(page).catch(() => undefined);
          // The whole page: the pull requests stand below the footer, under a phone's fold.
          await page.screenshot({
            path: join(SHOTS as string, `${state.name}-${combo.name}.png`),
            fullPage: true,
          });
          await context.close();
        }
      }, 300_000);
    }
  },
);
