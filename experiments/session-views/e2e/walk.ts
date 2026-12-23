/**
 * NOT RUN. The walk in the basic-host example of modelcontextprotocol/ext-apps
 * (examples/basic-host, the tag of the ext-apps version in package.json).
 * It was written without network access, from memory of basic-host 1.x: its
 * selectors are guesses. Fix them against the example on the day, or use
 * e2e/fake-walk.ts, which was run.
 *
 *   BASIC_HOST_URL=http://localhost:8080 node e2e/walk.ts
 *
 * Start basic-host first, with SERVERS='["http://127.0.0.1:<port>/mcp/<secret>"]'
 * against `node src/probe.ts`'s server (the address is printed).
 */

import { chromium } from "playwright";

const base = process.env.BASIC_HOST_URL ?? "http://localhost:8080";
const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto(base);
await page.getByRole("combobox").selectOption("probe_open");
await page.getByRole("button", { name: /call tool/i }).click();
// The view sits in a sandbox iframe inside basic-host's own iframe.
const view = page.frameLocator("iframe").frameLocator("iframe");
await view.getByRole("button", { name: "Claude on the web", exact: true }).click();
console.log("opened the view; continue the walk as e2e/fake-walk.ts does, with `view` as the page");
await browser.close();
