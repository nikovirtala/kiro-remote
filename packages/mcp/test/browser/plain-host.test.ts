/**
 * The card in a plain host: the MCP Inspector as it is published, with nothing of ours between it
 * and the card (card-host.ts, `plain: true`), in the 2026-07-28 protocol, against the real server
 * (real-server.ts, `era: "modern"`). The card is not made for Claude alone, and this host does less:
 * it declares no `message`, takes no note for the model and keeps the card in a frame of its own
 * size, a column of 332 by 550 pixels inline and 1008 by 750 full screen.
 *
 * What a person gets there: the list, a session opened and a running turn followed to its end; a
 * follow-up, a pull request linked and unlinked and a session deleted, with the server's record as
 * the proof; no Discuss in chat and nothing in its place; no note for the model tried; and every
 * part of the card reachable inside the fixed frame. What the card sent is read from its own log
 * (`card.sentByCard()`), which changes nothing.
 *
 * It runs when the Inspector is installed and Playwright has a Chromium, and is skipped, with the
 * reason, when not (docs/testing.md). Real time: the page reads every 3 seconds while a turn runs.
 */

import { expect as pw } from "@playwright/test";
import type { BrowserContext, FrameLocator } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { chunk, toolCall, toolUpdate } from "../view-world.ts";
import { type Card, type CardHost, startCardHost, whyNotHere } from "./card-host.ts";
import { type RealServer, startRealServer } from "./real-server.ts";

const reason = whyNotHere();
if (reason) {
  console.warn(`The browser test of the card in a plain host is skipped: ${reason}`);
}

let server: RealServer;
let host: CardHost;
const opened: BrowserContext[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DISPLAYS = ["inline", "fullscreen"] as const;

async function plainCard(
  args: Record<string, unknown>,
  display: (typeof DISPLAYS)[number] = "inline",
): Promise<{ card: Card; view: FrameLocator }> {
  const card = await host.newCard({ plain: true, display });
  opened.push(card.context);
  const view = await card.open(args);
  return { card, view };
}

/** What the card asked of the host, by method, from its own log. */
const asked = (card: Card, method: string) =>
  card.sentByCard().filter((m) => m.method === method).length;

/** The size of the card's frame and of its document, as the card sees them. */
const frameOf = (view: FrameLocator) =>
  view.locator("body").evaluate(() => ({
    width: innerWidth,
    height: innerHeight,
    scrollWidth: document.documentElement.scrollWidth,
    scrollHeight: document.documentElement.scrollHeight,
  }));

/** The controls that a person can see and that cannot be brought into view whole and uncovered. */
const unreached = (view: FrameLocator) =>
  view.locator("body").evaluate(() => {
    const out: string[] = [];
    for (const el of document.querySelectorAll<HTMLElement>(
      "button, summary, input, textarea, a[href]",
    )) {
      if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) {
        continue;
      }
      el.scrollIntoView({ block: "nearest", inline: "nearest" });
      const r = el.getBoundingClientRect();
      // Layout is in 1/64 pixels and a scroll in whole ones: half a pixel either way is in view.
      const whole =
        r.width > 0 &&
        r.left >= -0.5 &&
        r.top >= -0.5 &&
        r.right <= innerWidth + 0.5 &&
        r.bottom <= innerHeight + 0.5;
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      if (!whole || !(hit === el || el.contains(hit))) {
        out.push(
          `${el.tagName.toLowerCase()}#${el.id} "${(el.textContent ?? "").trim().slice(0, 30)}" at ${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)}`,
        );
      }
    }
    return out;
  });

describe.skipIf(reason !== undefined)("the card in a plain host, against the real server", () => {
  beforeAll(async () => {
    server = await startRealServer({
      scopes: ["sessions:read", "sessions:write", "sessions:delete"],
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

  it("is in a frame of the host's own size, inline and full screen, and the host declares neither message nor the note", async () => {
    server.world.session("size", { title: "Size", status: "idle" });
    for (const [display, width, height] of [
      ["inline", 332, 550],
      ["fullscreen", 1008, 750],
    ] as const) {
      const { card, view } = await plainCard({ sessionId: "size" }, display);
      await pw(view.locator("#title")).toHaveText("Size", { timeout: 15_000 });
      await card.settled();
      const frame = await frameOf(view);
      expect([frame.width, frame.height]).toEqual([width, height]);
      // The host was asked, and its answer to ui/initialize declares neither.
      expect(asked(card, "ui/initialize")).toBe(1);
      await expect(card.received()).rejects.toThrow("a plain host records nothing");
      await card.context.close();
    }
  }, 60_000);

  it("tells the host its size when it opens, and a new one that follows its content as it grows and shrinks", async () => {
    // A host whose frame follows the card (Claude) learns the card's height only from these
    // notifications; a card that stops sending them is cut off there. The Inspector's frame is
    // fixed, so the test reads what the card sent (its own log) against the height of its content.
    server.world.session("size-changes", { title: "Sizes", status: "idle", repos: ["me/tool"] });
    const { card, view } = await plainCard({ sessionId: "size-changes" });
    await pw(view.locator("#pr-summary")).toBeVisible({ timeout: 15_000 });
    await card.settled();
    /** The heights the card has sent the host, in order. */
    const sent = () =>
      card
        .sentByCard()
        .filter((m) => m.method === "ui/notifications/size-changed")
        .map((m) => Number((m.params as { height?: unknown } | undefined)?.height));
    /** The height of the card's content, as a frame that fits it would be. */
    const content = () =>
      view.locator("html").evaluate((html) => {
        const was = html.style.height;
        html.style.height = "max-content";
        const height = Math.ceil(html.getBoundingClientRect().height);
        html.style.height = was;
        return height;
      });
    const reported = async () => {
      const at = await content();
      await expect.poll(() => sent().at(-1), { timeout: 5_000 }).toBe(at);
      return at;
    };
    expect(sent().length, "a size after it opens").toBeGreaterThanOrEqual(1);
    const opened = await reported();
    // It grows: the pull request part opens.
    const before = sent().length;
    await view.locator("#pr-summary").click();
    await pw(view.locator("#pr-field")).toBeVisible();
    const grown = await reported();
    expect(grown).toBeGreaterThan(opened);
    expect(sent().length).toBeGreaterThan(before);
    // It shrinks: the part closes again.
    await view.locator("#pr-summary").click();
    await pw(view.locator("#pr-field")).toBeHidden();
    const shrunk = await reported();
    expect(shrunk).toBeLessThan(grown);
  }, 60_000);

  it("lists the sessions, opens one, follows a running turn to its end and goes back, inline", async () => {
    const w = server.world;
    w.session("l-run", { title: "Follow the build", status: "running", activeTurnId: "T1" });
    await w.turn("l-run", "T1", "running", { prompt: "Run the build" });
    await w.event("l-run", toolCall("T1", "a", "Fetch notes"));
    await w.event("l-run", toolUpdate("T1", "a", "completed"));
    w.session("l-idle", { title: "Update the changelog", status: "idle" });

    const { card, view } = await plainCard({});
    await pw(view.locator("#title")).toHaveText("Kiro sessions", { timeout: 15_000 });
    await card.settled();
    const row = view.getByRole("button", { name: /^Open session Follow the build\. Running/ });
    await pw(row).toHaveCount(1);
    await pw(view.getByRole("button", { name: /^Open session Update the changelog/ })).toHaveCount(
      1,
    );
    await row.click();
    await pw(view.locator("#title")).toHaveText("Follow the build", { timeout: 10_000 });
    await pw(view.locator("#status")).toHaveText("Running");
    await pw(view.locator(".row.step")).toHaveCount(1, { timeout: 10_000 });

    await w.event("l-run", toolCall("T1", "b", "Run Command", "npm run build"));
    await w.event("l-run", chunk("T1", "Built."));
    await pw(view.getByText("Run Command")).toBeVisible({ timeout: 8_000 });
    await pw(view.locator(".row.said .text")).toHaveText("Built.", { timeout: 8_000 });
    await w.turn("l-run", "T1", "completed", { prompt: "Run the build" });
    w.patch("l-run", { status: "idle", activeTurnId: null });
    await pw(view.locator(".ending")).toContainText("Finished (", { timeout: 8_000 });
    await pw(view.locator("#status")).toHaveText("Idle");
    await pw(view.locator(".live")).toBeHidden();

    await view.locator("#back").click();
    await pw(view.locator("#title")).toHaveText("Kiro sessions");
    await pw(view.locator("#sessions")).toBeVisible();
  }, 90_000);

  it("shows no Discuss in chat on an ended turn, and nothing in its place", async () => {
    const w = server.world;
    // Ids as the server makes them: the card offers Discuss in chat only for those.
    const [S, T] = ["01MAPK8SH6V2AHZ7HHZQ9E01Z0", "01MAPK8SH6V2AHZ7HHZQ9E02Z7"];
    w.session(S, { title: "Ended", status: "idle" });
    await w.turn(S, T, "running", { prompt: "Fix the parser" });
    await w.event(S, chunk(T, "Done. The parser takes trailing commas."));
    await w.turn(S, T, "completed", { prompt: "Fix the parser" });
    const { card, view } = await plainCard({ sessionId: S });
    await pw(view.locator(".ending")).toContainText("Finished (", { timeout: 15_000 });
    await sleep(3_500);
    await pw(view.locator(".discuss")).toHaveCount(0);
    await pw(view.getByText(/Discuss in chat|Claude/)).toHaveCount(0);
    // The ending is the last thing of the turn: no empty box where the button would be.
    expect(
      await view
        .locator(".turn")
        .first()
        .evaluate((t) => (t.lastElementChild as HTMLElement).className),
    ).toContain("ending");
    await pw(view.locator("#notice")).toBeHidden();
    expect(asked(card, "ui/message")).toBe(0);
  }, 40_000);

  it("sends a follow-up, links and unlinks a pull request, and deletes the session, which the record shows, and tries no note for the model", async () => {
    const w = server.world;
    w.session("acts", {
      title: "Acts",
      status: "running",
      activeTurnId: "T1",
      repos: ["me/tool"],
    });
    await w.turn("acts", "T1", "running", { prompt: "Work" });
    const { card, view } = await plainCard({ sessionId: "acts" });
    await pw(view.locator("#compose-send")).toHaveText("Send after the running turn", {
      timeout: 15_000,
    });
    await card.settled();

    await view.locator("#compose-text").fill("and the docs");
    await view.locator("#compose-send").click();
    await pw(view.locator(".follow .fu-words")).toHaveText(
      "Sent. The text is kept here until its turn starts.",
      { timeout: 10_000 },
    );
    expect((await w.repo.listQueuedPrompts("acts")).map((p) => p.prompt)).toEqual(["and the docs"]);

    const items = view.locator("#pulls .pull:not(.gone)");
    await view.locator("#pr-summary").click();
    await view.locator("#pr-field").fill("me/tool#7");
    await pw(view.locator("#pr-link")).toHaveAttribute("aria-disabled", "false", {
      timeout: 10_000,
    });
    await view.locator("#pr-link").click();
    await pw(items).toHaveCount(1, { timeout: 10_000 });
    expect((await w.repo.queryLinks("acts")).map((l) => l.pr)).toEqual(["me/tool#7"]);
    await view.getByRole("button", { name: "Unlink me/tool#7" }).click();
    await pw(items).toHaveCount(0, { timeout: 10_000 });
    expect(await w.repo.queryLinks("acts")).toEqual([]);

    await view.locator("#del-summary").click();
    await pw(view.locator("#del-now")).toBeVisible({ timeout: 10_000 });
    await sleep(800);
    await view.locator("#del-now").click();
    await pw(view.locator("#status")).toHaveText("Being deleted", { timeout: 10_000 });
    await pw(view.locator("#notice")).toHaveText("This session is being deleted.");
    expect((await w.repo.getSession("acts"))?.deleteRequestedAt).toBeDefined();

    // The host does not take a note, and the card asked for none, then or later.
    await sleep(3_500);
    expect(asked(card, "ui/update-model-context")).toBe(0);
    expect(asked(card, "ui/message")).toBe(0);
    expect(server.calls.filter((c) => c.tool === "kiro_delete_session")).toHaveLength(1);
  }, 90_000);

  for (const display of DISPLAYS) {
    it(`can reach every part inside the frame, which it scrolls, moves nothing under the pointer after a press, and lets the person scroll to what came of it, ${display}`, async () => {
      const w = server.world;
      const id = `reach-${display}`;
      w.session(id, { title: "A long session", status: "idle", repos: ["me/tool"] });
      // A pull request links to one session at most: each display has numbers of its own.
      const first = display === "inline" ? 1 : 101;
      // Chips wrap in a row, and a full-screen frame takes many in a line: enough of them that the list is
      // taller than any frame, so that what comes of a press stands below its edge.
      for (let n = first; n < first + 80; n++) {
        await w.repo.createLink({
          repo: "me/tool",
          number: n,
          sessionId: id,
          linkedBy: "manual",
          prState: "open",
          headSha: null,
        });
      }
      for (const [i, t] of ["T1", "T2", "T3"].entries()) {
        await w.turn(id, t, "running", { prompt: `Step ${i}` });
        await w.event(id, toolCall(t, `s${i}`, `Step ${i}`));
        await w.event(id, chunk(t, `Result ${i}`));
        await w.turn(id, t, "completed", { prompt: `Step ${i}` });
      }
      const { card, view } = await plainCard({ sessionId: id }, display);
      await pw(view.locator(".turn")).toHaveCount(3, { timeout: 15_000 });
      await view.locator("#pr-summary").click();
      await pw(view.locator("#pr-field")).toBeVisible();
      await card.settled();

      const frame = await frameOf(view);
      // Nothing is wider than the frame, and the card scrolls in it.
      expect(frame.scrollWidth).toBeLessThanOrEqual(frame.width);
      expect(frame.scrollHeight).toBeGreaterThan(frame.height);

      // Each control that a person can see can be brought into view whole, and nothing covers it
      // there: with the delete closed, and open.
      expect(await unreached(view)).toEqual([]);
      await view.locator("#del-summary").click();
      await pw(view.locator("#del-now")).toBeVisible({ timeout: 10_000 });
      expect(await unreached(view)).toEqual([]);
      await view.locator("#del-keep").click();
      await pw(view.locator("#del-now")).toBeHidden();

      // What came of a press, a link the server refuses, is said at the end of the part, below the
      // frame's bottom. Nothing moves under the pointer after the press, and the person reaches
      // the outcome by scrolling the card.
      await view.locator("#pr-field").scrollIntoViewIfNeeded();
      await view.locator("#pr-field").fill("someone/else#3");
      const link = view.locator("#pr-link");
      await pw(link).toHaveAttribute("aria-disabled", "false", { timeout: 10_000 });
      expect(
        await view
          .locator("#pulls")
          .evaluate((l) => l.getBoundingClientRect().bottom > innerHeight),
      ).toBe(true);
      /** The card's scroll, and whether the button pressed is still what is under its centre. */
      const underThePointer = () =>
        link.evaluate((b) => {
          const r = b.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return {
            scrollY: Math.round(scrollY),
            top: Math.round(r.top),
            same: hit === b || b.contains(hit),
          };
        });
      const before = await underThePointer();
      expect(before.same).toBe(true);
      await link.click();
      const place = view.locator("#pr-place");
      await pw(view.locator("#pr-place-words")).toContainText("Not linked someone/else#3", {
        timeout: 10_000,
      });
      // Watched for 1.5 seconds after the outcome is drawn.
      for (let i = 0; i < 15; i++) {
        expect(await underThePointer()).toEqual(before);
        await sleep(100);
      }
      const inView = () =>
        place.evaluate((p) => {
          const r = p.getBoundingClientRect();
          return r.height > 0 && r.top >= 0 && r.bottom <= innerHeight + 0.5;
        });
      expect(await inView()).toBe(false);
      // A wheel over the card, as a person scrolls it.
      const box = await card.page.locator("iframe").first().boundingBox();
      await card.page.mouse.move(
        (box?.x ?? 0) + (box?.width ?? 0) / 2,
        (box?.y ?? 0) + (box?.height ?? 0) / 2,
      );
      for (let i = 0; i < 60 && !(await inView()); i++) {
        await card.page.mouse.wheel(0, 120);
        await sleep(50);
      }
      expect(await inView()).toBe(true);
      await pw(view.locator("#pr-place-words")).toContainText("Not linked someone/else#3");
    }, 90_000);
  }
});
