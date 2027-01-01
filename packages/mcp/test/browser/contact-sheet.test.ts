/**
 * The contact sheet of the session card (docs/design/session-view-design-spec.md section 9):
 * seven named states (the list, a running session, an ended turn, a failed session, the empty
 * list, and the pull request and delete disclosures open), each in Light and Dark at 390 and 680 pixels, twenty-eight screenshots of the card's own body, and one
 * `index.html` and `contact-sheet.png` that lay them out with a label under each.
 *
 * It runs only with KIRO_REMOTE_SCREENSHOTS=<folder> and is skipped in every CI job. It is
 * deterministic: the page's clock starts at one fixed time, the fixture server's list is dated
 * from it, and the card is shown with `prefers-reduced-motion: reduce`, so the live pulse does
 * not move between runs. Two runs write the same bytes.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect as pw } from "@playwright/test";
import type { BrowserContext, FrameLocator } from "playwright";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, it } from "vitest";
import { type CardHost, startCardHost, whyNotHere } from "./card-host.ts";
import { type FixtureServer, startFixtureServer } from "./fixture-server.ts";
import type { World } from "./fixture-world.ts";

const reason = whyNotHere();
const SHOTS = process.env.KIRO_REMOTE_SCREENSHOTS;

/** The time of every page of the sheet. */
const BASE = Date.parse("2026-01-15T10:00:00.000Z");
const WIDTHS = [390, 680] as const;
const THEMES = ["light", "dark"] as const;

/** A list row, dated from the sheet's fixed time. */
function listed(w: World, id: string, minutesAgo: number, over: Parameters<World["listAdd"]>[2]) {
  const row = w.listAdd(id, minutesAgo, over);
  row.updatedAt = new Date(BASE - minutesAgo * 60_000).toISOString();
}

/** Ids that look like the server's (ULIDs): Discuss in chat is offered only for those. */
const ENDED = "01MAPK8SH6V2AHZ7HHZQ9E0AZ1";
const TURN = "01MAPK8SH6V2AHZ7HHZQ9E0BZ2";

const STATES: Array<{
  name: string;
  /** What the sheet says it is. */
  label: string;
  /** The card's opening arguments. */
  args: Record<string, unknown>;
  fill: (w: World) => void;
  /** The rows of the list that the page shows when it is ready. */
  rows?: number;
  /** What the page shows once it is ready, checked before the shot is taken. */
  expect?: (view: FrameLocator) => Promise<void>;
  /** What a person does before the shot: open a disclosure. */
  act?: (view: FrameLocator) => Promise<void>;
}> = [
  {
    name: "list",
    label: "List of sessions",
    args: {},
    fill: (w: World) => {
      w.listing.length = 0;
      listed(w, "s1", 1, { title: "Fix the parser", status: "running", repos: ["me/tool"] });
      listed(w, "s2", 4, {
        title: "Needs a decision on the schema",
        status: "awaiting_permission",
        repos: ["me/tool", "me/docs"],
      });
      listed(w, "s3", 35, {
        title: "Update the changelog for 2.1",
        status: "idle",
        repos: ["me/tool"],
      });
      listed(w, "s4", 180, { title: "Review of me/tool#7", status: "failed", repos: ["me/tool"] });
      listed(w, "s5", 300, { title: null, status: "provisioning", repos: [] });
      listed(w, "s6", 60 * 26, {
        title:
          "Migrate the build to the new runner and then remove every script that the old runner needed",
        status: "idle",
        repos: ["me/tool", "me/infrastructure-with-a-long-name"],
      });
      listed(w, "s7", 60 * 24 * 4, {
        title: "Bump dependencies",
        status: "idle",
        repos: ["me/web"],
      });
    },
    rows: 7,
  },
  {
    name: "running",
    label: "Running session",
    args: { sessionId: "running" },
    fill: (w: World) => {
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
    },
  },
  {
    name: "ended",
    label: "Ended turn",
    args: { sessionId: ENDED },
    fill: (w: World) => {
      w.add(ENDED, { title: "Update the changelog for 2.1" });
      w.startTurn(ENDED, TURN, "Update the changelog for 2.1");
      w.step(ENDED, TURN, "a", { title: "Read CHANGELOG.md", command: "cat CHANGELOG.md" });
      w.say(ENDED, TURN, "I added the 2.1 entry and ran the checks. They pass.");
      w.endTurn(ENDED, TURN);
    },
    expect: async (view) => {
      await pw(view.locator("#status")).toHaveText("Idle", { timeout: 15_000 });
      await pw(view.locator(".discuss .btn")).toBeVisible({ timeout: 15_000 });
    },
  },
  {
    name: "failed",
    label: "Failed session",
    args: { sessionId: "failed" },
    fill: (w: World) => {
      w.add("failed", { title: "Review of me/tool#7" });
      w.startTurn("failed", "T1", "Review of me/tool#7", "github");
      w.step("failed", "T1", "a", {
        title: "Read review",
        command: "gh api repos/me/tool/pulls/7",
      });
      w.endTurn("failed", "T1", "failed", "No Kiro key can be read for this login");
      // endTurn leaves the session idle, as a turn that ends does; a failed session says so itself.
      w.get("failed").status = "failed";
    },
    expect: async (view) => {
      await pw(view.locator("#status")).toHaveText("Failed", { timeout: 15_000 });
      // A failed session takes no follow-up (session-views.md SV-51) and offers no pull request.
      await pw(view.locator("#compose")).toBeHidden();
      await pw(view.locator("#pr-panel")).toBeHidden();
    },
  },
  {
    name: "pulls",
    label: "Pull requests, link panel open",
    args: { sessionId: "pulls" },
    fill: (w: World) => {
      w.add("pulls", {
        title: "Fix the parser",
        links: [
          { repo: "me/tool", number: 1, prState: "open" },
          { repo: "me/tool", number: 2, prState: "merged" },
          { repo: "me/tool", number: 3, prState: "closed" },
          { repo: "me/tool", number: 4, prState: "unknown" },
          { repo: "me/infrastructure-with-a-long-name", number: 1234, prState: "open" },
        ],
        waits: [{ repo: "me/docs", number: 8 }],
      });
      w.startTurn("pulls", "T1", "Fix the parser so that it accepts trailing commas");
      w.say("pulls", "T1", "I opened the pull requests and will wait for the docs one.");
      w.endTurn("pulls", "T1");
    },
    expect: async (view) => {
      await pw(view.locator(".pull")).toHaveCount(6, { timeout: 15_000 });
    },
    act: async (view) => {
      await view.locator("#pr-summary").click();
      await pw(view.locator("#pr-field")).toBeVisible();
    },
  },
  {
    name: "delete",
    label: "Delete, confirm open",
    args: { sessionId: "delete" },
    fill: (w: World) => {
      w.add("delete", {
        title: "Fix the parser",
        links: [{ repo: "me/tool", number: 7, prState: "open" }],
      });
      w.startTurn("delete", "T1", "Fix the parser so that it accepts trailing commas");
      w.say("delete", "T1", "Done.");
      w.endTurn("delete", "T1");
    },
    expect: async (view) => {
      await pw(view.locator("#del-summary")).toBeVisible({ timeout: 15_000 });
    },
    act: async (view) => {
      await view.locator("#del-summary").click();
      await pw(view.locator("#del-now")).toBeVisible({ timeout: 15_000 });
    },
  },
  {
    name: "empty",
    label: "Empty list",
    args: {},
    fill: (w: World) => {
      w.listing.length = 0;
    },
    rows: 0,
  },
];

describe.skipIf(reason !== undefined || SHOTS === undefined)("the contact sheet", () => {
  let server: FixtureServer;
  let host: CardHost;
  const taken: Array<{ file: string; label: string }> = [];

  beforeAll(async () => {
    server = await startFixtureServer();
    host = await startCardHost(server.url, "modern");
  }, 60_000);

  afterAll(async () => {
    await host?.stop();
    await server?.close();
  });

  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      it(`takes the states in ${theme} at ${width} pixels`, async () => {
        const folder = join(SHOTS as string, "contact-sheet");
        mkdirSync(folder, { recursive: true });
        for (const state of STATES) {
          // The server's world is the state's alone.
          server.world.sessions.clear();
          state.fill(server.world);
          const made = await host.newCard({
            width,
            height: 1300,
            dark: theme === "dark",
            reduced: true,
          });
          const context: BrowserContext = made.context;
          try {
            await made.page.clock.install({ time: BASE });
            const view = await made.open(state.args);
            if ("sessionId" in state.args) {
              await view.locator("#fresh").filter({ hasText: "Read" }).waitFor({ timeout: 15_000 });
              await view.locator("#title").waitFor();
            } else {
              await view.locator("#fresh").filter({ hasText: "Read" }).waitFor({ timeout: 15_000 });
              await pw(view.locator(".session")).toHaveCount(state.rows ?? 0, { timeout: 15_000 });
            }
            await state.expect?.(view);
            await state.act?.(view);
            // The host animates the height of the card's frame.
            await made.page.waitForTimeout(800);
            const file = `${state.name}-${theme}-${width}.png`;
            await view.locator("body").screenshot({ path: join(folder, file) });
            taken.push({ file, label: `${state.label}, ${theme}, ${width}px` });
          } finally {
            await context.close();
          }
        }
      }, 180_000);
    }
  }

  it("lays the shots out in an index and one picture", async () => {
    const folder = join(SHOTS as string, "contact-sheet");
    taken.sort((a, b) => a.file.localeCompare(b.file));
    const figures = taken
      .map(
        (t) => `<figure><img src="${t.file}" alt=""><figcaption>${t.label}</figcaption></figure>`,
      )
      .join("\n");
    const html = `<!doctype html><meta charset="utf-8"><title>Session card contact sheet</title>
<style>body{margin:16px;font:14px system-ui,sans-serif;background:#888;color:#000}
main{display:flex;flex-wrap:wrap;gap:16px;align-items:flex-start}
figure{margin:0}figcaption{padding:4px 0;font-weight:600}img{display:block}</style>
<main>${figures}</main>`;
    writeFileSync(join(folder, "index.html"), html);
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1500, height: 900 } });
      await page.goto(`file://${join(folder, "index.html")}`);
      await page.screenshot({ path: join(folder, "contact-sheet.png"), fullPage: true });
    } finally {
      await browser.close();
    }
  }, 60_000);
});
