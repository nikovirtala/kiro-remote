/**
 * The page's entry: connects to the host, takes the session's id from the call that
 * opened the page, and hands the rest to the follower and to render.ts.
 *
 * This file is the only one that knows the host's package. Everything the page
 * reads comes from tool calls through the host, and nothing from the network.
 */

import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import { Follower } from "./follower.ts";
import { mount, type Refs, renderClock, renderMessage, renderSession } from "./render.ts";
import { type Opening, openingOf, outcomeOf, type ToolResultLike } from "./wire.ts";

/** How often the freshness and the notice are redrawn, for the time that passes between reads. */
const CLOCK_MS = 5_000;
/** The least time between two touches that the follower hears of. */
const TOUCH_MS = 1_000;

const clock = {
  now: () => Date.now(),
  setTimeout: (fn: () => void, ms: number) => globalThis.setTimeout(fn, ms),
  clearTimeout: (h: unknown) => globalThis.clearTimeout(h as number),
};

function applyContext(ctx: McpUiHostContext | undefined): void {
  if (!ctx) {
    return;
  }
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
  }
  if (ctx.styles?.variables) {
    // The host's colours and font stacks. Its font files are not loaded: that would be a
    // request to somewhere else, which the page never makes.
    applyHostStyleVariables(ctx.styles.variables);
  }
  const inset = ctx.safeAreaInsets;
  if (inset) {
    const root = document.documentElement.style;
    root.setProperty("--safe-top", `${inset.top}px`);
    root.setProperty("--safe-right", `${inset.right}px`);
    root.setProperty("--safe-bottom", `${inset.bottom}px`);
    root.setProperty("--safe-left", `${inset.left}px`);
  }
}

/** Whether the card can be seen, from what the page can tell: where it is, and whether the tab is shown. */
function watchScreen(target: Element, changed: (onScreen: boolean) => void): void {
  let intersecting = true;
  const report = () => changed(intersecting && document.visibilityState !== "hidden");
  new IntersectionObserver((entries) => {
    const last = entries.at(-1);
    if (last) {
      intersecting = last.isIntersecting;
      report();
    }
  }).observe(target);
  document.addEventListener("visibilitychange", report);
}

async function main(): Promise<void> {
  const refs: Refs = mount(document);
  renderMessage(refs, "Kiro session", "Opening…");

  const app = new App({ name: "kiro-remote-sessions", version: "0.0.0" }, {});
  let args: Record<string, unknown> | undefined;
  let result: ToolResultLike | undefined;
  let follower: Follower | undefined;
  let onScreen = true;
  let lastTouch = 0;

  const handlers = {
    openLink(url: string) {
      if (app.getHostCapabilities()?.openLinks) {
        void app.openLink({ url }).catch(() => undefined);
      } else {
        window.open(url, "_blank", "noopener,noreferrer");
      }
    },
  };

  const follow = (opening: Opening & { sessionId: string }) => {
    follower = new Follower({
      sessionId: opening.sessionId,
      title: opening.title ?? null,
      clock,
      callTool: async (name, callArgs) =>
        outcomeOf(await app.callServerTool({ name, arguments: callArgs })),
      onState: (state) => renderSession(refs, state, clock.now(), handlers),
    });
    refs.refresh.hidden = false;
    follower.setOnScreen(onScreen);
    follower.start();
  };

  // The session's id is in the arguments of the call that opened the page, or in its result.
  // Until one has it the page waits, and when the result has none the page has nothing to follow.
  const decide = () => {
    if (follower) {
      // The id came with the arguments, and the result after it: its title is kept for a deleted session.
      follower.setTitle(openingOf(args, result).title ?? null);
      return;
    }
    const opening = openingOf(args, result);
    if (opening.sessionId !== undefined) {
      follow({ ...opening, sessionId: opening.sessionId });
    } else if (result !== undefined) {
      renderMessage(
        refs,
        "Kiro sessions",
        "This view follows one session. Ask for a session to see it here.",
      );
    }
  };

  app.addEventListener("toolinput", (p) => {
    args = p.arguments;
    decide();
  });
  app.addEventListener("toolresult", (p) => {
    result = p;
    decide();
  });
  app.addEventListener("toolcancelled", () => {
    if (!follower) {
      renderMessage(refs, "Kiro session", "The call that opens this session did not finish.");
    }
  });
  app.addEventListener("hostcontextchanged", () => applyContext(app.getHostContext()));

  watchScreen(refs.logBox.closest("main") ?? document.body, (visible) => {
    onScreen = visible;
    follower?.setOnScreen(visible);
  });

  refs.refresh.addEventListener("click", () => follower?.refresh());

  const touch = () => {
    const now = clock.now();
    if (now - lastTouch >= TOUCH_MS) {
      lastTouch = now;
      follower?.touch();
    }
  };
  for (const type of ["pointerdown", "keydown", "wheel", "touchstart", "focusin"]) {
    document.addEventListener(type, touch, { passive: true, capture: true });
  }

  setInterval(() => {
    if (follower && onScreen) {
      renderClock(refs, follower.state, clock.now());
    }
  }, CLOCK_MS);

  await app.connect();
  applyContext(app.getHostContext());
}

main().catch((err: unknown) => {
  const refs = mount(document);
  renderMessage(
    refs,
    "Kiro session",
    `The page could not start: ${err instanceof Error ? err.message : String(err)}`,
  );
});
