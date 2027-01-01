/**
 * The card on four surfaces, with one layout (docs/design/session-view-design-spec.md section 7.3):
 *
 * - inline, at 390 and 680 pixels: the frame grows with the card, the log keeps its 24rem;
 * - the side pane of Antigravity (`aux_pane`, 460 by 800) and its sidebar view (`global`, 1024 by
 *   768): a container of its own height, which the log fills, with no `message` and no
 *   `updateModelContext` in the second;
 * - full screen, asked of the host with `app.requestDisplayMode` through the header's toggle, which
 *   is there only where the host lists the mode, once at a time, and which leaves the card inline
 *   and says nothing when the host refuses or fails.
 *
 * The host's context (`displayMode`, `availableDisplayModes`, `containerDimensions`) is what the
 * card-host script says over the Inspector's own (card-host.ts). Each measure is printed at the end,
 * so that a pull request can quote it. With KIRO_REMOTE_SCREENSHOTS=<folder> the test also takes
 * the side pane and the full screen in Light and Dark, in `<folder>/multi-surface/`.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect as pw } from "@playwright/test";
import type { FrameLocator } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type Card,
  type CardHost,
  type CardOptions,
  startCardHost,
  whyNotHere,
} from "./card-host.ts";
import { type FixtureServer, startFixtureServer } from "./fixture-server.ts";

const reason = whyNotHere();
if (reason) {
  console.warn(`The multi-surface test is skipped: ${reason}`);
}
const SHOTS = process.env.KIRO_REMOTE_SCREENSHOTS;

const BUDGET = 0.05;
const POLL_MS = 3_000;
const BASE = Date.parse("2026-01-15T10:00:00.000Z");
/** An id like the server's: Discuss in chat is offered only for those. */
const ENDED = "01MAPK8SH6V2AHZ7HHZQ9E0AZ1";
const TURN = "01MAPK8SH6V2AHZ7HHZQ9E0BZ2";

declare global {
  interface Window {
    __cls?: { value: number; entries: number };
    __anims?: string[];
  }
}

/** Counts the layout shifts that no input caused, in every frame, in `window.__cls`. */
function countShifts(): void {
  const state = { value: 0, entries: 0 };
  window.__cls = state;
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as unknown as Array<{
        value: number;
        hadRecentInput: boolean;
      }>) {
        if (!e.hadRecentInput) {
          state.value += e.value;
          state.entries++;
        }
      }
    }).observe({ type: "layout-shift", buffered: true });
  } catch {
    state.value = Number.NaN;
  }
}

/** The surfaces of the host context. */
const INLINE = { displayMode: "inline", availableDisplayModes: ["inline"] } as const;
const SIDE_PANE = {
  ...INLINE,
  width: 460,
  height: 800,
  containerDimensions: { width: 460, height: 800 },
} as const satisfies CardOptions;
const GLOBAL = {
  ...INLINE,
  width: 1024,
  height: 768,
  containerDimensions: { width: 1024, height: 768 },
} as const satisfies CardOptions;
const FULLSCREEN = {
  displayMode: "fullscreen",
  availableDisplayModes: ["inline", "fullscreen"],
  width: 1024,
  height: 768,
} as const satisfies CardOptions;
const CAN_EXPAND = {
  displayMode: "inline",
  availableDisplayModes: ["inline", "fullscreen"],
  width: 1024,
  height: 768,
} as const satisfies CardOptions;

let server: FixtureServer;
let host: CardHost;
const measured: string[] = [];

/** A session of one ended turn, or a running one, with an id of its own. */
function session(id: string, running = false, steps = 3) {
  const w = server.world;
  w.add(id, { title: "Fix the parser", repos: ["me/tool"] });
  w.startTurn(id, TURN, "Fix the parser so that it accepts trailing commas");
  for (let i = 0; i < steps; i++) {
    w.step(id, TURN, `s${i}`, { title: `Read the file ${i}`, command: `cat src/parser-${i}.ts` });
  }
  w.say(id, TURN, "The parser reads a trailing comma and goes on to the next key.");
  if (!running) {
    w.endTurn(id, TURN);
  }
}

/** Open the card for the host in `options`, and wait until it shows the session. */
async function openCard(options: CardOptions, id: string, extra: { clock?: boolean } = {}) {
  const made = await host.newCard({ ...options, reduced: options.reduced ?? false });
  await made.context.addInitScript(countShifts);
  if (extra.clock) {
    await made.page.clock.install({ time: BASE });
  }
  const view = await made.open({ sessionId: id });
  await pw(view.locator("#title")).toHaveText("Fix the parser", { timeout: 15_000 });
  await pw(view.locator("#log .row").first()).toBeVisible({ timeout: 15_000 });
  await made.settled();
  return { made, view };
}

/** What the card's document is laid out as. */
const layout = (view: FrameLocator) =>
  view.locator("body").evaluate(() => {
    const box = (s: string) => {
      const e = document.querySelector(s);
      if (!e || e.closest("[hidden]")) {
        return null;
      }
      const r = e.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom };
    };
    return {
      vw: innerWidth,
      vh: innerHeight,
      docHeight: document.documentElement.scrollHeight,
      docWidth: document.documentElement.scrollWidth,
      fullHeight: document.documentElement.classList.contains("full-height"),
      cardFullHeight: document.getElementById("card")?.classList.contains("full-height") ?? false,
      fullscreen: document.getElementById("card")?.classList.contains("fullscreen") ?? false,
      shadow: getComputedStyle(document.body).boxShadow,
      card: box("#card"),
      log: box("#log"),
      compose: box("#compose"),
      foot: box("footer.foot"),
      toggle: box("#fullscreen"),
      titleSlot: box("#title-slot"),
      title: box("#title"),
      head: box(".head"),
    };
  });

/** The toggle, as a person and a screen reader meet it. */
const toggleOf = (view: FrameLocator) =>
  view.locator("#fullscreen").evaluate((b) => ({
    hidden: (b as HTMLElement).hidden,
    label: b.getAttribute("aria-label"),
    pressed: b.getAttribute("aria-pressed"),
    icon: (b as HTMLElement).dataset.icon,
    children: b.children.length,
  }));

async function cls(view: FrameLocator): Promise<{ value: number; entries: number }> {
  return (await view.locator("body").evaluate(() => window.__cls)) as {
    value: number;
    entries: number;
  };
}

/** Follow a running session for ten reads of the page's clock, and return the layout shift. */
async function follow(made: Card, view: FrameLocator, id: string): Promise<number> {
  const w = server.world;
  await pw(view.locator(".live")).toHaveText("Kiro is working", { timeout: 15_000 });
  // The reads are what is measured: what the host did to its frame while it opened is not.
  await view.locator("body").evaluate(() => {
    if (window.__cls) {
      window.__cls.value = 0;
      window.__cls.entries = 0;
    }
  });
  let rows = await view.locator("#log .row").count();
  for (let i = 1; i <= 10; i++) {
    if (i % 3 === 0) {
      w.say(id, TURN, `Step ${i}: the parser reads the trailing comma and goes on.`);
    } else {
      w.step(id, TURN, `n${i}`, {
        title: `Run step ${i}`,
        command: i % 2 === 0 ? `npm test -- --run parser-${i}` : undefined,
        status: i === 10 ? "in_progress" : "completed",
      });
    }
    rows++;
    await made.page.clock.runFor(POLL_MS);
    await pw(view.locator("#log .row")).toHaveCount(rows, { timeout: 15_000 });
  }
  await made.page.waitForTimeout(500);
  const { value } = await cls(view);
  expect(value).not.toBeNaN();
  return value;
}

describe.skipIf(reason !== undefined)("the card on four surfaces", () => {
  beforeAll(async () => {
    server = await startFixtureServer();
    host = await startCardHost(server.url, "modern");
  }, 60_000);

  afterAll(async () => {
    await host?.stop();
    await server?.close();
    console.info(`Multi-surface measures:\n${measured.map((m) => `  ${m}`).join("\n")}`);
  });

  describe("inline", () => {
    for (const width of [390, 680]) {
      it(`keeps the log at 24rem and draws no toggle where the host lists inline only (${width} pixels)`, async () => {
        const id = `inline-${width}`;
        session(id);
        const { made, view } = await openCard({ ...INLINE, width, height: 1300 }, id);
        try {
          const l = await layout(view);
          expect(l.fullHeight).toBe(false);
          expect(l.cardFullHeight).toBe(false);
          expect(l.log?.height).toBeCloseTo(384, 0);
          // The frame grows with the card: the card ends where its content does, not at the frame's bottom.
          expect((l.card as NonNullable<typeof l.card>).bottom).toBeLessThan(l.vh - 100);
          expect(l.docWidth).toBeLessThanOrEqual(l.vw);
          expect(l.toggle).toBeNull();
          expect((await toggleOf(view)).hidden).toBe(true);
          // The host asked for no frame, so the inline card draws its own hairline.
          expect(l.shadow).not.toBe("none");
          expect(await made.displayRequests()).toEqual([]);
        } finally {
          await made.context.close();
        }
      }, 90_000);
    }

    it("draws the toggle at the end of the first row of the header, and shows it without moving the title", async () => {
      session("inline-toggle");
      const without = await openCard({ ...INLINE, width: 680, height: 1300 }, "inline-toggle");
      const base = await layout(without.view);
      await without.made.context.close();
      const { made, view } = await openCard(
        { ...CAN_EXPAND, width: 680, height: 1300 },
        "inline-toggle",
      );
      try {
        const l = await layout(view);
        expect(l.toggle).not.toBeNull();
        const t = l.toggle as NonNullable<typeof l.toggle>;
        const head = l.head as NonNullable<typeof l.head>;
        const slot = l.titleSlot as NonNullable<typeof l.titleSlot>;
        // At the trailing end of the header, on its first row, and clear of the title.
        expect(Math.abs(t.right - head.right)).toBeLessThan(1);
        expect(t.y - head.y).toBeLessThanOrEqual(1);
        expect(slot.right).toBeLessThanOrEqual(t.x);
        // The title stays where it was, and keeps its two lines: only its width gives way.
        const was = base.titleSlot as NonNullable<typeof base.titleSlot>;
        expect(Math.abs(slot.y - was.y)).toBeLessThanOrEqual(1);
        expect(slot.height).toBeCloseTo(was.height, 0);
        expect(await toggleOf(view)).toEqual({
          hidden: false,
          label: "Expand to full screen",
          pressed: "false",
          icon: "expand",
          children: 1,
        });
        // A ring of 2px in the accent, 2px out, and a box a mouse can hit.
        await view.locator("#fullscreen").focus();
        await made.page.keyboard.press("Shift+Tab");
        await made.page.keyboard.press("Tab");
        const look = await view.locator("#fullscreen").evaluate((b) => {
          const s = getComputedStyle(b);
          return {
            focused: document.activeElement === b,
            width: s.outlineWidth,
            style: s.outlineStyle,
            offset: s.outlineOffset,
            accent: s.outlineColor,
            wanted: getComputedStyle(document.documentElement).getPropertyValue("--wl-accent"),
          };
        });
        expect(look).toMatchObject({ focused: true, width: "2px", style: "solid", offset: "2px" });
        expect(t.width).toBeGreaterThanOrEqual(32);
        expect(t.height).toBeGreaterThanOrEqual(32);
      } finally {
        await made.context.close();
      }
    }, 90_000);

    it("makes the toggle 44 by 44 pixels for a finger, in the same place", async () => {
      session("inline-touch");
      const { made, view } = await openCard(
        { ...CAN_EXPAND, width: 390, height: 844, touch: true },
        "inline-touch",
      );
      try {
        const l = await layout(view);
        const t = l.toggle as NonNullable<typeof l.toggle>;
        expect(t.width).toBeGreaterThanOrEqual(44);
        expect(t.height).toBeGreaterThanOrEqual(44);
        expect(t.right).toBeLessThanOrEqual(l.vw);
        expect(l.docWidth).toBeLessThanOrEqual(l.vw);
      } finally {
        await made.context.close();
      }
    }, 90_000);

    it("keeps the toggle on the list, beside the title", async () => {
      server.world.sessions.clear();
      server.world.listing.length = 0;
      server.world.add("list-1", { title: "Fix the parser" });
      server.world.listAdd("list-1", 1, { title: "Fix the parser", status: "idle" });
      const made = await host.newCard({ ...CAN_EXPAND, width: 390, height: 900 });
      try {
        const view = await made.open({});
        await pw(view.locator(".session")).toHaveCount(1, { timeout: 15_000 });
        await made.settled();
        expect((await toggleOf(view)).hidden).toBe(false);
        const l = await layout(view);
        const t = l.toggle as NonNullable<typeof l.toggle>;
        const slot = l.titleSlot as NonNullable<typeof l.titleSlot>;
        expect(slot.right).toBeLessThanOrEqual(t.x);
        expect(Math.abs(t.right - (l.head as NonNullable<typeof l.head>).right)).toBeLessThan(1);
      } finally {
        await made.context.close();
      }
    }, 90_000);
  });

  describe("the side pane of Antigravity (aux_pane, 460 by 800)", () => {
    it("fills the height with the log, clips nothing, and has no toggle", async () => {
      session("pane", false, 40);
      const { made, view } = await openCard(SIDE_PANE, "pane");
      try {
        const l = await layout(view);
        expect(l.fullHeight).toBe(true);
        expect(l.cardFullHeight).toBe(true);
        expect(l.fullscreen).toBe(false);
        // The footer stands at the bottom of the pane; what is below it is reached by scrolling.
        expect(l.docWidth).toBeLessThanOrEqual(l.vw);
        const foot = l.foot as NonNullable<typeof l.foot>;
        expect(Math.abs(foot.bottom - (l.vh - 8))).toBeLessThanOrEqual(1);
        const log = l.log as NonNullable<typeof l.log>;
        const compose = l.compose as NonNullable<typeof l.compose>;
        expect(log.height).toBeGreaterThan(384);
        // The log takes what the parts around it leave: nothing between it and the box but the gap.
        expect(compose.y - log.bottom).toBeGreaterThanOrEqual(0);
        expect(compose.y - log.bottom).toBeLessThanOrEqual(10);
        const scrolls = await view
          .locator("#log")
          .evaluate((e) => e.scrollHeight > e.clientHeight + 1 && getComputedStyle(e).overflowY);
        expect(scrolls).toBe("auto");
        // The log that grew to fill the pane still shows its end.
        expect(
          await view
            .locator("#log")
            .evaluate((e) => e.scrollHeight - e.scrollTop - e.clientHeight < 24),
        ).toBe(true);
        // No frame of the host's own, and none of ours: the pane is the window.
        expect(l.shadow).toBe("none");
        expect((await toggleOf(view)).hidden).toBe(true);
        expect(await made.displayRequests()).toEqual([]);
      } finally {
        await made.context.close();
      }
    }, 90_000);

    it("keeps the list inside the pane too, with the last rows reached by scrolling it", async () => {
      server.world.sessions.clear();
      server.world.listing.length = 0;
      for (let i = 0; i < 30; i++) {
        const id = `pane-list-${i}`;
        server.world.add(id, { title: `Session ${i}` });
        server.world.listAdd(id, i + 1, { title: `Session ${i}`, status: "idle" });
      }
      const made = await host.newCard({ ...SIDE_PANE });
      try {
        const view = await made.open({});
        await pw(view.locator(".session")).toHaveCount(30, { timeout: 15_000 });
        await made.settled();
        const l = await view.locator("body").evaluate(() => {
          const list = document.getElementById("list") as HTMLElement;
          return {
            vh: innerHeight,
            docHeight: document.documentElement.scrollHeight,
            listHeight: list.clientHeight,
            listScrolls: list.scrollHeight > list.clientHeight,
          };
        });
        // The whole list view is in the pane, and the list scrolls inside it.
        expect(l.docHeight).toBeLessThanOrEqual(l.vh);
        expect(l.listScrolls).toBe(true);
        expect(l.listHeight).toBeGreaterThan(448);
      } finally {
        await made.context.close();
      }
    }, 90_000);

    for (const dark of [false, true]) {
      it(`stays under ${BUDGET} while a running session is followed (${dark ? "dark" : "light"})`, async () => {
        const id = `pane-cls-${dark ? "d" : "l"}`;
        session(id, true, 6);
        const { made, view } = await openCard({ ...SIDE_PANE, dark }, id, { clock: true });
        try {
          const value = await follow(made, view, id);
          measured.push(`side pane 460x800 ${dark ? "dark" : "light"}: CLS ${value.toFixed(4)}`);
          expect(value).toBeLessThan(BUDGET);
          const l = await layout(view);
          expect(Math.abs((l.foot?.bottom ?? 0) - (l.vh - 8))).toBeLessThanOrEqual(1);
        } finally {
          await made.context.close();
        }
      }, 120_000);
    }
  });

  describe("the sidebar view of Antigravity (global, 1024 by 768)", () => {
    it("is full height, one centered column, and draws no Discuss in chat and sends no note without the capabilities", async () => {
      session(ENDED);
      const made = await host.newCard({ ...GLOBAL, lacks: ["message", "updateModelContext"] });
      try {
        const view = await made.open({ sessionId: ENDED });
        await pw(view.locator("#title")).toHaveText("Fix the parser", { timeout: 15_000 });
        await pw(view.locator("#status")).toHaveText("Idle", { timeout: 15_000 });
        await made.settled();
        const l = await layout(view);
        expect(l.fullHeight).toBe(true);
        expect(Math.abs((l.foot?.bottom ?? 0) - (l.vh - 8))).toBeLessThanOrEqual(1);
        expect(l.docWidth).toBeLessThanOrEqual(l.vw);
        const card = l.card as NonNullable<typeof l.card>;
        // One column of 780 pixels at most, centered, with the same room on both sides.
        expect(card.width).toBeLessThanOrEqual(780);
        expect(Math.abs(card.x - (l.vw - card.right))).toBeLessThanOrEqual(1);
        expect(card.x).toBeGreaterThan(16);
        expect(l.shadow).toBe("none");
        expect((await toggleOf(view)).hidden).toBe(true);
        // A host without `message` gets no Discuss in chat.
        await pw(view.locator("[data-discuss]")).toHaveCount(0);
        // A follow-up is sent, and the card never offers the host a note for the model.
        await view.locator("#compose-text").fill("also update the changelog");
        await view.locator("#compose-send").click();
        await pw(view.locator("#log")).toContainText("also update the changelog", {
          timeout: 15_000,
        });
        await made.page.waitForTimeout(500);
        expect(await made.contexts()).toEqual([]);
        expect(await made.messages()).toEqual([]);
        expect(
          (await made.received()).filter((r) => r.method === "ui/update-model-context"),
        ).toEqual([]);
      } finally {
        await made.context.close();
      }
    }, 90_000);
  });

  describe("full screen", () => {
    it("is asked of the host by the toggle, once for a double click, and the card goes full height and back", async () => {
      session("fs-toggle");
      const { made, view } = await openCard({ ...CAN_EXPAND, displayDelayMs: 300 }, "fs-toggle");
      try {
        const inline = await layout(view);
        expect(inline.fullHeight).toBe(false);
        // A double click, while the host takes its time: one request.
        await view.locator("#fullscreen").dblclick();
        await pw.poll(async () => (await toggleOf(view)).pressed, { timeout: 10_000 }).toBe("true");
        await made.settled();
        expect(await made.displayRequests()).toEqual(["fullscreen"]);
        const full = await layout(view);
        expect(full.fullHeight).toBe(true);
        expect(full.fullscreen).toBe(true);
        expect(Math.abs((full.foot?.bottom ?? 0) - (full.vh - 8))).toBeLessThanOrEqual(1);
        expect(full.shadow).toBe("none");
        expect(await toggleOf(view)).toEqual({
          hidden: false,
          label: "Exit full screen",
          pressed: "true",
          icon: "collapse",
          children: 1,
        });
        // The log fills the window, and the card is one centered column of 780 pixels.
        const log = full.log as NonNullable<typeof full.log>;
        expect(log.height).toBeGreaterThan(384);
        const card = full.card as NonNullable<typeof full.card>;
        expect(card.width).toBeCloseTo(780, 0);
        expect(Math.abs(card.x - (full.vw - card.right))).toBeLessThanOrEqual(1);
        // The title's row is where it was, and the toggle is still at the end of the header.
        const was = inline.titleSlot as NonNullable<typeof inline.titleSlot>;
        const now = full.titleSlot as NonNullable<typeof full.titleSlot>;
        expect(Math.abs(now.y - was.y)).toBeLessThanOrEqual(1);
        expect(now.height).toBeCloseTo(was.height, 0);
        expect(
          Math.abs(
            (full.toggle as NonNullable<typeof full.toggle>).right -
              (full.head as NonNullable<typeof full.head>).right,
          ),
        ).toBeLessThan(1);

        // Back.
        await view.locator("#fullscreen").click();
        await pw
          .poll(async () => (await toggleOf(view)).pressed, { timeout: 10_000 })
          .toBe("false");
        await made.settled();
        expect(await made.displayRequests()).toEqual(["fullscreen", "inline"]);
        const back = await layout(view);
        expect(back.fullHeight).toBe(false);
        expect(back.log?.height).toBeCloseTo(384, 0);
        expect((await toggleOf(view)).label).toBe("Expand to full screen");
      } finally {
        await made.context.close();
      }
    }, 90_000);

    it("settles the log in once for 200 ms on entering, and not with reduced motion", async () => {
      for (const reduced of [false, true]) {
        const id = `fs-motion-${reduced}`;
        session(id);
        const { made, view } = await openCard({ ...CAN_EXPAND, reduced }, id);
        try {
          await view.locator("body").evaluate(() => {
            window.__anims = [];
            document.addEventListener(
              "animationstart",
              (e) => {
                const a = e as AnimationEvent;
                window.__anims?.push(`${(a.target as Element).id}:${a.animationName}`);
              },
              true,
            );
          });
          await view.locator("#fullscreen").click();
          await pw
            .poll(async () => (await toggleOf(view)).pressed, { timeout: 10_000 })
            .toBe("true");
          await made.page.waitForTimeout(500);
          const started = await view.locator("body").evaluate(() => window.__anims);
          const card = await view.locator("#card").evaluate((e) => e.className);
          expect(card).not.toContain("expanding");
          if (reduced) {
            expect(started).toEqual([]);
          } else {
            expect(started).toEqual(["log:expand-in"]);
          }
          // Leaving and coming again settles it again, and leaving moves nothing.
          await view.locator("#fullscreen").click();
          await pw
            .poll(async () => (await toggleOf(view)).pressed, { timeout: 10_000 })
            .toBe("false");
          await made.page.waitForTimeout(400);
          expect((await view.locator("body").evaluate(() => window.__anims))?.length).toBe(
            reduced ? 0 : 1,
          );
        } finally {
          await made.context.close();
        }
      }
    }, 120_000);

    it("uses only transform and opacity, for 200 ms, once", async () => {
      session("fs-shape");
      const { made, view } = await openCard(CAN_EXPAND, "fs-shape");
      try {
        await view.locator("#fullscreen").click();
        const found = await view.locator("#log").evaluate(async () => {
          const until = Date.now() + 1_500;
          while (Date.now() < until) {
            const a = document
              .getElementById("log")
              ?.getAnimations()
              .find((x) => (x as CSSAnimation).animationName === "expand-in");
            if (a) {
              const t = a.effect?.getTiming();
              const keys = (a.effect as KeyframeEffect).getKeyframes();
              return {
                duration: t?.duration,
                iterations: t?.iterations,
                // A CSS animation carries its timing function on each keyframe.
                easing: keys[0]?.easing,
                properties: [
                  ...new Set(
                    keys.flatMap((k) =>
                      Object.keys(k).filter(
                        (p) => !["offset", "easing", "composite", "computedOffset"].includes(p),
                      ),
                    ),
                  ),
                ].sort(),
              };
            }
            await new Promise((r) => requestAnimationFrame(r));
          }
          return null;
        });
        expect(found).toEqual({
          duration: 200,
          iterations: 1,
          easing: "ease-out",
          properties: ["opacity", "transform"],
        });
      } finally {
        await made.context.close();
      }
    }, 90_000);

    for (const answer of ["refuses", "fails"] as const) {
      it(`stays inline and says nothing when the host ${answer}`, async () => {
        const id = `fs-${answer}`;
        session(id);
        const { made, view } = await openCard({ ...CAN_EXPAND, displayAnswer: answer }, id);
        try {
          const before = await layout(view);
          await view.locator("#fullscreen").click();
          await pw.poll(async () => (await made.displayRequests()).length).toBe(1);
          await made.page.waitForTimeout(500);
          const after = await layout(view);
          expect(after.fullHeight).toBe(false);
          expect(after.log?.height).toBe(before.log?.height);
          expect(await toggleOf(view)).toMatchObject({ pressed: "false", icon: "expand" });
          await pw(view.locator("#notice")).toBeHidden();
          expect(await view.locator("#announce").textContent()).toBe("");
          // The press is not lost: the host may say yes next time, and one press is one request.
          await made.answerDisplayMode("accepts");
          await view.locator("#fullscreen").click();
          await pw
            .poll(async () => (await toggleOf(view)).pressed, { timeout: 10_000 })
            .toBe("true");
          expect(await made.displayRequests()).toEqual(["fullscreen", "fullscreen"]);
        } finally {
          await made.context.close();
        }
      }, 90_000);
    }

    it("follows a host that answers the request and sends no change of context", async () => {
      session("fs-quiet");
      const { made, view } = await openCard(CAN_EXPAND, "fs-quiet");
      try {
        // The host answers with the mode and tells the card nothing more: the answer is what the card shows.
        await view.locator("body").evaluate(() => {
          window.addEventListener(
            "message",
            (event) => {
              const rpc = event.data as { method?: string } | null;
              if (rpc?.method === "ui/notifications/host-context-changed") {
                event.stopImmediatePropagation();
              }
            },
            true,
          );
        });
        await view.locator("#fullscreen").click();
        await pw.poll(async () => (await toggleOf(view)).pressed, { timeout: 10_000 }).toBe("true");
        expect((await layout(view)).fullHeight).toBe(true);
      } finally {
        await made.context.close();
      }
    }, 90_000);

    it("opens in full screen when the host says so, with the way out in the header", async () => {
      session("fs-open");
      const { made, view } = await openCard(FULLSCREEN, "fs-open");
      try {
        const l = await layout(view);
        expect(l.fullHeight).toBe(true);
        expect(l.fullscreen).toBe(true);
        expect(await toggleOf(view)).toMatchObject({ pressed: "true", icon: "collapse" });
        // Opening is no change of mode: nothing settles in.
        expect(await view.locator("#card").evaluate((e) => e.className)).not.toContain("expanding");
      } finally {
        await made.context.close();
      }
    }, 90_000);

    it("stays under the budget of layout shift in full screen, while a session is followed", async () => {
      session("fs-cls", true, 6);
      const { made, view } = await openCard(FULLSCREEN, "fs-cls", { clock: true });
      try {
        const value = await follow(made, view, "fs-cls");
        measured.push(`full screen 1024x768 light: CLS ${value.toFixed(4)}`);
        expect(value).toBeLessThan(BUDGET);
      } finally {
        await made.context.close();
      }
    }, 120_000);

    it("stays under the budget of layout shift inline, at 390 and 680 pixels", async () => {
      for (const width of [390, 680]) {
        const id = `inline-cls-${width}`;
        session(id, true, 3);
        const { made, view } = await openCard({ ...CAN_EXPAND, width, height: 1300 }, id, {
          clock: true,
        });
        try {
          const value = await follow(made, view, id);
          measured.push(`inline ${width}px with the toggle, light: CLS ${value.toFixed(4)}`);
          expect(value).toBeLessThan(BUDGET);
        } finally {
          await made.context.close();
        }
      }
    }, 180_000);
  });

  describe("the plain host (the Inspector as it is published)", () => {
    it("offers full screen where the Inspector lists it, and the Inspector's own answer takes the card there and back", async () => {
      session("plain-fs");
      const made = await host.newCard({ plain: true, display: "inline" });
      try {
        const view = await made.open({ sessionId: "plain-fs" });
        await pw(view.locator("#title")).toHaveText("Fix the parser", { timeout: 15_000 });
        await made.settled();
        // The Inspector's column has a fixed height of 550: the log keeps its inline 24rem there.
        expect((await layout(view)).log?.height).toBeCloseTo(384, 0);
        expect(await toggleOf(view)).toMatchObject({ hidden: false, pressed: "false" });
        await view.locator("#fullscreen").click();
        await pw.poll(async () => (await toggleOf(view)).pressed, { timeout: 10_000 }).toBe("true");
        await made.settled();
        const full = await layout(view);
        expect(full.fullscreen).toBe(true);
        // Wider than its 332-pixel column: the Inspector maximized the frame.
        expect(full.vw).toBeGreaterThan(600);
        await view.locator("#fullscreen").click();
        await pw
          .poll(async () => (await toggleOf(view)).pressed, { timeout: 10_000 })
          .toBe("false");
        const asked = made
          .sentByCard()
          .filter((m) => m.method === "ui/request-display-mode")
          .map((m) => (m.params as { mode?: string }).mode);
        expect(asked).toEqual(["fullscreen", "inline"]);
      } finally {
        await made.context.close();
      }
    }, 90_000);

    it("does not settle in with motion when the host opens the card full screen by itself", async () => {
      session("plain-open");
      const made = await host.newCard({ plain: true, display: "fullscreen" });
      try {
        await made.context.addInitScript(() => {
          window.__anims = [];
          document.addEventListener(
            "animationstart",
            (e) => window.__anims?.push((e as AnimationEvent).animationName),
            true,
          );
        });
        const view = await made.open({ sessionId: "plain-open" });
        await pw(view.locator("#title")).toHaveText("Fix the parser", { timeout: 15_000 });
        await made.settled();
        expect((await layout(view)).fullscreen).toBe(true);
        expect(await view.locator("body").evaluate(() => window.__anims)).not.toContain(
          "expand-in",
        );
      } finally {
        await made.context.close();
      }
    }, 90_000);
  });

  describe.skipIf(SHOTS === undefined)("screenshots", () => {
    const folder = join(SHOTS ?? "", "multi-surface");

    async function shoot(
      options: CardOptions,
      open: Record<string, unknown>,
      file: string,
      id?: string,
    ) {
      mkdirSync(folder, { recursive: true });
      const made = await host.newCard({ ...options, reduced: true });
      try {
        await made.page.clock.install({ time: BASE });
        const view = await made.open(open);
        if (id) {
          await pw(view.locator("#title")).toHaveText("Fix the parser", { timeout: 15_000 });
          await pw(view.locator("#log .row").first()).toBeVisible({ timeout: 15_000 });
        } else {
          await pw(view.locator(".session").first()).toBeVisible({ timeout: 15_000 });
        }
        await made.settled();
        await made.page.waitForTimeout(800);
        await made.page.locator("iframe[data-card-frame]").screenshot({ path: join(folder, file) });
      } finally {
        await made.context.close();
      }
    }

    for (const theme of ["light", "dark"] as const) {
      it(`takes the side pane and the full screen in ${theme}`, async () => {
        const dark = theme === "dark";
        session("shot", false, 30);
        server.world.listing.length = 0;
        for (let i = 0; i < 12; i++) {
          server.world.listAdd(`shot-list-${i}`, i * 7 + 1, {
            title: i === 0 ? "Fix the parser" : `Session ${i}: update the docs`,
            status: i === 1 ? "awaiting_permission" : i === 2 ? "running" : "idle",
            repos: ["me/tool"],
          });
        }
        await shoot(
          { ...SIDE_PANE, dark },
          { sessionId: "shot" },
          `sidepane-session-${theme}-460x800.png`,
          "shot",
        );
        await shoot({ ...SIDE_PANE, dark }, {}, `sidepane-list-${theme}-460x800.png`);
        await shoot(
          { ...FULLSCREEN, dark },
          { sessionId: "shot" },
          `fullscreen-session-${theme}-1024x768.png`,
          "shot",
        );
        await shoot({ ...FULLSCREEN, dark }, {}, `fullscreen-list-${theme}-1024x768.png`);
        await shoot(
          { ...CAN_EXPAND, dark, width: 390, height: 900 },
          { sessionId: "shot" },
          `inline-toggle-${theme}-390.png`,
          "shot",
        );
        await shoot(
          { ...CAN_EXPAND, dark, width: 680, height: 900 },
          { sessionId: "shot" },
          `inline-toggle-${theme}-680.png`,
          "shot",
        );
      }, 240_000);
    }
  });
});
