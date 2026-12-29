/**
 * `card.open` of card-host.ts, in the MCP Inspector's web client, against the fixture server:
 *
 * - it presses the Inspector's own "Open App" and the card is handed its opening call once;
 * - when the host loses that call (the Inspector's `autoOpen` does, now and then: docs/testing.md,
 *   "the Inspector loses the opening call") it loads the page again, with a line in the log, and
 *   keeps the calls of the second page out of `server.calls`;
 * - when the host loses it every time it fails with words that name the host;
 * - a card that is at fault is not opened again: what decides is what the host sent, and the test
 *   that opens it still fails on its own assertion.
 *
 * The loss is made on purpose: the test serves the Inspector's bundle with the two calls that the
 * Inspector drops (`ref.current?.sendToolInput(...)` and `sendToolResult(...)`) taken out for the
 * first pages. It fails, saying so, when a new Inspector no longer has them.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { expect as pw } from "@playwright/test";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type Card, type CardHost, startCardHost, whyNotHere } from "./card-host.ts";
import { type FixtureServer, startFixtureServer } from "./fixture-server.ts";

const reason = whyNotHere();
if (reason) {
  console.warn(`The browser test of card.open is skipped: ${reason}`);
}

let server: FixtureServer;
let host: CardHost;
const cards: Card[] = [];

/** A card whose host loses the opening call on its first `lose` pages. */
async function cardThatLoses(lose: number, options: { plain?: boolean } = {}): Promise<Card> {
  const card = await host.newCard(options);
  cards.push(card);
  let pages = 0;
  await card.context.route(/\/assets\/index-[^/]*\.js$/, async (route) => {
    const response = await route.fetch();
    let body = await response.text();
    if (++pages <= lose) {
      let taken = 0;
      body = body
        .replace(/\w+\.current\?\.sendToolInput\(\w+\)/, () => (taken++, "void 0"))
        .replace(/\w+\.current\?\.sendToolResult\(\w+\.result\)/, () => (taken++, "void 0"));
      if (taken !== 2) {
        throw new Error("the Inspector's bundle no longer has the two calls that autoOpen loses");
      }
    }
    await route.fulfill({ response, body });
  });
  return card;
}

const showCalls = (list: Array<{ tool: string }>) =>
  list.filter((c) => c.tool === "kiro_show_sessions").length;

describe.skipIf(reason !== undefined)("card.open in the MCP Inspector", () => {
  beforeAll(async () => {
    server = await startFixtureServer();
    host = await startCardHost(server.url);
  }, 60_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(cards.splice(0).map((c) => c.context.close().catch(() => undefined)));
  });

  afterAll(async () => {
    await host?.stop();
    await server?.close();
  });

  it("opens the card from one page load, in the plain host too", async () => {
    for (const plain of [false, true]) {
      server.calls.length = 0;
      const card = await cardThatLoses(0, { plain });
      const view = await card.open({});
      await pw(view.locator("#title")).toHaveText("Kiro sessions", { timeout: 15_000 });
      expect(card.openings).toBe(1);
      expect(showCalls(server.calls)).toBe(1);
      expect(server.reopened).toEqual([]);
    }
  }, 60_000);

  it("loads the page again when the host loses the opening call, and counts the calls as if once", async () => {
    server.calls.length = 0;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const card = await cardThatLoses(1);
    const view = await card.open({});
    await pw(view.locator("#title")).toHaveText("Kiro sessions", { timeout: 15_000 });
    expect(card.openings).toBe(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/Inspector.*no tool-input and no tool-result/);
    // The first page's call is the one that counts; the second page's call is kept apart.
    expect(showCalls(server.calls)).toBe(1);
    expect(showCalls(server.reopened)).toBe(1);
  }, 60_000);

  it("fails with words that name the host when it loses the call every time, in the plain host too", async () => {
    for (const plain of [false, true]) {
      server.calls.length = 0;
      server.reopened.length = 0;
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const card = await cardThatLoses(99, { plain });
      await expect(card.open({})).rejects.toThrow(
        /MCP Inspector.*did not hand the card its opening call.*in 3 openings/,
      );
      expect(card.openings).toBe(3);
      expect(warn).toHaveBeenCalledTimes(2);
      expect(showCalls(server.calls)).toBe(1);
      expect(showCalls(server.reopened)).toBe(2);
      warn.mockRestore();
    }
  }, 90_000);

  describe("a card that is at fault", () => {
    let front: Server;
    let broken: string;

    beforeAll(async () => {
      // The server's page with the bodies of its two listeners for input and result emptied: the
      // card starts, says that it is ready and never leaves "Opening…".
      front = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req as AsyncIterable<Buffer>) {
          chunks.push(chunk);
        }
        const headers = new Headers();
        for (const [name, value] of Object.entries(req.headers)) {
          if (value !== undefined && !/^(host|connection|content-length)$/i.test(name)) {
            headers.set(name, Array.isArray(value) ? value.join(", ") : value);
          }
        }
        const answer = await fetch(server.url, {
          method: req.method ?? "POST",
          headers,
          ...(req.method === "POST" ? { body: Buffer.concat(chunks) } : {}),
        });
        const text = (await answer.text()).replaceAll(
          /(addEventListener\(\\?"tool(?:input|result)\\?",\w+=>)\{[^}]*\}/g,
          "$1{}",
        );
        res
          .writeHead(answer.status, { "content-type": answer.headers.get("content-type") ?? "" })
          .end(text);
      });
      await new Promise<void>((resolve) => front.listen(0, "127.0.0.1", resolve));
      broken = `http://127.0.0.1:${(front.address() as AddressInfo).port}/mcp`;
    });

    afterAll(async () => {
      front?.closeAllConnections();
      await new Promise<void>((resolve) => front.close(() => resolve()));
    });

    it("is opened once and still fails the test that looks at it", async () => {
      const second = await startCardHost(broken);
      try {
        const card = await second.newCard();
        cards.push(card);
        const view = await card.open({});
        // The host handed the card its call, so the page was not loaded again ...
        expect(card.openings).toBe(1);
        // ... and the card's own fault shows in what the test asserts about it.
        await expect(
          pw(view.locator("#title")).toHaveText("Kiro sessions", { timeout: 3_000 }),
        ).rejects.toThrow();
        await pw(view.locator("body")).toContainText("Opening");
      } finally {
        await second.stop();
      }
    }, 60_000);
  });
});
