/**
 * Cumulative layout shift of the card during live polling (docs/design/session-view-design-spec.md
 * section 9): a running session is opened, the fixture server delivers a step or a line of text
 * every 3 seconds of the page's fake clock for 30 seconds, and the `layout-shift` entries that
 * the card's own frame reports (those without recent input) add up to less than 0.05. The boxed
 * layout is what makes it hold; a change of the card that lets something above the footer move
 * fails here.
 *
 * Each combination (390 and 680 pixels, Light and Dark) prints its value, so that a pull request
 * can quote it.
 */

import { expect as pw } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type CardHost, startCardHost, whyNotHere } from "./card-host.ts";
import { type FixtureServer, startFixtureServer } from "./fixture-server.ts";

const reason = whyNotHere();
if (reason) {
  console.warn(`The layout shift test is skipped: ${reason}`);
}

/** The most that the spec allows. */
const BUDGET = 0.05;
const POLL_MS = 3_000;
const STEPS = 10;

declare global {
  interface Window {
    __cls?: { value: number; entries: number };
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

describe.skipIf(reason !== undefined)(
  "layout shift while the card follows a running session",
  () => {
    let server: FixtureServer;
    let host: CardHost;
    const measured: Array<{ combo: string; cls: number; entries: number }> = [];

    beforeAll(async () => {
      server = await startFixtureServer();
      host = await startCardHost(server.url, "modern");
    }, 60_000);

    afterAll(async () => {
      await host?.stop();
      await server?.close();
      console.info(
        `Cumulative layout shift, 30 seconds of polling:\n${measured.map((m) => `  ${m.combo}: ${m.cls.toFixed(4)} (${m.entries} entries)`).join("\n")}`,
      );
    });

    it("sees a shift when the card moves its own content (the guard can fail)", async () => {
      server.world.add("cls-self", { title: "Fix the parser" });
      server.world.startTurn("cls-self", "T1", "Fix the parser");
      server.world.step("cls-self", "T1", "a", { title: "Fetch notes" });
      const made = await host.newCard({ width: 390, height: 1300 });
      try {
        await made.context.addInitScript(countShifts);
        const view = await made.open({ sessionId: "cls-self" });
        await pw(view.locator("#log .row")).toHaveCount(1, { timeout: 15_000 });
        await made.page.waitForTimeout(500);
        const before = (await view.locator("body").evaluate(() => window.__cls?.value)) as number;
        // A block that arrives above the title pushes the whole card down: what the boxed layout forbids.
        await view.locator("body").evaluate((body) => {
          const block = document.createElement("div");
          block.style.height = "120px";
          body.prepend(block);
        });
        await made.page.waitForTimeout(500);
        const after = (await view.locator("body").evaluate(() => window.__cls?.value)) as number;
        expect(after - before).toBeGreaterThan(BUDGET);
      } finally {
        await made.context.close();
      }
    }, 60_000);

    for (const dark of [false, true]) {
      for (const width of [390, 680]) {
        const combo = `${dark ? "dark" : "light"} ${width}px`;
        it(`stays under ${BUDGET} in ${combo}`, async () => {
          const id = `cls-${dark ? "d" : "l"}${width}`;
          const w = server.world;
          w.add(id, { title: "Fix the parser" });
          w.startTurn(id, "T1", "Fix the parser so that it accepts trailing commas");
          w.step(id, "T1", "s0", { title: "Fetch notes" });
          const made = await host.newCard({ width, height: 1300, dark });
          try {
            // Every frame counts its own shifts that no input caused; the card's frame is read below.
            await made.context.addInitScript(countShifts);
            await made.page.clock.install({ time: Date.parse("2026-01-15T10:00:00.000Z") });
            const view = await made.open({ sessionId: id });
            await pw(view.locator(".live")).toHaveText("Kiro is working", { timeout: 15_000 });
            await pw(view.locator(".row")).toHaveCount(1, { timeout: 15_000 });
            expect(await view.locator("body").evaluate(() => window.__cls?.value)).not.toBeNaN();

            // 30 seconds of the page's clock: every 3 seconds a step arrives, and every third one a line of text.
            let rows = 1;
            for (let i = 1; i <= STEPS; i++) {
              if (i % 3 === 0) {
                w.say(
                  id,
                  "T1",
                  `Step ${i}: the parser reads the trailing comma and goes on to the next key.`,
                );
              } else {
                w.step(id, "T1", `s${i}`, {
                  title: `Run step ${i}`,
                  command: i % 2 === 0 ? `npm test -- --run parser-${i}` : undefined,
                  status: i === STEPS ? "in_progress" : "completed",
                });
              }
              rows++;
              await made.page.clock.runFor(POLL_MS);
              await pw(view.locator("#log .row")).toHaveCount(rows, { timeout: 15_000 });
            }
            // Layout shifts are reported a frame after they happen.
            await made.page.waitForTimeout(500);
            const { value, entries } = (await view
              .locator("body")
              .evaluate(() => window.__cls)) as { value: number; entries: number };
            measured.push({ combo: `running session, ${combo}`, cls: value, entries });
            expect(value, `layout shift in ${combo}`).toBeLessThan(BUDGET);
          } finally {
            await made.context.close();
          }
        }, 120_000);
      }
    }
  },
);
