/**
 * A host for the session card in a browser, for the tests of the card (docs/testing.md).
 *
 * A test asks for the script that stands between the card and the host only when it is about a
 * host that behaves in a certain way (one that takes messages or notes, refuses, never answers,
 * lacks a capability or gives the card a frame of another size), and every other test runs in the
 * plain host, the Inspector as it is published (`plain: true`). That keeps the script small, and the card is tested in a host that
 * others keep up with MCP Apps rather than against our own idea of a host.
 *
 * `startCardHost(serverUrl)` starts the host once for a file, `host.newCard(options)` makes a
 * browser context for one card, and `card.open(args)` opens the card of `kiro_show_sessions` for
 * those arguments and hands back the card's frame. The card then talks to the host as it would in
 * a client with MCP Apps, and the test reads what the host was handed: `card.messages()` (the
 * `ui/message` requests) and `card.contexts()` (the `ui/update-model-context` requests).
 *
 * A host that does something else is one switch away, and a test turns it on for one card:
 *
 * - `lacks: ["message"]` is a host that does not declare that capability (so the card offers none),
 * - `refuses: ["message"]` answers such a request with an error, as a host whose person says no,
 * - `neverAnswers: ["message"]` never answers such a request, as a host whose person never decides,
 * - `sendsNoInput: true` hands the card the result of its opening call and not the arguments.
 *
 * `card.refuse(...)` and `card.neverAnswer(...)` change the last two while the card is open.
 *
 * Nothing in this file's interface says what runs the host: a test file moves to another host by
 * changing its import. Today it is the web client of the MCP Inspector
 * (`@modelcontextprotocol/inspector`, a dependency of this package), started on ports that the
 * system picks, with a token made for the run and a storage folder that is removed afterwards.
 *
 * What the Inspector's host does and does not do, found by trying it (docs/testing.md):
 *
 * - It answers `ui/message` and shows it, and it does not declare `message`.
 * - It answers `ui/update-model-context` with "method not found", and does not declare it.
 * - It declares no safe area, and keeps the card in a frame of its own size that does not follow
 *   the card: a column of 332 by 550 pixels (`display: "inline"`, in a window of 1100 by 800), or
 *   1008 by 750 full screen (the default; the host context then says `displayMode: "fullscreen"`).
 *   The card scrolls inside it.
 *
 * A script that the page runs before anything else (`standBetween`) stands between the card and
 * the host. In the page that holds the host it reads every request the host receives, answers the
 * model context where the Inspector does not, and answers or swallows a request when a switch says
 * so. In the card's frame it adds the two capabilities to the host's answer to `ui/initialize` (or
 * leaves one out). The Inspector is not patched.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { browserReason } from "@nikovirtala/kiro-remote-core/suites";
import {
  type Browser,
  type BrowserContext,
  chromium,
  type FrameLocator,
  type Page,
} from "playwright";
import { REOPENING } from "./reopening.ts";

/** What a host may take from the card, and so what a switch may name. */
export type HostRequest = "message" | "updateModelContext";
export type Era = "modern" | "legacy";

export interface CardOptions {
  /**
   * The host as it is published, with nothing of ours between it and the card: it declares no
   * `message`, takes no note for the model and keeps its frame at its own size. What the host
   * received is then not recorded (`received()` throws); `sentByCard()` reads what the card sent.
   */
  plain?: boolean;
  /** How the host shows the card: in its column (332 pixels wide, in a window of 1100 by 800) or full screen (the default). */
  display?: "inline" | "fullscreen";
  /** The card's width and height in pixels. Default: what the host gives it. Not for a plain host. */
  width?: number;
  height?: number;
  dark?: boolean;
  /** The person asks the system for less motion (`prefers-reduced-motion: reduce`). */
  reduced?: boolean;
  touch?: boolean;
  /** Requests the host does not declare. */
  lacks?: HostRequest[];
  /** Requests the host answers with an error. */
  refuses?: HostRequest[];
  /** Requests the host never answers. */
  neverAnswers?: HostRequest[];
  /**
   * The host hands the card the result of the call that opened it and not its arguments
   * (`ui/notifications/tool-input` never reaches the card), as the Inspector does when it opens an
   * app from an address with `autoOpen`.
   */
  sendsNoInput?: boolean;
  /**
   * What the host says of the surface in its context (`ui/initialize`), over what the Inspector says:
   * `displayMode` (the Inspector says "fullscreen" when it is maximized), `availableDisplayModes`, and
   * `containerDimensions` (a container of its own size, `{ width, height }`, as the side pane of
   * Antigravity). The frame's own size is `width` and `height` above. Not for a plain host.
   */
  displayMode?: DisplayMode;
  availableDisplayModes?: DisplayMode[];
  containerDimensions?: { width: number; height: number };
  /**
   * How the host answers `ui/request-display-mode`: "accepts" (the default: it grants a mode in
   * `availableDisplayModes`, answers with it and tells the card in a host context change), "refuses"
   * (it answers with the mode the card is in) or "fails" (it answers with an error). It takes
   * effect when `availableDisplayModes` or `displayMode` is given; the Inspector answers otherwise.
   */
  displayAnswer?: DisplayAnswer;
  /** The time the host takes to answer `ui/request-display-mode`, so that a test can press twice meanwhile. */
  displayDelayMs?: number;
}

export type DisplayMode = "inline" | "fullscreen" | "pip";
export type DisplayAnswer = "accepts" | "refuses" | "fails";

/** A `ui/message` request, as the host received it. */
export interface HostMessage {
  role: string;
  content: Array<{ type: string; text: string }>;
}
/** A `ui/update-model-context` request, as the host received it. */
export interface HostContext {
  content?: Array<{ type: string; text: string }>;
  structuredContent?: unknown;
}

export interface Rpc {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
}

const INSPECTOR = "@modelcontextprotocol/inspector";
/** How many times `card.open` loads the page when the host hands the card neither input nor result. */
const OPENINGS = 3;
/** How long, once the card is ready, the host has to send its input or result: it sends the input at once. */
const HANDED_WITHIN_MS = 3_000;
const requireHere = createRequire(import.meta.url);

/** The Inspector's launcher, or undefined where the package is not installed. */
function launcher(): string | undefined {
  try {
    const pkg = requireHere.resolve(`${INSPECTOR}/package.json`);
    const file = join(dirname(pkg), "clients", "launcher", "build", "index.js");
    return existsSync(file) ? file : undefined;
  } catch {
    return undefined;
  }
}

/** Whether Playwright has a Chromium to start. */
function browserAvailable(): boolean {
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
export function whyNotHere(): string | undefined {
  if (launcher() === undefined) {
    return browserReason(`${INSPECTOR} is not installed (pnpm install)`);
  }
  if (!browserAvailable()) {
    return browserReason(
      "Playwright has no Chromium (pnpm --filter @nikovirtala/kiro-remote-mcp exec playwright install chromium)",
    );
  }
  return undefined;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

/**
 * The script that stands between the card and the host. It runs in every frame of the page, before
 * the page's own scripts, and acts in the two that matter: the page that holds the host (to read,
 * answer and swallow what the card sends) and the card's frame (to change what the host declares).
 * It must not use anything outside its own body: Playwright sends its source to the page.
 */
function standBetween(setup: {
  declare: Record<string, unknown>;
  lacks: string[];
  refuses: string[];
  neverAnswers: string[];
  sendsNoInput: boolean;
  /** What the host says of the surface; `hosted` is true when the host answers display mode requests itself. */
  context: Record<string, unknown>;
  hosted: boolean;
  mode: string;
  answer: string;
  delayMs: number;
}): void {
  /** A key on a change of context that this script sent, so that the card's frame passes it on. */
  const MARK = "__kiroCardHost";
  const KEYS: Record<string, string> = {
    "ui/message": "message",
    "ui/update-model-context": "updateModelContext",
  };
  if (window === window.top) {
    const state = {
      received: [] as unknown[],
      refuses: [...setup.refuses],
      neverAnswers: [...setup.neverAnswers],
      mode: setup.mode,
      answer: setup.answer,
    };
    Object.assign(window, { __cardHost: state });
    window.addEventListener(
      "message",
      (event) => {
        const rpc = event.data as { jsonrpc?: string; id?: unknown; method?: string } | null;
        if (rpc?.jsonrpc !== "2.0" || event.source === window || !event.source) {
          return;
        }
        state.received.push(JSON.parse(JSON.stringify(rpc)));
        if (
          setup.hosted &&
          rpc.method === "ui/request-display-mode" &&
          rpc.id !== undefined &&
          event.source
        ) {
          event.stopImmediatePropagation();
          const asked = (rpc as { params?: { mode?: string } }).params?.mode ?? "inline";
          const source = event.source as Window;
          const origin = event.origin;
          const available = (setup.context.availableDisplayModes as string[] | undefined) ?? [];
          window.setTimeout(() => {
            const send = (body: Record<string, unknown>) =>
              source.postMessage({ jsonrpc: "2.0", ...body }, origin);
            if (state.answer === "fails") {
              send({ id: rpc.id, error: { code: -32000, message: "no" } });
              return;
            }
            if (state.answer === "accepts" && available.includes(asked) && asked !== state.mode) {
              state.mode = asked;
              send({ id: rpc.id, result: { mode: asked } });
              send({
                method: "ui/notifications/host-context-changed",
                params: { displayMode: asked, [MARK]: true },
              });
              return;
            }
            send({ id: rpc.id, result: { mode: state.mode } });
          }, setup.delayMs);
          return;
        }
        const key = rpc.method === undefined ? undefined : KEYS[rpc.method];
        if (key === undefined || rpc.id === undefined) {
          return;
        }
        const reply = (body: Record<string, unknown>) =>
          (event.source as Window).postMessage(
            { jsonrpc: "2.0", id: rpc.id, ...body },
            event.origin,
          );
        if (state.neverAnswers.includes(key)) {
          event.stopImmediatePropagation();
        } else if (state.refuses.includes(key)) {
          event.stopImmediatePropagation();
          reply({ error: { code: -32000, message: "refused" } });
        } else if (key === "updateModelContext") {
          // The Inspector has no handler for this request. A host that takes it says so with an empty result.
          event.stopImmediatePropagation();
          reply({ result: {} });
        }
      },
      true,
    );
  } else if (location.protocol === "about:") {
    /**
     * The surface in a context (the host's answer to `ui/initialize`, or a change of it): the
     * test's own where it gives one. Where it gives none, the card is inline in a frame that follows
     * it, as in Claude's conversation: the Inspector's Maximize says "fullscreen" and its column a
     * fixed height, and the tests use them only to get a frame of a size.
     */
    const surface = (ctx: Record<string, unknown>, change = false) => {
      const own = setup.context as Record<string, unknown>;
      for (const key of ["displayMode", "availableDisplayModes", "containerDimensions"]) {
        if (change) {
          delete ctx[key];
        } else if (own[key] !== undefined) {
          ctx[key] = own[key];
        } else if (key === "displayMode") {
          ctx[key] = "inline";
        } else {
          delete ctx[key];
        }
      }
    };
    window.addEventListener(
      "message",
      (event) => {
        if (
          setup.sendsNoInput &&
          (event.data as { method?: string } | null)?.method === "ui/notifications/tool-input"
        ) {
          event.stopImmediatePropagation();
          return;
        }
        // A change of the host's context that the Inspector sends (its Maximize, its frame's size)
        // says what the test's host says instead; one that says nothing else is not passed on.
        const changed = event.data as {
          method?: string;
          params?: Record<string, unknown>;
        } | null;
        if (
          changed?.method === "ui/notifications/host-context-changed" &&
          changed.params &&
          event.source !== window
        ) {
          const fromScript = (changed.params as { [MARK]?: unknown })[MARK] === true;
          if (fromScript) {
            delete (changed.params as { [MARK]?: unknown })[MARK];
          } else {
            surface(changed.params, true);
            if (Object.keys(changed.params).length === 0) {
              event.stopImmediatePropagation();
              return;
            }
          }
        }
        const answered = (
          event.data as {
            result?: {
              hostCapabilities?: Record<string, unknown>;
              hostContext?: Record<string, unknown>;
            };
          } | null
        )?.result;
        const caps = answered?.hostCapabilities;
        if (!caps) {
          return;
        }
        // What the host says of the surface, over what the Inspector says.
        if (answered.hostContext) {
          surface(answered.hostContext);
        }
        for (const [name, value] of Object.entries(setup.declare)) {
          if (!setup.lacks.includes(name)) {
            caps[name] = value;
          }
        }
        for (const name of setup.lacks) {
          delete caps[name];
        }
        // What the card was told, for `card.declared()`, under a key that the card never reads.
        Object.defineProperty(window, Symbol.for("kiro-card-host.declared"), {
          value: JSON.parse(JSON.stringify(caps)),
          configurable: true,
        });
      },
      true,
    );
  }
}

export class Card {
  private connectedIn: Era | undefined;
  private readonly sent: Rpc[] = [];
  /** What the host sent the card about its opening call (`ui/notifications/tool-input` and `tool-result`). */
  private handed: string[] = [];
  /** How many times the page was loaded to open the card: more than one when the host lost the opening call. */
  openings = 0;

  constructor(
    readonly page: Page,
    readonly context: BrowserContext,
    private readonly host: CardHost,
    private readonly options: CardOptions,
  ) {
    // The host's own transport (the Inspector's bundle) logs what it sends the card, as the card's does:
    // this is how `open` knows that the host handed the card its opening call. Reading changes nothing.
    page.on("console", (message) => {
      const text = message.text();
      if (text.startsWith("Sending message") && message.location().url !== "about:srcdoc") {
        const method = /\bmethod: (ui\/notifications\/tool-(?:input|result))\b/.exec(text)?.[1];
        if (method !== undefined) {
          this.handed.push(method);
        }
      }
    });
    // The card's own transport (ext-apps) logs each message it sends: reading the log changes nothing.
    page.on("console", (message) => {
      if (
        message.text().startsWith("Sending message") &&
        message.location().url === "about:srcdoc"
      ) {
        const arg = message.args()[1];
        void arg
          ?.jsonValue()
          .then((rpc: Rpc) => this.sent.push(rpc))
          .catch(() => undefined);
      }
    });
  }

  /** The messages that the card sent towards the host, in order, from the card's own log. */
  sentByCard(): Rpc[] {
    return [...this.sent];
  }

  /** The card's own frame, inside the host's. */
  get view(): FrameLocator {
    return this.page.frameLocator("iframe").first().frameLocator("iframe");
  }

  /**
   * Open the card of `tool` for `args`, and wait until the host says that it is ready and has handed
   * the card its opening call.
   *
   * The Inspector's `autoOpen` can lose that call (docs/testing.md, issue 2apy2xbw): its function that opens an app
   * waits one microtask and then sends the input and the result to a renderer that React has not
   * mounted yet, and they are dropped without a word. The page is therefore loaded with the app
   * selected and its form filled in, and the button "Open App" is pressed, which is the Inspector's
   * own way: the renderer is mounted by the same click that calls the function. Should the host still
   * hand the card neither `tool-input` nor `tool-result` (read from the host's own log, never from
   * what the card shows, so that a card that is at fault still fails), the page is loaded again, up to
   * `OPENINGS` times in all, with a line in the log each time.
   */
  async open(args: Record<string, unknown>, tool = "kiro_show_sessions"): Promise<FrameLocator> {
    const page = this.page;
    // How the host's connection began: `server/discover` in 2026-07-28, `initialize` before it.
    page.on("request", (request) => {
      const body = request.postData() ?? "";
      if (this.connectedIn === undefined && request.url().includes("/api/mcp/")) {
        if (body.includes('"server/discover"')) {
          this.connectedIn = "modern";
        } else if (body.includes('"method":"initialize"')) {
          this.connectedIn = "legacy";
        }
      }
    });
    const form = page.locator('[data-testid="apps-form"]');
    for (let attempt = 1; ; attempt++) {
      this.handed = [];
      this.openings++;
      if (this.openings > 1) {
        await this.host.sayReopening(tool, args);
      }
      await page.goto(this.host.linkTo(tool, args));
      await page.locator('[data-testid="open-app"]:not([disabled])').waitFor({ timeout: 30_000 });
      // Pressed from the page and not with the mouse, as the button of "Maximize" below.
      await page.locator('[data-testid="open-app"]').evaluate((b) => (b as HTMLElement).click());
      await form.and(page.locator("[data-app-status=ready], [data-app-status=error]")).waitFor({
        timeout: 30_000,
      });
      if ((await form.getAttribute("data-app-status")) === "error") {
        break;
      }
      // The host sends the input as soon as the card is ready, and the result when the call returns.
      const until = Date.now() + HANDED_WITHIN_MS;
      while (this.handed.length === 0 && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 50));
      }
      if (this.handed.length > 0) {
        break;
      }
      if (attempt >= OPENINGS) {
        throw new Error(
          `The MCP Inspector's web client (${INSPECTOR}) did not hand the card its opening call ` +
            `(ui/notifications/tool-input or tool-result) in ${OPENINGS} openings of ${tool}: ` +
            "the fault is the host's, not the card's (docs/testing.md, the card host; issue 2apy2xbw)",
        );
      }
      console.warn(
        `card-host: the Inspector handed the card no tool-input and no tool-result (opening ${attempt} of ${OPENINGS}, ${tool}); opening the page again`,
      );
    }
    if ((await form.getAttribute("data-app-status")) === "error") {
      throw new Error(
        `The host could not show the card: ${await form.getAttribute("data-app-error")}`,
      );
    }
    if (this.connectedIn !== this.host.era) {
      throw new Error(
        `The host connected in the ${this.connectedIn} era, and the test asked for ${this.host.era}`,
      );
    }
    if (this.options.display !== "inline") {
      // Pressed from the page and not with the mouse: a mouse on the button opens its tooltip, which
      // turns off pointer events on the whole page, the card's frame included, until it leaves.
      await page
        .getByRole("button", { name: "Maximize" })
        .evaluate((b) => (b as HTMLElement).click());
    }
    const wide = this.options.display !== "inline";
    await page.waitForFunction((wide) => {
      const frame = document.querySelector("iframe");
      return (
        frame !== null &&
        (!wide || frame.getBoundingClientRect().width > 700) &&
        getComputedStyle(frame).pointerEvents !== "none"
      );
    }, wide);
    await page
      .locator("iframe")
      .first()
      .evaluate((el) => el.setAttribute("data-card-frame", ""));
    const { width, height } = this.options;
    if (width !== undefined || height !== undefined) {
      await page.addStyleTag({
        content: `iframe[data-card-frame] {${width ? ` width: ${width}px !important;` : ""}${height ? ` height: ${height}px !important;` : ""} }`,
      });
    }
    return this.view;
  }

  /**
   * Wait until the card has held still: its frame stays in one place and at one size, and the
   * card's own document keeps its height, width and scroll, for three looks 100 ms apart.
   */
  async settled(): Promise<void> {
    const frame = this.page.locator("iframe").first();
    const card = this.view.locator("html");
    let last = "";
    let same = 0;
    for (let i = 0; i < 100 && same < 3; i++) {
      const box = await frame.boundingBox();
      const inside = await card
        .evaluate(() => [
          document.documentElement.scrollHeight,
          document.documentElement.scrollWidth,
          Math.round(scrollY),
        ])
        .catch(() => null);
      const place = JSON.stringify([box, inside]);
      same = place === last && inside !== null ? same + 1 : 0;
      last = place;
      await new Promise((r) => setTimeout(r, 100));
    }
    if (same < 3) {
      throw new Error("the card did not hold still");
    }
  }

  /** Every request and notification that the host received from the card, in order. */
  async received(): Promise<Rpc[]> {
    const received = await this.page.evaluate(
      () => (window as never as { __cardHost?: { received: Rpc[] } }).__cardHost?.received,
    );
    if (received === undefined) {
      // A host that was not listening received nothing, and "nothing was sent" would then pass.
      throw new Error(
        this.options.plain
          ? "a plain host records nothing: read card.sentByCard()"
          : "the host's page has no record of what it received: the script is not there",
      );
    }
    return received;
  }

  /**
   * The capabilities that the host declared to the card in its answer to `ui/initialize`, as the
   * card received them. It throws before that answer has come, so that a test of a host without a
   * capability shows that the host was asked.
   */
  async declared(): Promise<Record<string, unknown>> {
    const declared = await this.view
      .locator("html")
      .evaluate(
        () =>
          (window as never as Record<symbol, Record<string, unknown> | undefined>)[
            Symbol.for("kiro-card-host.declared")
          ],
      );
    if (declared === undefined) {
      throw new Error("the card has not been answered its ui/initialize");
    }
    return declared;
  }
  /** The `ui/message` requests that the host received, as they arrived. */
  async messages(): Promise<HostMessage[]> {
    return (await this.received())
      .filter((r) => r.method === "ui/message")
      .map((r) => r.params as unknown as HostMessage);
  }
  /** The `ui/update-model-context` requests that the host received, as they arrived. */
  async contexts(): Promise<HostContext[]> {
    return (await this.received())
      .filter((r) => r.method === "ui/update-model-context")
      .map((r) => r.params as unknown as HostContext);
  }

  /** From now on the host answers these requests with an error (an empty list: it answers them). */
  async refuse(requests: HostRequest[]): Promise<void> {
    await this.page.evaluate((list) => {
      (window as never as { __cardHost: { refuses: string[] } }).__cardHost.refuses = list;
    }, requests);
  }
  /** The `ui/request-display-mode` requests that the host received, as the modes they asked for. */
  async displayRequests(): Promise<string[]> {
    return (await this.received())
      .filter((r) => r.method === "ui/request-display-mode")
      .map((r) => String((r.params as { mode?: unknown }).mode));
  }
  /** From now on the host answers `ui/request-display-mode` this way. */
  async answerDisplayMode(answer: DisplayAnswer): Promise<void> {
    await this.page.evaluate((a) => {
      (window as never as { __cardHost: { answer: string } }).__cardHost.answer = a;
    }, answer);
  }
  /** From now on the host never answers these requests (an empty list: it answers them). */
  async neverAnswer(requests: HostRequest[]): Promise<void> {
    await this.page.evaluate((list) => {
      (window as never as { __cardHost: { neverAnswers: string[] } }).__cardHost.neverAnswers =
        list;
    }, requests);
  }
}

export class CardHost {
  constructor(
    private readonly base: string,
    private readonly token: string,
    private readonly serverUrl: string,
    readonly era: Era,
    private readonly browser: Browser,
    private readonly stopAll: () => Promise<void>,
  ) {}

  /** The address that selects the card of `tool` with `args` filled in; `card.open` presses the button that opens it. */
  linkTo(tool: string, args: Record<string, unknown>): string {
    const query = new URLSearchParams({
      serverUrl: this.serverUrl,
      transport: "http",
      autoConnect: this.token,
      openApp: tool,
      appArgs: Buffer.from(JSON.stringify(args)).toString("base64url"),
    });
    return `${this.base}/?${query}`;
  }

  /**
   * Tell the servers of this folder that the next call of `tool` with `args` is the one of a page
   * that is loaded again, so that they keep it out of `calls` (`reopened` has it). A server that
   * does not know the message answers with an error, which is no matter.
   */
  async sayReopening(tool: string, args: Record<string, unknown>): Promise<void> {
    await fetch(this.serverUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: REOPENING, params: { tool, args } }),
    }).catch(() => undefined);
  }

  /** A browser context for one card, with the switches of `options`. Open the card with `card.open`. */
  async newCard(options: CardOptions = {}): Promise<Card> {
    if (
      options.plain &&
      (options.width !== undefined ||
        options.height !== undefined ||
        options.lacks ||
        options.refuses ||
        options.neverAnswers ||
        options.sendsNoInput ||
        options.displayMode ||
        options.availableDisplayModes ||
        options.containerDimensions ||
        options.displayAnswer ||
        options.displayDelayMs)
    ) {
      throw new Error("a plain host keeps its own frame and has no switches");
    }
    const context = await this.browser.newContext({
      // The Inspector's column is 332 pixels wide in a window of 1100; full screen takes most of 1600.
      viewport:
        options.display === "inline"
          ? { width: 1100, height: 800 }
          : { width: 1600, height: Math.max(1000, (options.height ?? 0) + 300) },
      colorScheme: options.dark ? "dark" : "light",
      reducedMotion: options.reduced ? "reduce" : "no-preference",
      hasTouch: options.touch === true,
    });
    if (!options.plain) {
      await context.addInitScript(standBetween, {
        declare: { message: { text: {} }, updateModelContext: { text: {} } },
        lacks: options.lacks ?? [],
        refuses: options.refuses ?? [],
        neverAnswers: options.neverAnswers ?? [],
        sendsNoInput: options.sendsNoInput === true,
        context: {
          ...(options.displayMode ? { displayMode: options.displayMode } : {}),
          ...(options.availableDisplayModes
            ? { availableDisplayModes: options.availableDisplayModes }
            : {}),
          ...(options.containerDimensions
            ? { containerDimensions: options.containerDimensions }
            : {}),
        },
        hosted: options.displayMode !== undefined || options.availableDisplayModes !== undefined,
        mode: options.displayMode ?? "inline",
        answer: options.displayAnswer ?? "accepts",
        delayMs: options.displayDelayMs ?? 0,
      });
    }
    return new Card(await context.newPage(), context, this, options);
  }

  stop(): Promise<void> {
    return this.stopAll();
  }
}

/**
 * Start the host for one file: the Inspector's web client with a browser, for a server at
 * `serverUrl`, which speaks the `era` that the test asks for (default: 2026-07-28).
 */
export async function startCardHost(serverUrl: string, era: Era = "modern"): Promise<CardHost> {
  const entry = launcher();
  if (!entry) {
    throw new Error(`${INSPECTOR} is not installed`);
  }
  // Everything the Inspector writes goes into this folder: its catalog, its storage and its home.
  const home = mkdtempSync(join(tmpdir(), "kiro-card-host-"));
  // The Inspector opens a server by the id `deep-link` when it is given one in an address, and
  // reads its era from the catalog under that id: the address cannot say it.
  const catalog = join(home, "servers.json");
  writeFileSync(
    catalog,
    JSON.stringify({
      mcpServers: { "deep-link": { type: "streamable-http", url: serverUrl, protocolEra: era } },
    }),
  );
  const token = randomBytes(24).toString("hex");
  const port = await freePort();
  let log = "";
  const child: ChildProcess = spawn(process.execPath, [entry, "--web", "--config", catalog], {
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      HOST: "127.0.0.1",
      CLIENT_PORT: String(port),
      MCP_SANDBOX_PORT: "0",
      MCP_APP_ORIGIN_PORT: "0",
      MCP_AUTO_OPEN_ENABLED: "false",
      MCP_INSPECTOR_API_TOKEN: token,
      MCP_STORAGE_DIR: join(home, "storage"),
      MCP_INSPECTOR_SECRET_STORE: "memory",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (d: Buffer) => {
    log += d;
  });
  child.stderr?.on("data", (d: Buffer) => {
    log += d;
  });
  let exited = false;
  child.once("exit", () => {
    exited = true;
  });
  const stopInspector = async () => {
    if (!exited) {
      const done = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      child.kill();
      await done;
    }
    rmSync(home, { recursive: true, force: true });
  };
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`${base}/healthz`)).ok) {
        break;
      }
    } catch {
      // not up yet
    }
    if (exited || i > 150) {
      await stopInspector();
      throw new Error(`The Inspector did not start: ${log.slice(-500)}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  let browser: Browser;
  try {
    browser = await chromium.launch();
  } catch (err) {
    await stopInspector();
    throw err;
  }
  return new CardHost(base, token, serverUrl, era, browser, async () => {
    await browser.close().catch(() => undefined);
    await stopInspector();
  });
}
