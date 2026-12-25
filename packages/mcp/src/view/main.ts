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
import { rowTitle } from "./list.ts";
import {
  clearSession,
  focusHere,
  mount,
  type Refs,
  renderClock,
  renderMessage,
  renderSession,
  SLOW_READ_MS,
  setRefresh,
} from "./render.ts";
import { renderList, renderListReading } from "./render-list.ts";
import { Views } from "./views.ts";
import { openingOf, outcomeOf, type ToolResultLike } from "./wire.ts";

/**
 * How often the ages, the freshness and the notice are redrawn, for the time that passes between
 * reads. Not more often: a text that changes loses the person's selection in it.
 */
const CLOCK_MS = 5_000;
/** How often the page looks whether a read has taken long, to say so on Refresh. It changes nothing else. */
const READING_MS = 1_000;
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

  const views = new Views({
    clock,
    callTool: async (name, callArgs) =>
      outcomeOf(await app.callServerTool({ name, arguments: callArgs })),
    onList: (state) => renderList(refs, state, clock.now()),
    onSession: (state) => {
      renderSession(refs, state, clock.now(), handlers);
      refs.back.hidden = !views.canLeave;
    },
  });

  /** Show a session, drawing into empty elements, and put the focus on its title when a person opened it. */
  const openFromList = (id: string) => {
    // The row's title is kept for a session that is deleted while it is open: its record is
    // gone then, and the list has already told the person what it was called.
    const title = rowTitle(views.listState, id);
    clearSession(refs);
    views.open(id, title);
    focusHere(refs.title, { preventScroll: false });
  };

  /** Back to the list, with the focus on the row that was opened. */
  const backToList = (id: string | undefined) => {
    views.leave();
    const row = id
      ? Array.from(refs.list.querySelectorAll<HTMLElement>("button.srow")).find(
          (b) => b.dataset.id === id,
        )
      : undefined;
    focusHere(row ?? refs.title);
  };
  let openedId: string | undefined;

  // The session's id is in the arguments of the call that opened the page, or in its result.
  // Until the result has come the page waits: a call with no session id has arguments that are
  // empty, and so are the arguments of a call whose arguments have not come yet. When the result
  // has none, the card lists the sessions. Nothing but the id is taken from the call (SV-20): the
  // list in the result is not drawn, it is read again.
  const decide = () => {
    const opening = openingOf(args, result);
    if (views.screen !== "none") {
      // The id came with the arguments, and the result after it: its title is kept for a deleted session.
      views.setTitle(opening.title ?? null);
      return;
    }
    if (opening.sessionId !== undefined) {
      views.pin(opening.sessionId, opening.title ?? null);
    } else if (result !== undefined) {
      views.showList();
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
    if (views.screen === "none") {
      renderMessage(refs, "Kiro session", "The call that opens this session did not finish.");
    }
  });
  app.addEventListener("hostcontextchanged", () => applyContext(app.getHostContext()));

  watchScreen(refs.logBox.closest("main") ?? document.body, (visible) => {
    onScreen = visible;
    views.setOnScreen(visible);
  });

  refs.refresh.addEventListener("click", () => views.refresh());
  refs.more.addEventListener("click", () => views.loadMore());
  refs.list.addEventListener("click", (e) => {
    const button = (e.target as Element | null)?.closest<HTMLElement>("button.srow");
    const id = button?.dataset.id;
    if (id) {
      openedId = id;
      openFromList(id);
    }
  });
  refs.back.addEventListener("click", () => backToList(openedId));

  const touch = () => {
    const now = clock.now();
    if (now - lastTouch >= TOUCH_MS) {
      lastTouch = now;
      views.touch();
    }
  };
  for (const type of ["pointerdown", "keydown", "wheel", "touchstart", "focusin"]) {
    document.addEventListener(type, touch, { passive: true, capture: true });
  }

  setInterval(() => {
    if (!onScreen) {
      return;
    }
    const session = views.sessionState;
    const list = views.listState;
    if (session) {
      renderClock(refs, session, clock.now());
    } else if (list) {
      renderList(refs, list, clock.now());
    }
  }, CLOCK_MS);

  setInterval(() => {
    if (!onScreen) {
      return;
    }
    const session = views.sessionState;
    const list = views.listState;
    if (session) {
      setRefresh(
        refs,
        session.readSince !== null && clock.now() - session.readSince >= SLOW_READ_MS,
      );
    } else if (list) {
      renderListReading(refs, list, clock.now());
    }
  }, READING_MS);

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
