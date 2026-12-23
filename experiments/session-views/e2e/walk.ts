/**
 * The whole walk in the basic-host example of modelcontextprotocol/ext-apps, against the real server
 * on the real SDK, step 8 as a reload. No tunnel, and real time: about four minutes a run.
 *
 *   BASIC_HOST_DIR=<a built examples/basic-host> node e2e/walk.ts [wide|phone]
 *
 * basic-host fetches from the browser, which needs CORS headers that Claude does not, so a small
 * proxy here adds them. It has no model either, so the script calls probe_report itself.
 */

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type FrameLocator, type Page } from "playwright";
import { createProbeHttp } from "../src/http.ts";
import { loadLatest, ResultFiles } from "../src/log.ts";
import { createProbeHandler } from "../src/mcp.ts";
import { buildReport } from "../src/report.ts";
import { RunStore } from "../src/runs.ts";

const HOST_DIR = process.env.BASIC_HOST_DIR;
if (!HOST_DIR) {
  throw new Error("BASIC_HOST_DIR is not set");
}
const which = process.argv[2] === "phone" ? "phone" : "wide";
const OUT = join(import.meta.dirname, "..", "evidence");
const SECRET = "walk";
const HOST_PORT = 18080;

const listen = (server: Server) =>
  new Promise<number>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)),
  );

const dir = mkdtempSync(join(tmpdir(), "probe-walk-"));
const files = new ResultFiles(new Date(), dir);
const runs = new RunStore({ now: () => new Date(), onChange: (s) => files.writeRuns(s) });
const viewPath = join(import.meta.dirname, "..", "dist", "view.html");
const probe = createProbeHttp({
  secret: SECRET,
  log: files,
  handler: createProbeHandler({
    runs,
    viewHtml: () => readFileSync(viewPath, "utf8"),
    onError: (m) => console.error("mcp:", m),
  }),
});
const probePort = await listen(probe);

const cors = createServer((req, res) => {
  const headers = {
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "*, mcp-protocol-version, mcp-method, mcp-name, content-type",
    "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  };
  if (req.method === "OPTIONS") {
    res.writeHead(204, headers).end();
    return;
  }
  const up = request(
    { host: "127.0.0.1", port: probePort, path: req.url, method: req.method, headers: req.headers },
    (r) => {
      res.writeHead(r.statusCode ?? 502, { ...r.headers, ...headers });
      r.pipe(res);
    },
  );
  up.on("error", () => res.destroy());
  res.on("close", () => up.destroy());
  req.pipe(up);
});
const corsPort = await listen(cors);
const address = `http://127.0.0.1:${corsPort}/mcp/${SECRET}`;

const host = spawn(join(HOST_DIR, "node_modules/.bin/tsx"), ["serve.ts"], {
  cwd: HOST_DIR,
  env: {
    ...process.env,
    HOST_PORT: String(HOST_PORT),
    // The page names the sandbox's address itself, so its port stays the default.
    SERVERS: JSON.stringify([address]),
  },
  stdio: "inherit",
});
const browser = await chromium.launch(
  process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {},
);

async function openHost(page: Page) {
  for (let i = 0; ; i++) {
    try {
      await page.goto(`http://localhost:${HOST_PORT}/index.html`);
      return;
    } catch (e) {
      if (i > 20) throw e;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

const viewOf = (page: Page): FrameLocator =>
  page.frameLocator("iframe").first().frameLocator("iframe");

try {
  mkdirSync(OUT, { recursive: true });
  const page = await browser.newPage({
    viewport: which === "phone" ? { width: 390, height: 844 } : { width: 1100, height: 800 },
  });
  page.on("pageerror", (e) => console.error("page:", e.message));
  await openHost(page);
  await page.locator("select").last().selectOption("probe_open");
  await page.getByRole("button", { name: /call tool/i }).click();

  let view = viewOf(page);
  const click = (name: string) =>
    view.getByRole("button", { name, exact: true }).click({ timeout: 120_000 });
  const heading = (re: RegExp) =>
    view.getByRole("heading", { name: re }).waitFor({ timeout: 120_000 });
  const shot = (name: string) =>
    page.screenshot({ path: join(OUT, `basic-host-${which}-${name}.png`) });

  await click(which === "phone" ? "Claude on iOS" : "Claude on the web");
  await heading(/Step 1 of 9/);
  await click("Start reading");
  await view.getByText(/probe_read 3 of 20/).waitFor();
  await shot("step1");
  await click("No");
  for (const [n, tool, answer] of [
    [2, "probe_write", "Every time"],
    [3, "probe_delete", "No"],
    [4, "probe_write_shared", "No"],
  ] as const) {
    await heading(new RegExp(`Step ${n} of 9`));
    for (const i of [1, 2]) {
      await click(`Press ${i} of 2: ${tool}`);
      await view.getByText(new RegExp(`${tool} ${i} of 2: done`)).waitFor();
    }
    if (n === 3) {
      await page.waitForTimeout(1_000); // the host animates the new height
      const cut = await view.locator("html").evaluate((h) => h.scrollHeight - h.clientHeight);
      if (cut > 1) throw new Error(`the card is cut off by ${cut} px`);
      await shot("step3");
    }
    await click(answer);
  }
  await heading(/Step 5 of 9/);
  await click("Start probe_task");
  await click("Next step");
  await heading(/Step 6 of 9/);
  await click("Start probe_write");
  await click("No"); // basic-host does not ask, so the report must say "Not measured"
  await heading(/Step 7 of 9/);
  await page.waitForTimeout(7_000);
  await page.evaluate(() => {
    document.body.style.paddingBottom = "4000px";
    window.scrollTo(0, 4000);
  });
  await page.waitForTimeout(12_000);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(4_000);
  await click("I am back: finish this step");
  await heading(/Step 8 of 9/);
  await click("Start probe_slow");
  await view.getByText("Leave the conversation now.").waitFor();
  await page.waitForTimeout(1_000);
  await page.reload();
  view = viewOf(page);
  await view.getByText(/opened again and went on at this step/).waitFor({ timeout: 60_000 });
  await click("Next step");
  await heading(/Step 9 of 9/);
  await click("Send the note");
  await click("Ask Claude to fill in the report");
  await view.getByText("The message was sent.").waitFor();
  await page.waitForTimeout(1_000);
  await shot("step9");
  const note = runs.snapshot().runs[0];
  // What a model would report if the host gave it structuredContent and the note, and nothing else.
  await fetch(address, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "probe_report",
        arguments: { words: [note?.words.openStructured, note?.noteWord] },
      },
    }),
  });
  await click("No");
  await heading(/Done/);
  await page.waitForTimeout(21_000); // probe_slow's answer
  const loaded = loadLatest(dir);
  console.log(loaded ? buildReport(loaded.snapshot, loaded.requests) : "no results");
} finally {
  await browser.close();
  host.kill("SIGTERM");
  for (const s of [cors, probe]) {
    s.closeAllConnections();
    s.close();
  }
  rmSync(dir, { recursive: true, force: true });
}
