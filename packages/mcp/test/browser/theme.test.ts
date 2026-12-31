/**
 * How the card picks Wisteria Day or Wisteria Night (docs/design/session-view-design-spec.md
 * section 4.2). `applyDocumentTheme(theme)` of @modelcontextprotocol/ext-apps 2.2.0 writes the
 * attribute `data-theme="light"|"dark"` and the inline `color-scheme` on the root element
 * (`document.documentElement.setAttribute("data-theme", t); style.colorScheme = t`), and nothing
 * else. This test does what it does, in a browser whose own scheme is the opposite, and reads the
 * paper that the card ends up on: a dark host on a light system shows Night, and the other way round.
 * It also checks that the host's style variables reach the card's fonts and not its palette.
 */

import type { FrameLocator } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type CardHost, startCardHost, whyNotHere } from "./card-host.ts";
import { type FixtureServer, startFixtureServer } from "./fixture-server.ts";

const reason = whyNotHere();
if (reason) {
  console.warn(`The theme test is skipped: ${reason}`);
}

const DAY_PAPER = "rgb(254, 248, 236)";
const NIGHT_PAPER = "rgb(6, 36, 42)";

describe.skipIf(reason !== undefined)("the card follows the host's theme", () => {
  let server: FixtureServer;
  let host: CardHost;

  beforeAll(async () => {
    server = await startFixtureServer();
    host = await startCardHost(server.url, "modern");
    server.world.add("theme", { title: "Fix the parser" });
  }, 60_000);

  afterAll(async () => {
    await host?.stop();
    await server?.close();
  });

  const paper = (view: FrameLocator) =>
    view.locator("body").evaluate((b) => getComputedStyle(b).backgroundColor);

  /** What `applyDocumentTheme` does, written out, in the card's frame. */
  const hostSays = (
    view: FrameLocator,
    theme: "light" | "dark",
    how: "both" | "attribute" = "both",
  ) =>
    view.locator("body").evaluate(
      (_b, [t, h]) => {
        const root = document.documentElement;
        root.setAttribute("data-theme", t as string);
        // The Inspector has already said its theme through the same call: an attribute alone starts clean.
        root.style.colorScheme = h === "both" ? (t as string) : "";
      },
      [theme, how],
    );

  const cases: Array<{ os: "light" | "dark"; host: "light" | "dark" | undefined; paper: string }> =
    [
      { os: "light", host: undefined, paper: DAY_PAPER },
      { os: "dark", host: undefined, paper: NIGHT_PAPER },
      { os: "light", host: "dark", paper: NIGHT_PAPER },
      { os: "dark", host: "light", paper: DAY_PAPER },
    ];

  for (const c of cases) {
    it(`system ${c.os}, host ${c.host ?? "silent"}: ${c.paper === DAY_PAPER ? "Day" : "Night"}`, async () => {
      const made = await host.newCard({ width: 390, height: 900, dark: c.os === "dark" });
      try {
        const view = await made.open({ sessionId: "theme" });
        await view.locator("#title").waitFor();
        if (c.host) {
          await hostSays(view, c.host);
        } else {
          // The Inspector names its own theme through applyDocumentTheme: take back what it set, so
          // that only the system's preference and `:root { color-scheme: light dark }` are left.
          await view.locator("body").evaluate(() => {
            const root = document.documentElement;
            root.removeAttribute("data-theme");
            root.style.colorScheme = "";
          });
          expect(
            await view.locator("body").evaluate(() => ({
              theme: document.documentElement.getAttribute("data-theme"),
              scheme: document.documentElement.style.colorScheme,
            })),
          ).toEqual({ theme: null, scheme: "" });
        }
        expect(await paper(view)).toBe(c.paper);
      } finally {
        await made.context.close();
      }
    }, 60_000);
  }

  it("follows the data-theme attribute alone, without the inline color-scheme", async () => {
    const made = await host.newCard({ width: 390, height: 900, dark: false });
    try {
      const view = await made.open({ sessionId: "theme" });
      await view.locator("#title").waitFor();
      await hostSays(view, "dark", "attribute");
      expect(await paper(view)).toBe(NIGHT_PAPER);
      await hostSays(view, "light", "attribute");
      expect(await paper(view)).toBe(DAY_PAPER);
    } finally {
      await made.context.close();
    }
  }, 60_000);

  it("takes fonts from the host's variables and none of its colors", async () => {
    const made = await host.newCard({ width: 390, height: 900, dark: false });
    try {
      const view = await made.open({ sessionId: "theme" });
      await view.locator("#title").waitFor();
      // What `applyHostStyleVariables` writes: custom properties on the root element.
      await view.locator("body").evaluate(() => {
        const root = document.documentElement.style;
        root.setProperty("--font-sans", "Georgia, serif");
        root.setProperty("--color-background-primary", "rgb(255, 0, 0)");
        root.setProperty("--color-text-primary", "rgb(0, 255, 0)");
        root.setProperty("--color-text-info", "rgb(0, 0, 255)");
      });
      const seen = await view.locator("body").evaluate((b) => {
        const s = getComputedStyle(b);
        return { font: s.fontFamily, paper: s.backgroundColor, ink: s.color };
      });
      expect(seen.font).toContain("Georgia");
      expect(seen.paper).toBe(DAY_PAPER);
      expect(seen.ink).toBe("rgb(0, 86, 97)");
    } finally {
      await made.context.close();
    }
  }, 60_000);
});
