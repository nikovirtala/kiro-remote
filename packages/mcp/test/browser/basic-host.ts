/**
 * Starts basic-host, the reference host of ext-apps, and drives it with Playwright.
 * Built by packages/mcp/scripts/prepare-basic-host.sh (docs/testing.md).
 *
 * basic-host names its sandbox's address in its build, so the copy that
 * prepare-basic-host.sh makes is built for a port of its own, and only one run can use it at
 * a time. The test says so when a port is taken.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { browserReason } from "@nikovirtala/kiro-remote-core/suites";
import { chromium, type FrameLocator, type Page } from "playwright";

export const HOST_PORT = 18080;

/** Where the built basic-host is, or undefined. */
export function basicHostDir(): string | undefined {
  const dir =
    process.env.BASIC_HOST_DIR ?? fileURLToPath(new URL("../../basic-host", import.meta.url));
  return existsSync(join(dir, "dist", "index.html")) &&
    existsSync(join(dir, "node_modules", ".bin", "tsx"))
    ? dir
    : undefined;
}

/** The port of basic-host's sandbox, as the build of the copy named it (prepare-basic-host.sh). */
export function sandboxPort(): number {
  const dir = basicHostDir();
  const file = dir ? join(dir, "sandbox-port") : "";
  return existsSync(file) ? Number(readFileSync(file, "utf8").trim()) : 8081;
}

/** Whether Playwright has a Chromium to start. */
export function browserAvailable(): boolean {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
}

/**
 * Why the browser test cannot run here, or undefined when it can. Where the browser suites are
 * required (KIRO_REMOTE_REQUIRE_SUITES=browser, set by CI), a reason throws and the file fails.
 */
export async function whyNotHere(): Promise<string | undefined> {
  return browserReason(await whyNotHereIgnoringCi());
}

async function whyNotHereIgnoringCi(): Promise<string | undefined> {
  if (basicHostDir() === undefined) {
    return "basic-host is not built (packages/mcp/scripts/prepare-basic-host.sh)";
  }
  if (!browserAvailable()) {
    return "Playwright has no Chromium (pnpm --filter @nikovirtala/kiro-remote-mcp exec playwright install chromium)";
  }
  for (const port of [sandboxPort(), HOST_PORT]) {
    const free = await new Promise<boolean>((resolve) => {
      const probe = createServer();
      probe.once("error", () => resolve(false));
      probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
    });
    if (!free) {
      return `port ${port} is in use, and basic-host needs it`;
    }
  }
  return undefined;
}

export interface RunningHost {
  url: string;
  stop(): Promise<void>;
}

export async function startBasicHost(serverUrl: string): Promise<RunningHost> {
  const dir = basicHostDir();
  if (!dir) {
    throw new Error("basic-host is not built");
  }
  const child: ChildProcess = spawn(join(dir, "node_modules/.bin/tsx"), ["serve.ts"], {
    cwd: dir,
    env: {
      ...process.env,
      HOST_PORT: String(HOST_PORT),
      SANDBOX_PORT: String(sandboxPort()),
      SERVERS: JSON.stringify([serverUrl]),
    },
    stdio: process.env.HOST_DEBUG ? "inherit" : "ignore",
  });
  const url = `http://localhost:${HOST_PORT}/index.html`;
  for (let i = 0; ; i++) {
    try {
      const [host, sandbox] = await Promise.all([
        fetch(url),
        fetch(`http://localhost:${sandboxPort()}/sandbox.html`),
      ]);
      if (host.ok && sandbox.ok) {
        break;
      }
    } catch {
      // not up yet
    }
    if (i > 100) {
      child.kill();
      throw new Error("basic-host did not start");
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return {
    url,
    stop: () =>
      new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
        child.kill();
      }),
  };
}

/** The card: the page inside the host's two frames. */
export const viewOf = (page: Page): FrameLocator =>
  page.frameLocator("iframe").first().frameLocator("iframe");

/** Choose `kiro_show_sessions`, give it `args`, and call it: the card then opens. */
export async function open(
  page: Page,
  hostUrl: string,
  args: Record<string, unknown>,
): Promise<FrameLocator> {
  await page.goto(hostUrl);
  await page.locator("select").last().selectOption("kiro_show_sessions");
  await page.locator("textarea").fill(JSON.stringify(args));
  await page.getByRole("button", { name: /call tool/i }).click();
  return viewOf(page);
}

/**
 * Wait until basic-host has grown its frame to the card's height and the card's document is not
 * scrolled. basic-host animates the frame's height after the card opens and after it grows; while
 * the frame is shorter than the card, Playwright scrolls the card's document to reach an element,
 * and the scroll snaps back when the frame has grown, so that a click can land on what was there
 * before. A person sees the card grow; a test waits for it.
 *
 * basic-host's own page also moves the frame: what it shows above the frame changes its height
 * (40 pixels, seen on CI), so a point measured before that is no longer on the same element. The
 * frame's place on the page must stay still too.
 */
export async function settled(page: Page, view: FrameLocator): Promise<void> {
  const frame = page.locator("iframe").first();
  let last = "";
  for (let i = 0; i < 100; i++) {
    const box = await frame.boundingBox();
    const outer = Math.round(box?.height ?? 0);
    const [inner, scrolled] = await view
      .locator("body")
      .evaluate(() => [document.documentElement.scrollHeight, scrollY]);
    const place = `${outer}:${Math.round(box?.y ?? 0)}:${await page.evaluate(() => Math.round(scrollY))}`;
    if (place === last && Math.abs(outer - (inner ?? 0)) < 60 && scrolled === 0) {
      return;
    }
    last = place;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("basic-host's frame did not settle");
}
