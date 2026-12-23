/**
 * Walks the whole view in a browser against the fake host (e2e/fake-host.ts),
 * step 8 as a reload, and prints the report. Two runs: a wide screen with a host
 * that lets everything through, and a phone-sized screen with a host that
 * refuses a delete, a write and the note. Screenshots go to evidence/.
 *
 *   node e2e/fake-walk.ts        (CHROME_PATH names a Chrome when Playwright has none)
 */

import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { loadLatest } from "../src/log.ts";
import { buildReport } from "../src/report.ts";
import { type FakeHostOptions, startFakeHost } from "./fake-host.ts";

const OUT = join(import.meta.dirname, "..", "evidence");
const SPEED = 40;

interface Scenario {
  name: string;
  viewport: { width: number; height: number };
  host: Omit<FakeHostOptions, "resultsDir" | "speed">;
  label: string;
}

const scenarios: Scenario[] = [
  {
    name: "wide",
    viewport: { width: 1100, height: 800 },
    host: { tasks: true },
    label: "Claude on the web",
  },
  {
    name: "phone",
    viewport: { width: 390, height: 844 },
    host: { refuse: ["probe_delete", "probe_write_shared"], rejectNote: true },
    label: "Claude on iOS",
  },
];

async function walk(s: Scenario): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "probe-fake-"));
  const host = await startFakeHost({ ...s.host, speed: SPEED, resultsDir: dir });
  const browser = await chromium.launch(
    process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {},
  );
  const page = await browser.newPage({ viewport: s.viewport, hasTouch: s.name === "phone" });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const click = (name: string) =>
    page.getByRole("button", { name, exact: true }).click({ timeout: 20_000 });
  const heading = (text: RegExp) =>
    page.getByRole("heading", { name: text }).waitFor({ timeout: 20_000 });
  const shot = (name: string) => page.screenshot({ path: join(OUT, `${s.name}-${name}.png`) });

  mkdirSync(OUT, { recursive: true });
  await page.goto(host.url);
  await click(s.label);

  await heading(/Step 1 of 9/);
  await click("Start reading");
  await page.getByText(/probe_read \d+ of 20/).waitFor();
  await shot("step1-reading");
  await click("No"); // did Claude ask: no

  for (const [n, tool, answer] of [
    [2, "probe_write", "Once, and it offered to remember"],
    [3, "probe_delete", "Every time"],
    [4, "probe_write_shared", "No"],
  ] as const) {
    await heading(new RegExp(`Step ${n} of 9`));
    await click(`Press 1 of 2: ${tool}`);
    await page.getByText(new RegExp(`${tool} 1 of 2: (done|refused)`)).waitFor();
    await click(`Press 2 of 2: ${tool}`);
    await page.getByText(new RegExp(`${tool} 2 of 2: (done|refused)`)).waitFor();
    if (n === 3) {
      await shot("step3-write-or-refused");
    }
    await click(answer);
  }

  await heading(/Step 5 of 9/);
  await click("Start probe_task");
  await click("Next step");

  await heading(/Step 6 of 9/);
  await click("Start probe_write");
  await page.getByText(/probe_write: (done|refused)/).waitFor();
  await shot("step6-late-approval");
  await click("Yes");

  await heading(/Step 7 of 9/);
  await page.waitForTimeout(400);
  await page.evaluate(() => window.scrollTo(0, 2000)); // the card goes out of sight
  await page.waitForTimeout(800);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(400);
  await click("I am back: finish this step");

  await heading(/Step 8 of 9/);
  await click("Start probe_slow");
  await page.getByText("Leave the conversation now.").waitFor();
  await page.reload(); // the host opens the view again
  await page.getByText(/opened again and went on at this step/).waitFor({ timeout: 20_000 });
  await shot("step8-back");
  await click("Next step");

  await heading(/Step 9 of 9/);
  await click("Send the note");
  await click("Ask Claude to fill in the report");
  await page.getByText(/The message was sent|The message: refused/).waitFor();
  await shot("step9-note");
  await click("No");
  await heading(/Done/);
  await shot("done");

  // probe_slow ends 20 s / SPEED after it began.
  await page.waitForTimeout(20_000 / SPEED + 600);
  await finish(page, browser, host, errors);
  const loaded = loadLatest(dir);
  return loaded ? buildReport(loaded.snapshot, loaded.requests) : "no results";
}

async function finish(
  page: Page,
  browser: { close(): Promise<void> },
  host: { close(): Promise<void> },
  errors: string[],
) {
  const viewError = await page.evaluate(
    () => (window as unknown as { __viewError?: string }).__viewError,
  );
  await browser.close();
  await host.close();
  if (viewError || errors.length) {
    throw new Error(`the view failed: ${viewError ?? errors.join("; ")}`);
  }
}

for (const s of scenarios) {
  console.log(`\n=== ${s.name} (${s.viewport.width}x${s.viewport.height}) ===\n`);
  console.log(await walk(s));
}
