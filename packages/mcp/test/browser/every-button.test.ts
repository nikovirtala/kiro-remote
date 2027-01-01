/**
 * Every button of the card, pressed the way people press: one press is one call, whatever the timing.
 *
 * The card is opened in the MCP Inspector (card-host.ts, with the script that makes it a host that
 * takes messages and a frame of a given width) against the fixture server in each state that has
 * buttons. A
 * state is a fixture and a few steps a person takes (type, open a panel, press something that is
 * refused). The buttons of a state are found by looking at the page: every `button` and `summary`
 * that is shown. Each of them is then pressed with a double click, a double tap, Enter and Space held
 * down, and two presses 180 ms apart while the first call's answer has come and the next read has
 * not, at 900 pixels with a mouse and at 390 with a finger. The buttons that what a read brings can
 * move in the card (those in the log, and those at the end of the pull requests and of the delete:
 * see `moverOf`) are also pressed while it arrives above them, and must have moved; those in the
 * log at 900 pixels only, since at 390 the log is full and holds what is in view still. After each
 * press the test counts what was written: a write tool called at most once for the one press that
 * was meant, and no other write made (a call of another tool, a message to the host). A page that
 * moves must not make a press land on another button that writes.
 *
 * Nothing here lists the buttons of the card. A button that is shown in a state and is not in
 * {@link TABLE} fails the test. So does a row of the table, a button of the template or an offer
 * that the words of a click can make ({@link offersOfTheCode}) that no state shows, and a place in
 * the sources that makes a button where no state made one. What it cannot see: a button that a
 * place which already makes buttons draws in a new case, other than an offer. Such a button needs a
 * state of its own here.
 *
 * Delete now has a guard of its own against a press that the page moves under (main.ts) and tests
 * of its own (delete.test.ts); they are not repeated here, and this test shows that the rule holds
 * for the others.
 *
 * Whether a button is off is read in the card at the press, not before it: a page script of the
 * test notes `aria-disabled` of the button when each click reaches it, which button it is, and the
 * pull request it names. A write is wrong when no press found the button on, when a press found it
 * on where a hold was still due, or when it is for another pull request than the first press
 * named: that is a press that landed on another row, which moved under a pointer or a finger that
 * stood still (the card scrolled the page after a press until PR #110). A press that lands on
 * another button that writes is wrong too. A state with a list longer than the screen presses each
 * button that writes twice on one spot, 600 ms and 2 seconds apart, with the answers 300 ms late.
 * So do the states of 2 and of 4 links whose rows end at the bottom of the frame, at 900 pixels with
 * a mouse and at 390 with a finger, with the reads 300 ms late too: with follow-place.ts of #110
 * put back, each of them unlinks the next pull request.
 * A failure carries the time of each step, press and call.
 *
 * It runs when the Inspector is installed and Playwright has a Chromium, and is skipped, with the
 * reason, when not (docs/testing.md). Real time: a card reads every 3 seconds while a call is out.
 */

import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect as pw } from "@playwright/test";
import type { FrameLocator, Locator, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type Click,
  DOUBT_MS,
  deleteClickWords,
  followUpWords,
  type Offer,
  prClickWords,
} from "../../src/view/actions/index.ts";
import { HOLD_MS } from "../../src/view/discuss.ts";
import { type Card, type CardHost, startCardHost, whyNotHere } from "./card-host.ts";
import { type FixtureServer, startFixtureServer } from "./fixture-server.ts";
import type { World } from "./fixture-world.ts";

const reason = whyNotHere();
if (reason) {
  console.warn(`The browser test of every button is skipped: ${reason}`);
}

let server: FixtureServer;
let host: CardHost;
/** The card that a page belongs to: the host records what the card sent it. */
const cards = new WeakMap<Page, Card>();
const cardOf = (page: Page): Card => cards.get(page) as Card;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* -------------------------------------------------------------------------- */
/* What a button writes, and what a second press may do                        */
/* -------------------------------------------------------------------------- */

const WRITES = [
  "kiro_send_prompt",
  "kiro_delete_session",
  "kiro_link_pull_request",
  "kiro_unlink_pull_request",
  "kiro_wait_for_pull_request",
  "kiro_stop_waiting_for_pull_request",
] as const;
type Write = (typeof WRITES)[number];

/** A message to the host: Discuss in chat writes this, through the host and not through a tool. */
const MESSAGE = "message";

interface Rule {
  /**
   * What one press of the button writes: a tool, a message to the host, `retry` for the tool of the
   * click that Try again repeats (the state says which), or nothing.
   */
  writes: Write | typeof MESSAGE | "retry" | null;
  /**
   * What a second press may do, and why, where it is not "nothing". Every button that is not named
   * with a reason here does nothing for a second press: no second call, no other write.
   */
  second?: string;
}

/**
 * The table of what a second press may do. The keys are the names this test gives a button from the
 * page: its id, or the id of the part it is in and what it has to say for itself (`data-act`,
 * `data-discuss` or its class). A button of the card that is not here fails the test.
 */
const TABLE: Record<string, Rule> = {
  "#refresh": {
    writes: null,
    second:
      "Reads again and forgets the rows that left the record again. Reads are not writes: only writes are counted.",
  },
  "#more": {
    writes: null,
    second:
      "A second press, once the page has come, loads the next page. Reads are not writes: only writes are counted.",
  },
  "#pr-place-buttons [data-act=retry]": {
    writes: "retry",
    second:
      "Sends the same call with the same key, once for each press, and only while the click is not confirmed. While the retry is out it does nothing; if its answer is lost too, a press sends it again with the same key, and the server does it once.",
  },
  "#del-place-buttons [data-act=retry]": {
    writes: "retry",
    second:
      "As Try again on pull requests: the same call with the same key, and the server does it once.",
  },
  "#log [data-act=retry]": {
    writes: "retry",
    second:
      "As Try again on pull requests: the same call with the same key, and the server does it once.",
  },
  "#log [data-act=send-again]": {
    writes: "kiro_send_prompt",
    second:
      "A new click with a new key, and its text goes out once: the entry it was made from is dismissed with it, so a second press finds nothing.",
  },
  "#compose-send": { writes: "kiro_send_prompt" },
  "#pr-link": { writes: "kiro_link_pull_request" },
  "#pr-wait": { writes: "kiro_wait_for_pull_request" },
  "#pulls [data-act=unlink]": { writes: "kiro_unlink_pull_request" },
  "#pulls [data-act=stop]": { writes: "kiro_stop_waiting_for_pull_request" },
  "#del-now": { writes: "kiro_delete_session" },
  "#log [data-discuss]": {
    writes: MESSAGE,
    second:
      "Nothing for about 3 seconds after a press (SV-59); after that the button says Ask again, and a press sends one more message, as it says.",
  },
  "#back": { writes: null },
  "#fullscreen": {
    writes: null,
    second:
      "Asks the host for the other mode: the first press asks for full screen and the second, once the host has answered, asks to leave it, so two presses end where they began. While a request is out a press is ignored, so a double click, a double tap and a key held down send one request.",
  },
  "#jump": { writes: null },
  "#compose-copy": { writes: null },
  "#pr-summary": {
    writes: null,
    second: "Closes the panel that the first press opened: two presses end where they began.",
  },
  "#title-more-summary": {
    writes: null,
    second: "Closes the whole title that the first press opened: two presses end where they began.",
  },
  "#del-summary": {
    writes: null,
    second: "Closes the delete that the first press opened: two presses end where they began.",
  },
  "#del-keep": { writes: null },
  "#list .srow": { writes: null },
  "#pr-place-buttons [data-act=discard]": { writes: null },
  "#pr-place-buttons [data-act=dismiss]": { writes: null },
  "#del-place-buttons [data-act=discard]": { writes: null },
  "#del-place-buttons [data-act=dismiss]": { writes: null },
  "#log [data-act=discard]": { writes: null },
  "#log [data-act=dismiss]": { writes: null },
  "#log [data-act=copy]": { writes: null },
};

/* -------------------------------------------------------------------------- */
/* States                                                                      */
/* -------------------------------------------------------------------------- */

/** What a run of a state has to itself: its session, and pull requests that no other run uses. */
interface Ctx {
  id: string;
  /** `owner/repo#n`, with an `n` of this run's own: a pull request is linked to one session at a time. */
  pr(k: number): string;
  num(k: number): number;
  /** The tool that Try again repeats in this state. */
  retries: Write | null;
}

interface State {
  name: string;
  /** The card opens on the list of sessions, and not on a session. The list is the world's one, so these states take turns. */
  list?: boolean;
  /** The fixture that every run of the state shares, made once: the list of sessions is the world's one. */
  shared?(w: World): void;
  /** The fixture of one run, which has a session of its own. */
  setup?(w: World, c: Ctx): void;
  /** Every kind of press is made on every button of the state, and not only on the buttons that no other state has. */
  thorough?: boolean;
  /** What a person does after the card has opened, before pressing. */
  prepare?(page: Page, view: FrameLocator, c: Ctx): Promise<void>;
  /** Delete now takes a press only when the card has held still for 700 ms. */
  still?: boolean;
  /** The tool that Try again repeats. */
  retries?: Write;
  /** The buttons of the state must be off: the state is the gap in which a button waits for the record. */
  inert?: boolean;
  /**
   * Buttons that are also pressed twice on one spot, 600 ms and 2 seconds apart, with a mouse and
   * a finger, with the answers of writes 300 ms late: every button that writes, or these.
   */
  long?: true | string[];
  /** How late the reads after the first press answer, in milliseconds (default 700). */
  readsLate?: number;
  /** The host lists these display modes (`hostContext.availableDisplayModes`), so that the header offers full screen. */
  modes?: Array<"inline" | "fullscreen" | "pip">;
}

/** The host of a state: a frame of 900 pixels with a mouse, of 390 with a finger, and the modes the state lists. */
const hostFor = (state: State, device: "mouse" | "touch") => ({
  ...(device === "mouse" ? { width: 900, height: 900 } : { width: 390, height: 844, touch: true }),
  ...(state.modes ? { displayMode: "inline" as const, availableDisplayModes: state.modes } : {}),
});

const w = () => server.world;

/** The turn of every session here: an id like the server's, since Discuss in chat takes no other. */
const T1 = "01MAPK8SH6V2AHZ7HHZQ9EAAAA";
const BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A session id like the server's, one for each run. */
const sessionId = (n: number) =>
  `01MAPK8SH6V2AHZ7HHZQ${[25, 20, 15, 10, 5, 0].map((shift) => BASE32[(n >> shift) & 31]).join("")}`;

let runs = 0;
const startRun = () => {
  runs += 1;
  return runs;
};

/** A session of me/tool with an ended turn that said something, or one that runs. */
function base(
  world: World,
  c: Ctx,
  over: { running?: boolean; failed?: boolean; links?: number[]; waits?: number[] } = {},
) {
  world.add(c.id, {
    title: "Fix the parser",
    repos: ["me/tool"],
    links: (over.links ?? []).map((k) => ({ repo: "me/tool", number: c.num(k), prState: "open" })),
    waits: (over.waits ?? []).map((k) => ({ repo: "me/tool", number: c.num(k) })),
  });
  world.startTurn(c.id, T1, "Fix the parser so that it accepts trailing commas");
  world.step(c.id, T1, "a", { title: "Fetch notes" });
  if (!over.running) {
    world.say(c.id, T1, "Done. The parser now takes trailing commas.");
    world.endTurn(c.id, T1);
  }
  if (over.failed) {
    world.get(c.id).status = "failed";
  }
}

const typeText = async (view: FrameLocator, text: string) => {
  await view.locator("#compose-text").fill(text);
};
const openPanel = async (view: FrameLocator) => {
  await view.locator("#pr-summary").click();
  await pw(view.locator("#pr-field")).toBeVisible();
};
const putPr = async (view: FrameLocator, pr: string) => {
  await openPanel(view);
  await view.locator("#pr-field").fill(pr);
};
const place = (view: FrameLocator) => view.locator("#pr-place-buttons button");

/** A call that is cut before the server carries it out, until `stopDropping`. */
const dropAll = (tool: Write, c: Ctx) => server.dropNext(tool, false, 100, c.id);

const STATES: State[] = [
  {
    name: "a session whose title is longer than two lines",
    setup(world, c) {
      base(world, c);
      world.get(c.id).title =
        "Make the parser accept trailing commas in arrays and in objects, report the line of a bad token in its message, and keep the old error codes for the callers that match on them. Then check the other parsers in the monorepo for the same fault, and write down what was found in the notes of the release.";
    },
  },
  {
    name: "a session that runs, with a follow-up typed",
    setup: (world, c) => base(world, c, { running: true }),
    prepare: (_p, view) => typeText(view, "also update the changelog"),
  },
  {
    name: "a session that is idle, with a turn that said something",
    setup: (world, c) => base(world, c),
  },
  {
    // The header offers full screen where the host lists it, and nowhere else (spec section 7.3).
    name: "a session in a host that lists full screen",
    modes: ["inline", "fullscreen"],
    setup: (world, c) => base(world, c),
  },
  {
    name: "a log that was scrolled up while a step arrived",
    setup(world, c) {
      world.add(c.id, { title: "Long" });
      world.startTurn(c.id, T1, "Many steps");
      for (let i = 0; i < 80; i++) {
        world.step(c.id, T1, `s${i}`, { title: `Step number ${i}` });
      }
    },
    async prepare(_p, view, c) {
      await pw(view.locator(".row.step")).toHaveCount(80, { timeout: 15_000 });
      await sleep(300);
      await view.locator("#log").evaluate((el) => el.scrollTo(0, 100));
      await sleep(300);
      w().step(c.id, T1, "x1", { title: "Another step" });
      await pw(view.locator("#jump")).toBeVisible({ timeout: 8_000 });
    },
  },
  {
    name: "a session that failed, with a follow-up kept to copy and a link and a wait to remove",
    setup: (world, c) => base(world, c, { running: true, links: [1], waits: [2] }),
    async prepare(_p, view, c) {
      await typeText(view, "also update the changelog");
      w().endTurn(c.id, T1, "failed", "boom");
      w().get(c.id).status = "failed";
      await pw(view.locator("#compose-copy")).toBeVisible({ timeout: 10_000 });
      await pw(view.locator("#pulls button")).toHaveCount(2);
    },
  },
  {
    name: "a session that was deleted",
    setup: (world, c) => {
      base(world, c);
      world.remove(c.id);
    },
  },
  {
    name: "the pull request part open, with a pull request typed",
    setup: (world, c) => base(world, c),
    prepare: (_p, view, c) => putPr(view, c.pr(7)),
  },
  {
    name: "a link and a wait listed",
    setup: (world, c) => base(world, c, { links: [1, 2], waits: [3] }),
    prepare: async (_p, view) => {
      await pw(view.locator("#pulls button")).toHaveCount(3, { timeout: 10_000 });
    },
  },
  {
    name: "an Unlink that was accepted while the record still lists the pull request",
    thorough: true,
    inert: true,
    setup: (world, c) => base(world, c, { links: [1, 2] }),
    async prepare(_p, view, c) {
      await pw(view.locator("#pulls button")).toHaveCount(2, { timeout: 10_000 });
      // The record is behind for a moment: it lists the link for the next two reads.
      w().lagNext(c.id, 2);
      await view.locator(`#pulls button[data-pr="${c.pr(1).toLowerCase()}"]`).click();
      await pw(view.locator("#pr-place-words")).toContainText("Unlinked", { timeout: 8_000 });
    },
  },
  {
    name: "a list of pull requests longer than the screen",
    long: true,
    setup: (world, c) =>
      base(world, c, {
        links: Array.from({ length: 22 }, (_, i) => i + 1),
        waits: [40, 41],
      }),
    prepare: async (_page, view) => {
      await pw(view.locator("#pulls button")).toHaveCount(24, { timeout: 10_000 });
      const card = await view.locator("body").evaluate(() => document.documentElement.scrollHeight);
      const screen = await view.locator("body").evaluate(() => innerHeight);
      if (card <= screen) {
        throw new Error(`the card is ${card} pixels high and the screen ${screen}: not longer`);
      }
    },
  },
  {
    name: "a link that the server refused",
    setup: (world, c) => base(world, c),
    async prepare(_p, view, c) {
      server.refuseNext("kiro_link_pull_request", "forbidden", c.id);
      await putPr(view, c.pr(7));
      await view.locator("#pr-link").click();
      await pw(place(view).filter({ hasText: "Dismiss" })).toBeVisible({ timeout: 10_000 });
    },
  },
  {
    name: "a link that is not confirmed",
    retries: "kiro_link_pull_request",
    setup: (world, c) => base(world, c),
    async prepare(_p, view, c) {
      dropAll("kiro_link_pull_request", c);
      await putPr(view, c.pr(7));
      await view.locator("#pr-link").click();
      await pw(place(view).filter({ hasText: "Try again" })).toBeVisible({ timeout: 25_000 });
      server.stopDropping("kiro_link_pull_request", c.id);
    },
  },
  {
    name: "an Unlink that is not confirmed",
    retries: "kiro_unlink_pull_request",
    setup: (world, c) => base(world, c, { links: [1] }),
    async prepare(_p, view, c) {
      dropAll("kiro_unlink_pull_request", c);
      await view.locator("#pulls button").click();
      await pw(place(view).filter({ hasText: "Try again" })).toBeVisible({ timeout: 25_000 });
      server.stopDropping("kiro_unlink_pull_request", c.id);
    },
  },
  {
    name: "a wait that is not confirmed",
    retries: "kiro_wait_for_pull_request",
    setup: (world, c) => base(world, c),
    async prepare(_p, view, c) {
      dropAll("kiro_wait_for_pull_request", c);
      await putPr(view, c.pr(7));
      await view.locator("#pr-wait").click();
      await pw(place(view).filter({ hasText: "Try again" })).toBeVisible({ timeout: 25_000 });
      server.stopDropping("kiro_wait_for_pull_request", c.id);
    },
  },
  {
    name: "a Stop waiting that is not confirmed",
    retries: "kiro_stop_waiting_for_pull_request",
    setup: (world, c) => base(world, c, { waits: [1] }),
    async prepare(_p, view, c) {
      dropAll("kiro_stop_waiting_for_pull_request", c);
      await view.locator("#pulls button").click();
      await pw(place(view).filter({ hasText: "Try again" })).toBeVisible({ timeout: 25_000 });
      server.stopDropping("kiro_stop_waiting_for_pull_request", c.id);
    },
  },
  {
    name: "a wait that the record does not list",
    setup(world, c) {
      base(world, c);
      world.finished.add(`me/tool#${c.num(9)}`);
    },
    async prepare(_p, view, c) {
      await putPr(view, c.pr(9));
      await view.locator("#pr-wait").click();
      await pw(place(view).filter({ hasText: "Dismiss" })).toBeVisible({ timeout: 20_000 });
    },
  },
  {
    name: "a follow-up that is not confirmed",
    retries: "kiro_send_prompt",
    setup: (world, c) => base(world, c, { running: true }),
    async prepare(_p, view, c) {
      dropAll("kiro_send_prompt", c);
      await typeText(view, "also update the changelog");
      await view.locator("#compose-send").click();
      await pw(view.locator(".follow button").filter({ hasText: "Try again" })).toBeVisible({
        timeout: 25_000,
      });
      server.stopDropping("kiro_send_prompt", c.id);
    },
  },
  {
    name: "a follow-up that failed in the queue",
    setup: (world, c) => base(world, c, { running: true }),
    async prepare(_p, view, c) {
      await typeText(view, "also update the changelog");
      await view.locator("#compose-send").click();
      await pw(view.locator(".follow .fu-words")).toContainText("Sent.", { timeout: 10_000 });
      const queued = w().prompts.find((p) => p.sessionId === c.id);
      w().failPrompt(c.id, queued?.turnId as string, "session_failed");
      await pw(view.locator(".follow button").filter({ hasText: "Send again" })).toBeVisible({
        timeout: 10_000,
      });
    },
  },
  {
    name: "a follow-up that the server refused, with a new text typed",
    setup: (world, c) => base(world, c),
    async prepare(_p, view, c) {
      server.refuseNext("kiro_send_prompt", "forbidden", c.id);
      await typeText(view, "first text");
      await view.locator("#compose-send").click();
      await pw(view.locator(".follow button").filter({ hasText: "Send again" })).toBeVisible({
        timeout: 10_000,
      });
      await typeText(view, "second text");
    },
  },
  {
    name: "the delete, closed",
    setup: (world, c) => base(world, c),
  },
  {
    name: "the delete, open",
    still: true,
    setup: (world, c) => base(world, c, { running: true, waits: [1] }),
    async prepare(_p, view) {
      await view.locator("#del-summary").click();
      await pw(view.locator("#del-now")).toBeVisible({ timeout: 10_000 });
    },
  },
  {
    name: "a delete that is not confirmed",
    retries: "kiro_delete_session",
    still: true,
    setup: (world, c) => base(world, c),
    async prepare(_p, view, c) {
      dropAll("kiro_delete_session", c);
      await view.locator("#del-summary").click();
      await pw(view.locator("#del-now")).toBeVisible({ timeout: 10_000 });
      await sleep(800);
      await view.locator("#del-now").click();
      await pw(
        view.locator("#del-place-buttons button").filter({ hasText: "Try again" }),
      ).toBeVisible({ timeout: 30_000 });
      server.stopDropping("kiro_delete_session", c.id);
    },
  },
  {
    name: "a delete that the server refused",
    still: true,
    setup: (world, c) => base(world, c),
    async prepare(_p, view, c) {
      server.refuseNext("kiro_delete_session", "forbidden", c.id);
      await view.locator("#del-summary").click();
      await pw(view.locator("#del-now")).toBeVisible({ timeout: 10_000 });
      await sleep(800);
      await view.locator("#del-now").click();
      await pw(
        view.locator("#del-place-buttons button").filter({ hasText: "Dismiss" }),
      ).toBeVisible({ timeout: 10_000 });
    },
  },
  // A short list, as a reviewer of #110 pressed it: the card that scrolled what came of an
  // accepted Unlink into view moved the next row's Unlink under a pointer that stood still, with
  // two links and with four, at 900 pixels with a mouse too. Answers and reads come 300 ms late.
  ...[2, 4].map(
    (n): State => ({
      name: `${n} links listed`,
      long: ["#pulls [data-act=unlink]"],
      readsLate: 300,
      setup: (world, c) => base(world, c, { links: Array.from({ length: n }, (_, i) => i + 1) }),
      async prepare(page, view) {
        await pw(view.locator("#pulls button")).toHaveCount(n, { timeout: 10_000 });
        // The rows end at the bottom of the screen: what came of a press is said below them, out
        // of view, and the card must not bring it in. Where the rows stand inside the frame from
        // the top, the host gives the frame the height that ends under them (a frame of a given
        // size); where they do not, the person scrolls the card until they end at its bottom.
        const { bottom, high } = await view.locator("#pulls").evaluate((l) => {
          scrollTo(0, 0);
          return { bottom: Math.ceil(l.getBoundingClientRect().bottom + 4), high: innerHeight };
        });
        if (bottom <= high) {
          await page.addStyleTag({
            content: `iframe[data-card-frame] { height: ${bottom}px !important; }`,
          });
          await expect
            .poll(() => view.locator("body").evaluate(() => innerHeight), { timeout: 5_000 })
            .toBe(bottom);
        } else {
          await view
            .locator("#pulls")
            .evaluate((l) => scrollBy(0, l.getBoundingClientRect().bottom - innerHeight + 4));
        }
        // What the person did is over before the press.
        await sleep(500);
      },
    }),
  ),
  {
    name: "a follow-up of five lines typed",
    // After Send the box is empty and one line high again: what is below it comes up.
    long: ["#compose-send"],
    setup: (world, c) => base(world, c, { running: true }),
    prepare: (_p, view) => typeText(view, "one\ntwo\nthree\nfour\nfive"),
  },
  {
    name: "two follow-ups that the server refused",
    // Dismiss of the first: the log keeps its height, so the turn above does not come down under
    // the finger (render.ts, keepLogHeight). Send again moves the entry below up: issue 1hxgmvc9.
    long: ["#log [data-act=dismiss]"],
    setup: (world, c) => base(world, c),
    async prepare(_p, view, c) {
      for (const text of ["first text", "second text"]) {
        server.refuseNext("kiro_send_prompt", "forbidden", c.id);
        await typeText(view, text);
        await view.locator("#compose-send").click();
        await pw(view.locator(".follow .fu-words").filter({ hasText: "Not sent" })).toHaveCount(
          text === "first text" ? 1 : 2,
          { timeout: 10_000 },
        );
      }
    },
  },
  {
    name: "a link that is not confirmed, on a list longer than the screen",
    long: true,
    retries: "kiro_link_pull_request",
    setup: (world, c) => base(world, c, { links: Array.from({ length: 22 }, (_, i) => i + 1) }),
    async prepare(_p, view, c) {
      await pw(view.locator("#pulls button")).toHaveCount(22, { timeout: 10_000 });
      dropAll("kiro_link_pull_request", c);
      await putPr(view, c.pr(70));
      await view.locator("#pr-link").click();
      await pw(place(view).filter({ hasText: "Try again" })).toBeVisible({ timeout: 25_000 });
      server.stopDropping("kiro_link_pull_request", c.id);
    },
  },
  {
    name: "the list of sessions",
    list: true,
    shared(world) {
      world.listing.length = 0;
      for (let i = 0; i < 3; i++) {
        const id = sessionId(900_000 + i);
        world.add(id, { title: `Session ${id}` });
        world.listAdd(id, i + 1, { title: `Session ${id}` });
      }
    },
  },
  {
    name: "the list with more to load",
    list: true,
    shared(world) {
      world.listing.length = 0;
      // A round of reads holds 100 rows, and "Load more" is offered when there are more.
      for (let i = 0; i < 101; i++) {
        world.listAdd(sessionId(800_000 + i), 10 + i);
      }
    },
  },
  {
    name: "a session opened from the list",
    list: true,
    shared(world) {
      world.listing.length = 0;
      const c: Ctx = { id: sessionId(700_000), pr: () => "", num: () => 0, retries: null };
      base(world, c);
      world.listAdd(c.id, 1, { title: "Fix the parser" });
    },
    async prepare(_page, view) {
      await view.locator("#list .srow").first().click();
      await pw(view.locator("#back")).toBeVisible({ timeout: 15_000 });
      await pw(view.locator("#compose")).toBeVisible({ timeout: 15_000 });
    },
  },
];

/* -------------------------------------------------------------------------- */
/* Finding the buttons, and pressing them                                      */
/* -------------------------------------------------------------------------- */

interface Found {
  /** Its place among every `button` and `summary` of the card, in document order. */
  index: number;
  /** The name this test gives it: see {@link TABLE}. */
  name: string;
  text: string;
  disabled: boolean;
}

/** Every button and summary that is shown, by looking at the page. */
const findButtons = (view: FrameLocator): Promise<Found[]> =>
  view.locator("body").evaluate(() => {
    const out: Array<{ index: number; name: string; text: string; disabled: boolean }> = [];
    const all = Array.from(document.querySelectorAll<HTMLElement>("button, summary"));
    all.forEach((b, index) => {
      const shown = b.getClientRects().length > 0 && getComputedStyle(b).visibility !== "hidden";
      // What a closed details holds is not shown, though it has boxes.
      const closed = b.tagName !== "SUMMARY" && b.closest("details:not([open])") !== null;
      if (!shown || closed || b.closest("[hidden]")) {
        return;
      }
      let name: string;
      if (b.id) {
        name = `#${b.id}`;
      } else {
        const part = b.parentElement?.closest("[id]")?.id ?? "";
        const own = b.dataset.act
          ? `[data-act=${b.dataset.act}]`
          : b.dataset.discuss !== undefined
            ? "[data-discuss]"
            : `.${b.classList[0]}`;
        name = `#${part} ${own}`;
      }
      out.push({
        index,
        name,
        // The words that are shown: the Discuss button holds all of its words and shows one.
        // biome-ignore lint/performance/useDomNodeTextContent: the shown text is what is wanted
        text: (b.innerText || "").trim().slice(0, 40),
        disabled: b.getAttribute("aria-disabled") === "true" || (b as HTMLButtonElement).disabled,
      });
    });
    return out;
  });

type Device = "mouse" | "touch";

/**
 * How many presses count, when a press is taken only if the one before it was `hold` ms ago: the
 * Discuss button is inert for HOLD_MS after a press, and a runner that stalls between two presses
 * for longer makes the second a press of its own.
 */
function onceEvery(times: number[], hold: number): number {
  let n = 0;
  let last = -Infinity;
  for (const t of times) {
    if (t - last >= hold) {
      n += 1;
      last = t;
    }
  }
  return n;
}

/**
 * What arrives above a button and moves it in the card, for the press made while it arrives. The
 * log scrolls inside itself and the card has one height while it offers the box, so only two kinds
 * of button can be moved by what a read brings: those in the log, by steps that arrive in the turn
 * above them, and those at the end of the pull requests and of the delete, by a row that the record
 * adds to the list above them. Every other button stands still while content arrives (it is held
 * still on purpose: see pull-requests.test.ts), and is not pressed this way.
 */
function moverOf(name: string): "log" | "row" | null {
  if (name.startsWith("#log ")) {
    return "log";
  }
  if (name.startsWith("#pr-place-buttons ") || name.startsWith("#del-place-buttons ")) {
    return "row";
  }
  return null;
}

/** Where the button is in the card, in pixels from the card's top. */
const topInCard = (target: Locator) =>
  target.evaluate(
    (b) =>
      b.getBoundingClientRect().top -
      (document.getElementById("card") as HTMLElement).getBoundingClientRect().top,
  );
type Pattern = "double" | "two-180" | "two-600" | "two-2000" | "enter" | "space" | "moves";

const EXACT: Pattern[] = ["double", "two-180", "two-600", "two-2000", "enter", "space"];

/** Two presses on the same spot, this long apart: the second may land on what the first moved there. */
const PAUSE: Partial<Record<Pattern, number>> = {
  "two-180": 180,
  "two-600": 600,
  "two-2000": 2_000,
};

interface Plan {
  state: State;
  device: Device;
  found: Found;
}

/**
 * Where the button is on the page, scrolled into view, once the card and the host's frame around it
 * have held still: a press is made at a point, and a point measured before the card grew is on
 * another button.
 */
async function centre(page: Page, target: Locator) {
  await target.scrollIntoViewIfNeeded();
  let last = "";
  // Three looks in a row at the same place: the card has read what it opened with. (What a
  // press itself moves comes after this, and is what the test looks for.)
  let same = 0;
  for (let i = 0; i < 40; i++) {
    const b = await target.boundingBox();
    if (!b) {
      throw new Error("The button is not on the screen");
    }
    const at = `${Math.round(b.x)},${Math.round(b.y)},${Math.round(b.width)},${Math.round(b.height)}`;
    const high = await page.evaluate(() => innerHeight);
    if (b.y < 0 || b.y + b.height > high) {
      // The host's page did not scroll to it: a finger cannot press what is below the screen.
      await page.evaluate((by) => scrollBy(0, by - innerHeight / 3), b.y);
      last = "";
      await sleep(150);
      continue;
    }
    same = at === last ? same + 1 : 0;
    if (same >= 2) {
      const x = b.x + b.width / 2;
      const y = b.y + b.height / 2;
      // What is under the point, as the card sees it: the button, or something in it.
      const hit = await target.evaluate(
        (el, [px, py, bx, by]) => {
          const r = el.getBoundingClientRect();
          const under = document.elementFromPoint(
            (px as number) - ((bx as number) - r.left),
            (py as number) - ((by as number) - r.top),
          );
          return under !== null && el.contains(under);
        },
        [x, y, b.x, b.y],
      );
      if (hit) {
        return { x, y };
      }
    }
    last = at;
    await sleep(120);
  }
  throw new Error("The button did not hold still");
}

/** A finger on the screen at a page point, down and up as two steps. */
async function finger(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  return {
    down: (x: number, y: number) =>
      cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] }),
    up: async () => {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await cdp.detach();
    },
  };
}

/** The card has read what it opened on. */
async function arrived(view: FrameLocator, state: State) {
  if (state.list) {
    await pw(view.locator("#list .srow").first()).toBeVisible({ timeout: 15_000 });
  } else {
    await pw(view.locator("#fresh")).not.toHaveText(/Opening/, { timeout: 15_000 });
    await pw(view.locator("#title")).not.toHaveText("Opening\u2026");
  }
}

const messagesCount = async (page: Page) => (await cardOf(page).messages()).length;

const writesOf = (id: string) =>
  server.calls.filter(
    (c) => (WRITES as readonly string[]).includes(c.tool) && c.args.sessionId === id,
  );

/** The page's own state of a summary: open or closed. */
const isOpen = (target: Locator) =>
  target.evaluate((s) => (s.closest("details") as HTMLDetailsElement | null)?.open ?? false);

interface Failure {
  where: string;
  what: string;
}

async function run(plan: Plan, pattern: Pattern): Promise<Failure | null> {
  const { state, device, found } = plan;
  // EVERY_BUTTON_ONLY_PRESS="two-180 mouse" presses in that way only (with EVERY_BUTTON_ONLY and
  // EVERY_BUTTON_REPEAT, to run one state and press many times).
  const only = process.env.EVERY_BUTTON_ONLY_PRESS;
  if (only && !`${pattern} ${device}`.includes(only)) {
    return null;
  }
  const n = startRun();
  const c: Ctx = {
    id: sessionId(n),
    pr: (k) => `me/tool#${1000 * n + k}`,
    num: (k) => 1000 * n + k,
    retries: state.retries ?? null,
  };
  const where = `${state.name} › ${found.name} (${found.text}) › ${pattern} at ${device === "mouse" ? "900 pixels with a mouse" : "390 pixels with touch"}`;
  const rule = TABLE[found.name];
  // A host that takes messages (Discuss in chat), in a frame of 900 pixels with a mouse and of 390
  // with a finger: the script stands between the card and the host.
  const card = await host.newCard(hostFor(state, device));
  const { context, page } = card;
  cards.set(page, card);
  // What happened when, for a failure to be read from: the test's own steps, and the calls that
  // reached the server for this session.
  const t0 = Date.now();
  const trace: Array<{ at: number; what: string }> = [];
  const mark = (what: string) => trace.push({ at: Date.now(), what });
  const timeline = () =>
    [
      ...trace,
      ...server.calls
        .filter((call) => call.args.sessionId === c.id && call.at >= t0)
        .map((call) => ({
          at: call.at,
          what: `call ${call.tool}${WRITES.includes(call.tool as Write) ? ` ${JSON.stringify(call.args.pr ?? "")}` : ""}`,
        })),
    ]
      .sort((a, b) => a.at - b.at)
      .map((e) => `+${e.at - t0}ms ${e.what}`)
      .join(", ");
  try {
    state.setup?.(w(), c);
    if (pattern === "moves" && moverOf(found.name) === "log") {
      // A prompt that waits makes the card read every 3 seconds, so that the steps arrive soon. A
      // row of the record arrives at the 3 seconds of a call that is not confirmed.
      w().queuePrompt(c.id, "Qmove", "Then do the next thing");
    }
    const view = await card.open(state.list ? {} : { sessionId: c.id });
    await arrived(view, state);
    // A click before the card has held still lands where its target was, and the state would not
    // be the one meant.
    await card.settled();
    mark("card settled");
    await state.prepare?.(page, view, c);
    mark("state prepared");
    if (state.still) {
      await sleep(800);
    }
    // The name is a selector of the button: the first that matches is the one that was found (a
    // row's button is pressed in the first row only). An index would shift with what a read adds.
    const target = view.locator(found.name).first();
    await pw(target).toBeVisible({ timeout: 5_000 });
    const isSummary = (await target.evaluate((e) => e.tagName)) === "SUMMARY";
    const before = isSummary ? await isOpen(target) : false;
    if (pattern === "moves" && moverOf(found.name) === "log") {
      // A log that overflows keeps what is in view where it is while rows arrive above it (scroll
      // anchoring, and the end followed), as it should: a button in it is moved only while the log
      // is not full. The state that presses a log button this way first must have such a log.
      const full = await view
        .locator("#log")
        .evaluate((log) => log.scrollHeight > log.clientHeight + 1);
      if (full) {
        throw new Error(
          "the log is full, so nothing that arrives moves this button: use a shorter state",
        );
      }
    }
    const { x, y } = await centre(page, target);
    mark("the button holds still, the press starts");

    const base = writesOf(c.id).length;
    const baseMessages = await messagesCount(page);
    // What the button said, at the moment each press reached it: the card decides by that and
    // by nothing earlier. A read of it before the press is not the state at the press: the card
    // may change it in between (see `inert`), and a slow runner makes that gap long.
    await view.locator("body").evaluate(() => {
      const w = window as never as {
        __presses?: Array<{
          at: number;
          off: boolean;
          pr: string | null;
          target: boolean;
          name: string;
        }>;
        __landed?: string[];
      };
      w.__presses = [];
      w.__landed = [];
      window.addEventListener(
        "mousedown",
        (e) => {
          const t = e.target as Element | null;
          w.__landed?.push(`down on ${t?.tagName}#${t?.id}`);
        },
        true,
      );
      window.addEventListener(
        "click",
        (e) => {
          const t = e.target as Element | null;
          w.__landed?.push(`click on ${t?.tagName}#${t?.id}`);
          const b = t?.closest("button, summary");
          if (b instanceof HTMLElement) {
            w.__presses?.push({
              at: Date.now(),
              off: b.getAttribute("aria-disabled") === "true",
              // The pull request that the row's button names, or the one in the field for Link
              // and Wait: what a press asks for.
              pr:
                b.dataset.pr ??
                (b.id === "pr-link" || b.id === "pr-wait"
                  ? ((document.getElementById("pr-field") as HTMLInputElement | null)?.value ??
                    null)
                  : null),
              target: b.hasAttribute("data-every-button-target"),
              // The name this test gives a button (see findButtons), to look it up in TABLE.
              name: b.id
                ? `#${b.id}`
                : `#${b.parentElement?.closest("[id]")?.id ?? ""} ${
                    b.dataset.act
                      ? `[data-act=${b.dataset.act}]`
                      : b.dataset.discuss !== undefined
                        ? "[data-discuss]"
                        : `.${b.classList[0]}`
                  }`,
            });
          }
        },
        true,
      );
    });
    // The button that is meant, so that a press that lands on another one is seen.
    await target.evaluate((b) => b.setAttribute("data-every-button-target", ""));
    // Where the record's gap begins: the write that the state made before the press.
    const gapBegan = writesOf(c.id)[0]?.at;

    if (pattern === "two-600" || pattern === "two-2000") {
      // The answers of writes come 300 ms late, as from a host that is slow.
      for (const tool of WRITES) {
        for (let i = 0; i < 2; i++) {
          server.delayNext(tool, 300, (a) => a.sessionId === c.id);
        }
      }
    }
    // The first call's answer comes at once, and the reads that follow are slow, as in d3vyprb7.
    for (const tool of ["kiro_get_session", "kiro_view_activity"]) {
      for (let i = 0; i < 3; i++) {
        server.delayNext(tool, state.readsLate ?? 700, (a) => a.sessionId === c.id);
      }
    }

    let movedNot = false;
    const tap = async () => {
      mark("tap");
      await page.touchscreen.tap(x, y);
    };
    const click = async () => {
      mark("click");
      await page.mouse.click(x, y);
    };
    const key = async (name: string) => {
      await target.focus();
      // Whether a key that repeats is taken: the card must default-prevent each repeat on a row's button.
      await view.locator("body").evaluate(() => {
        const w = window as never as { __repeats?: boolean[] };
        w.__repeats = [];
        document.addEventListener("keydown", (e) => {
          if (e.repeat) {
            w.__repeats?.push(e.defaultPrevented);
          }
        });
      });
      for (let i = 0; i < 8; i++) {
        await page.keyboard.down(name);
        await sleep(40);
      }
      await page.keyboard.up(name);
    };
    switch (pattern) {
      case "double":
        if (device === "mouse") {
          mark("double click");
          await page.mouse.dblclick(x, y);
        } else {
          await tap();
          await sleep(80);
          await tap();
        }
        break;
      case "two-180":
      case "two-600":
      case "two-2000":
        await (device === "mouse" ? click() : tap());
        await sleep(PAUSE[pattern] ?? 0);
        await (device === "mouse" ? click() : tap());
        break;
      case "enter":
        await key("Enter");
        break;
      case "space":
        await key(" ");
        break;
      case "moves": {
        // The press goes down on the button; content arrives above it and moves it; the press
        // comes up where the finger or the mouse still is.
        const was = await topInCard(target);
        const f = device === "touch" ? await finger(page) : null;
        if (f) {
          await f.down(x, y);
        } else {
          await page.mouse.move(x, y);
          await page.mouse.down();
        }
        if (moverOf(found.name) === "log") {
          for (let i = 0; i < 14; i++) {
            w().step(c.id, T1, `moved${i}`, { title: `Content that arrives ${i}` });
          }
        } else {
          w()
            .get(c.id)
            .links.push({ repo: "me/tool", number: c.num(60), prState: "open" });
        }
        const moved = await expect
          .poll(async () => Math.abs((await topInCard(target)) - was), { timeout: 10_000 })
          .toBeGreaterThanOrEqual(1)
          .then(
            () => true,
            () => false,
          );
        await sleep(300);
        if (f) {
          await f.up();
        } else {
          await page.mouse.up();
        }
        if (!moved) {
          movedNot = true;
        }
        break;
      }
    }
    mark("the presses are done");
    // The reads that follow the first press are slow, and a second call would come before they end.
    await sleep(PAUSE[pattern] !== undefined ? 800 : 500);
    mark("what was written is counted");

    // What was written.
    const delta = writesOf(c.id).slice(base);
    const messages = (await messagesCount(page)) - baseMessages;
    const meant = rule?.writes === "retry" ? c.retries : (rule?.writes ?? null);
    const isMessage = meant === MESSAGE;
    const tool = isMessage ? null : meant;
    const own = delta.filter((d) => d.tool === tool);
    const others = delta.filter((d) => d.tool !== tool);
    const presses = await view.locator("body").evaluate(
      () =>
        (
          window as never as {
            __presses?: Array<{
              at: number;
              off: boolean;
              pr: string | null;
              target: boolean;
              name: string;
            }>;
          }
        ).__presses ?? [],
    );
    for (const p of presses) {
      trace.push({
        at: p.at,
        what: `press on ${p.target ? "the button" : `another button, ${p.name}`}${p.pr ? ` ${p.pr}` : ""}, ${p.off ? "off" : "on"}`,
      });
    }
    const on = presses.filter((p) => !p.off);
    // A message is sent once for presses that come within HOLD_MS of each other (SV-59).
    const messagesAllowed = Math.max(
      1,
      onceEvery(
        on.map((p) => p.at),
        HOLD_MS,
      ),
    );
    const problems: string[] = [];
    // Every write is for what the first press named: a write for another pull request is a press
    // that landed on another row, which moved under the pointer or the finger.
    const named = presses[0]?.pr ?? null;
    const prKey = (pr: unknown) =>
      String(pr ?? "")
        .trim()
        .toLowerCase();
    if (named !== null) {
      const wrong = delta.filter(
        (d) => d.args.pr !== undefined && prKey(d.args.pr) !== prKey(named),
      );
      if (wrong.length > 0) {
        problems.push(
          `wrote for ${wrong.map((d) => `${d.tool} ${String(d.args.pr)}`).join(", ")} after a press on ${named}`,
        );
      }
    }
    // A press that landed on another button that writes, and was on: what moved under the pointer
    // or the finger could write. (One that lands on a button that writes nothing is not a write.)
    const strays = presses.filter(
      (p) => !p.target && !p.off && TABLE[p.name] !== undefined && TABLE[p.name]?.writes !== null,
    );
    if (strays.length > 0) {
      problems.push(
        `a press landed on another button that writes, and it was on: ${strays.map((p) => p.name).join(", ")}`,
      );
    }
    if (movedNot) {
      problems.push("the button did not move while content arrived above it");
    }
    if (others.length > 0) {
      problems.push(
        `wrote with ${others.map((o) => o.tool).join(", ")}, which this button does not`,
      );
    }
    if (own.length > 1) {
      problems.push(`${tool} was called ${own.length} times for one press`);
    }
    if (new Set(own.map((o) => o.args.idempotencyKey)).size > 1) {
      problems.push(
        `${tool} was called with ${new Set(own.map((o) => o.args.idempotencyKey)).size} keys`,
      );
    }
    if (messages > (isMessage ? messagesAllowed : 0)) {
      problems.push(`${messages} messages were sent to the host`);
    }
    if (found.name.startsWith("#pulls") && (pattern === "enter" || pattern === "space")) {
      const repeats = await view
        .locator("body")
        .evaluate(() => (window as never as { __repeats?: boolean[] }).__repeats ?? []);
      if (repeats.length === 0 || repeats.some((taken) => !taken)) {
        problems.push("a key held down on a row's button is taken again and again");
      }
    }
    // A button that waits for the record is off for DOUBT_MS at least, counted from the write that
    // made the click: the read that contradicts it is sent after that write, and the read that is
    // believed DOUBT_MS after that one. A press that found it on before then is a hold that is
    // missing. One that found it on later is a hold that has rightly ended, and is not judged.
    if (state.inert && found.name.startsWith("#pulls")) {
      if (gapBegan === undefined) {
        problems.push("the state made no write, so there is no gap in the record to press in");
      } else if (on.some((p) => p.at < gapBegan + DOUBT_MS)) {
        problems.push(
          `the button should wait for the record, and a press found it on ${
            (on.find((p) => p.at < gapBegan + DOUBT_MS)?.at ?? 0) - gapBegan
          } ms after the write`,
        );
      }
    }
    // The press that was meant does what it says, when the button is on at that press.
    if (EXACT.includes(pattern) && !isSummary) {
      if (presses.length === 0) {
        const landed = await view
          .locator("body")
          .evaluate(() => (window as never as { __landed?: string[] }).__landed ?? []);
        const box = await target.boundingBox().catch(() => null);
        problems.push(
          `no press reached the button (${landed.join(", ")}); pressed at ${Math.round(x)},${Math.round(y)}, the button is now at ${box ? `${Math.round(box.x)},${Math.round(box.y)}` : "nowhere"}`,
        );
      } else if (presses[0]?.off === false) {
        if (tool !== null && own.length !== 1) {
          problems.push(`${tool} was called ${own.length} times and not once`);
        }
        if (isMessage && messages !== 1) {
          problems.push(`${messages} messages were sent and not one`);
        }
      }
    }
    // Every write is explained by a press that found the button on, and comes after it. (While
    // content arrives, a button that waited for a read may be on again when the press ends.)
    if (pattern !== "moves") {
      const allowed = isMessage
        ? onceEvery(
            on.map((p) => p.at),
            HOLD_MS,
          )
        : on.length;
      const count = isMessage ? messages : own.length;
      const early =
        !isMessage && own.some((o, i) => o.at < (on[i]?.at ?? Number.POSITIVE_INFINITY));
      if (count > allowed || early) {
        problems.push(
          presses.length > 0 && on.length === 0
            ? "a button that was off wrote"
            : "a write that no press that found the button on explains",
        );
      }
    }
    // A summary: a key held down toggles it once. (Two pointer presses on one that is open are not
    // checked: closing it makes the card shorter, the card is then shorter and may scroll,
    // and the second press lands where the line was. Nothing is written either way.)
    if (isSummary && (pattern === "enter" || pattern === "space")) {
      const after = await isOpen(target).catch(() => before);
      if (after !== !before) {
        problems.push("a key held down toggled it more than once, or not at all");
      }
    }
    return problems.length > 0
      ? { where, what: `${problems.join("; ")}. Timeline: ${timeline()}` }
      : null;
  } catch (err) {
    return {
      where,
      what: `could not run: ${
        err instanceof Error
          ? err.message
              .split("\n")
              .filter((l) => /\S/.test(l))
              .slice(0, 3)
              .join(" | ")
          : String(err)
      }`,
    };
  } finally {
    await context.close().catch(() => undefined);
  }
}

/** Run `tasks` with at most `limit` at a time. */
async function pool<T>(limit: number, tasks: Array<() => Promise<T>>): Promise<T[]> {
  const out: T[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, tasks.length) }, async () => {
      while (next < tasks.length) {
        const mine = next++;
        out[mine] = await (tasks[mine] as () => Promise<T>)();
      }
    }),
  );
  return out;
}

/* -------------------------------------------------------------------------- */
/* The tests                                                                   */
/* -------------------------------------------------------------------------- */

/** How many cards are pressed at once. Each press is timed in milliseconds, so not many. */
const AT_ONCE = 4;

/** The states in which each button was found. */
const seen = new Map<string, Set<string>>();
/** Where the card made a button, as the page said: the frames of the stack at each `createElement("button")`. */
const sites = new Set<string>();
const helpers = new Map<string, Set<string>>();
/** What each state shows, found by looking at the card. */
const shown = new Map<string, Found[]>();

const SITE_HOOK = () => {
  const make = Document.prototype.createElement;
  const done = new Set<string>();
  Document.prototype.createElement = function (this: Document, tag: string, ...rest: never[]) {
    try {
      const frames = (new Error().stack ?? "")
        .split("\n")
        .slice(2, 5)
        .map((l) => l.trim().replace(/^at /, ""));
      const key = `${String(tag).toLowerCase()}|${frames.join("|")}`;
      if (!done.has(key)) {
        done.add(key);
        console.debug(`@@create ${key}`);
      }
    } catch {
      // The hook never changes what the card does.
    }
    return make.call(this, tag, ...rest);
  } as typeof make;
};

/** Open the card in a state and find its buttons. */
async function harvest(state: State): Promise<void> {
  const card = await host.newCard(hostFor(state, "mouse"));
  const { context, page } = card;
  await context.addInitScript(SITE_HOOK);
  page.on("console", (m) => {
    const text = m.text();
    if (!text.startsWith("@@create ")) {
      return;
    }
    const [tag, ...frames] = text.slice("@@create ".length).split("|");
    // The card's own frames only: the host's page makes buttons of its own.
    if (frames.some((f) => /(?:localhost|127\.0\.0\.1):/.test(f) || f.includes("node_modules"))) {
      return;
    }
    const [first = "", site = "", caller = ""] = frames;
    const set = helpers.get(first) ?? new Set<string>();
    set.add(tag ?? "");
    helpers.set(first, set);
    if (tag === "button") {
      sites.add(`${first}|${site}|${caller}`);
    }
  });
  const n = startRun();
  const c: Ctx = {
    id: sessionId(n),
    pr: (k) => `me/tool#${1000 * n + k}`,
    num: (k) => 1000 * n + k,
    retries: state.retries ?? null,
  };
  try {
    state.setup?.(w(), c);
    const view = await card.open(state.list ? {} : { sessionId: c.id });
    await arrived(view, state);
    await state.prepare?.(page, view, c);
    await card.settled();
    shown.set(state.name, await findButtons(view));
  } catch (err) {
    throw new Error(
      `${state.name}: ${err instanceof Error ? err.message.split("\n").slice(0, 12).join(" | ") : String(err)}`,
    );
  } finally {
    await context.close().catch(() => undefined);
  }
}

/**
 * Every offer that the words of a click can make, by the part that draws it, from the code itself:
 * the three functions that say what a click offers are asked for every stage, reason and phase of
 * a click. The renderers draw each offer as a button with its `data-act`, so a new offer in a part
 * that exists is a button that no row of the test may know. (A new part that draws offers makes a
 * button in a new place in the sources, which the last test finds.)
 */
function offersOfTheCode(): Set<string> {
  const out = new Set<string>();
  const add = (part: string, offers: readonly Offer[] | undefined) => {
    for (const offer of offers ?? []) {
      out.add(`#${part} [data-act=${offer}]`);
    }
  };
  const base = {
    id: "c1",
    key: "view.0000",
    slot: "",
    text: "go",
    pr: "me/tool#7",
    prKey: "me/tool#7",
    ref: null,
    clickedAt: 0,
    acceptedAt: null,
    finished: false,
    decided: false,
    doubtedAt: null,
    attemptAt: 0,
    beforeGuess: null,
    by: null,
    turnId: null,
    turnBy: null,
    detail: "words",
  };
  for (const stage of ["sending", "accepted", "refused", "unconfirmed"] as const) {
    for (const attempts of [1, 2]) {
      for (const reason of [null, "forbidden", "timeout", "connection-lost"]) {
        for (const notListed of [false, true]) {
          for (const followUp of [null, "waiting", "started", "failed"] as const) {
            const click = (action: Click["action"]): Click =>
              ({ ...base, action, stage, attempts, reason, notListed, followUp }) as Click;
            for (const action of ["link", "unlink", "wait", "stop"] as const) {
              for (const canAct of [true, false]) {
                add("pr-place-buttons", prClickWords(click(action), canAct)?.offers);
              }
            }
            add("del-place-buttons", deleteClickWords(click("delete"))?.offers);
            for (const canSend of [true, false]) {
              for (const otherOut of [true, false]) {
                add("log", followUpWords(click("send"), "why", canSend, otherOut)?.offers);
              }
            }
          }
        }
      }
    }
  }
  return out;
}

describe.skipIf(reason !== undefined)("every button of the card in the Inspector", () => {
  beforeAll(async () => {
    server = await startFixtureServer();
    host = await startCardHost(server.url, "modern");
  }, 60_000);

  afterAll(async () => {
    await host?.stop();
    await server?.close();
  });

  it("finds the buttons of every state by looking at the card, and each is in the table", async () => {
    // The list states share the world's one list, which the last of them leaves: they take turns.
    const lists = STATES.filter((s) => s.list);
    const others = STATES.filter((s) => !s.list);
    await pool(
      AT_ONCE,
      others.map((state) => () => harvest(state)),
    );
    for (const state of lists) {
      state.shared?.(w());
      await harvest(state);
    }
    const unknown = new Set<string>();
    for (const state of STATES) {
      const found = shown.get(state.name) ?? [];
      expect(found.length, `${state.name} shows no button`).toBeGreaterThan(0);
      for (const f of found) {
        seen.set(f.name, (seen.get(f.name) ?? new Set()).add(state.name));
        if (TABLE[f.name] === undefined) {
          unknown.add(`${f.name} (${f.text}) in ${state.name}`);
        }
      }
    }
    expect(
      [...unknown],
      "a button that is not in TABLE: say what it writes and what a second press may do",
    ).toEqual([]);
  }, 600_000);

  it("presses each button once for one press, in every way, at 900 pixels with a mouse and at 390 with a finger", async () => {
    expect(shown.size, "the states were not found").toBe(STATES.length);
    // The first time a button is found it is pressed in every way. In the next two states that show
    // it, it is pressed once more each, and after that not again (Refresh and the lines that open a
    // part are in most states). A state marked `thorough` presses all of its buttons in every way.
    const all: Array<() => Promise<Failure | null>> = [];
    const ofList = new Map<State, Array<() => Promise<Failure | null>>>();
    const done = new Map<string, number>();
    const states = [...STATES.filter((s) => !s.list), ...STATES.filter((s) => s.list)];
    for (const state of states) {
      if (process.env.EVERY_BUTTON_ONLY && !state.name.includes(process.env.EVERY_BUTTON_ONLY)) {
        continue;
      }
      const found = shown.get(state.name) ?? [];
      const tasks: Array<() => Promise<Failure | null>> = state.list ? [] : all;
      if (state.list) {
        ofList.set(state, tasks);
      }
      for (const f of found) {
        // A row's button is pressed in the first row only: the rows are alike.
        if (found.some((g) => g.name === f.name && g.index < f.index) && f.name !== "#list .srow") {
          continue;
        }
        const before = done.get(f.name) ?? 0;
        done.set(f.name, before + 1);
        const writes = TABLE[f.name]?.writes !== null;
        // EVERY_BUTTON_PAUSES=all presses every button so, in the first state that shows it, to
        // look for what moves under a press anywhere in the card.
        const pausesAll = process.env.EVERY_BUTTON_PAUSES === "all" && before === 0;
        const paused = state.long === true ? writes : (state.long?.includes(f.name) ?? false);
        if (paused || pausesAll) {
          for (const device of ["mouse", "touch"] as const) {
            for (const pattern of ["two-600", "two-2000"] as const) {
              tasks.push(() => run({ state, device, found: f }, pattern));
            }
          }
        }
        if (before > 0 && !state.thorough) {
          // In the second state a double click with a mouse, in the third two taps 180 ms apart.
          if (before === 1) {
            tasks.push(() => run({ state, device: "mouse", found: f }, "double"));
          } else if (before === 2) {
            tasks.push(() => run({ state, device: "touch", found: f }, "two-180"));
          }
          continue;
        }
        const moves = writes && !state.list && moverOf(f.name) !== null;
        const both: Pattern[] = ["double", "two-180", ...(moves ? (["moves"] as const) : [])];
        for (const pattern of [...both, "enter", "space"] as Pattern[]) {
          tasks.push(() => run({ state, device: "mouse", found: f }, pattern));
        }
        for (const pattern of both) {
          // At 390 pixels the log is full, and holds what is in view still while rows arrive (see
          // run): a button in it is pressed this way at 900 pixels only.
          if (pattern === "moves" && moverOf(f.name) === "log") {
            continue;
          }
          tasks.push(() => run({ state, device: "touch", found: f }, pattern));
        }
      }
    }
    // EVERY_BUTTON_REPEAT=<n> presses everything n times, to look for a press that fails now and then.
    const repeat = Math.max(1, Number(process.env.EVERY_BUTTON_REPEAT ?? 1) || 1);
    const once = [...all];
    for (let i = 1; i < repeat; i++) {
      all.push(...once);
    }
    const results = await pool(AT_ONCE, all);
    // The states that show the list take turns: the list is the world's one.
    for (const [state, list] of ofList) {
      state.shared?.(w());
      results.push(...(await pool(AT_ONCE, list)));
    }
    const failures = results.filter((f): f is Failure => f !== null);
    console.log(`${all.length + [...ofList.values()].reduce((n, l) => n + l.length, 0)} presses`);
    expect(
      failures.map((f) => `${f.where}: ${f.what}`),
      "presses that wrote what they should not",
    ).toEqual([]);
  }, 1_200_000);

  it("shows every row of TABLE, and every offer that the words of a click can make, in some state", () => {
    expect(seen.size, "the states were not found").toBeGreaterThan(0);
    expect(
      Object.keys(TABLE).filter((name) => !seen.has(name)),
      "rows of TABLE that no state of this test shows",
    ).toEqual([]);
    const missing = [...offersOfTheCode()].filter((name) => !seen.has(name));
    expect(missing, "offers that the code can make and that no state of this test shows").toEqual(
      [],
    );
  });

  it("shows every button of the template and every place that makes a button, in some state", () => {
    expect(seen.size, "the states were not found").toBeGreaterThan(0);
    const dir = fileURLToPath(new URL("../../src/view/", import.meta.url));
    const template = readFileSync(`${dir}template.html`, "utf8");
    const ids = [...template.matchAll(/<(?:button|summary)\b[^>]*\bid="([^"]+)"/g)].map(
      (m) => `#${m[1]}`,
    );
    expect(ids.length).toBeGreaterThan(10);
    expect(
      ids.filter((id) => !seen.has(id)),
      "buttons of template.html that no state of this test shows",
    ).toEqual([]);

    // The places in the sources that make a button, and the places that made one in the card. The
    // whole text of a file is read, so a call that the formatter wraps over lines is found too.
    const files = readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
    const made: string[] = [];
    for (const file of files) {
      const text = readFileSync(`${dir}${file}`, "utf8");
      expect(text, `${file} builds markup from a string, which this test cannot see`).not.toMatch(
        /\.(?:innerHTML|outerHTML)\s*=|insertAdjacentHTML\(/,
      );
      for (const m of text.matchAll(
        /\bcreateElement\(\s*["'`]button["'`]\s*\)|\bel\(\s*[\w.]+\s*,\s*["'`]button["'`]/g,
      )) {
        made.push(`${file}:${text.slice(0, m.index).split("\n").length}`);
      }
    }
    // `el` is the frame that made elements of more than one kind. The place that made a button is
    // the frame that called it, or the frame that made the button itself where no helper did.
    const isHelper = (frame: string) => (helpers.get(frame)?.size ?? 0) > 1;
    const places = new Set(
      [...sites].map((s) => {
        const [first = "", site = ""] = s.split("|");
        return isHelper(first) ? site : first;
      }),
    );
    expect(
      places.size,
      `the sources make a button in ${made.length} places (${made.join(", ")}) and the states made one in ${places.size}: a button that no state shows`,
    ).toBe(made.length);
  });
});
