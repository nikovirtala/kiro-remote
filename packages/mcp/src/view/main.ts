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
import { parsePr, pullForm } from "./actions/index.ts";
import { DISCUSS_WORDS, Discuss } from "./discuss.ts";
import { rowTitle } from "./list.ts";
import { NoteSender } from "./note.ts";
import {
  clearConfirm,
  clearSession,
  EXPAND_MS,
  enterSends,
  fillHeight,
  fitTitle,
  flashConfirm,
  focusHere,
  growBox,
  mount,
  type Refs,
  renderClock,
  renderCompose,
  renderMessage,
  renderSession,
  renderSurface,
  SLOW_READ_MS,
  setRefresh,
} from "./render.ts";
import { renderList, renderListReading } from "./render-list.ts";
import { renderPullForm } from "./render-pulls.ts";
import { type Mode, surfaceOf } from "./surface.ts";
import { Views } from "./views.ts";
import { openingOf, outcomeOf, type ToolResultLike } from "./wire.ts";

/**
 * How often the ages, the freshness and the notice are redrawn, for the time that passes between
 * reads. Not more often: a text that changes loses the person's selection in it.
 */
const CLOCK_MS = 5_000;
/** How often the page looks whether a read has taken long, to say so on Refresh. It changes nothing else. */
const READING_MS = 1_000;
/** How long the card's height must stay the same before Delete now takes a pointer press. */
const DELETE_STILL_MS = 700;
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

/**
 * Copy a text for the person. The host's frame may not allow the clipboard, and then the text is
 * selected where it is, so that the person can copy it themselves. The button and the screen
 * reader say which of the two happened.
 */
async function copyText(
  refs: Refs,
  text: string,
  source: HTMLElement,
  button: HTMLButtonElement,
): Promise<void> {
  // The words are in a label of their own where the button has one (Copy under the box, which
  // keeps the room of Send's longest label), and are the button's text elsewhere.
  const shown = button.querySelector<HTMLElement>(".send-label") ?? button;
  // The label is remembered once: a second click while it says "Copied" must not keep that word.
  if (button.dataset.label === undefined) {
    button.dataset.label = shown.textContent ?? "";
  }
  const label = button.dataset.label;
  const said = (words: string, now: string) => {
    refs.announce.textContent = "";
    refs.announce.textContent = words;
    clearConfirm(button);
    shown.textContent = now;
    // A check beside "Copied" where the button has a label of its own to keep its box; not for "Selected".
    if (now === "Copied" && shown !== button) {
      flashConfirm(button, true);
    }
    globalThis.clearTimeout(Number(button.dataset.timer));
    button.dataset.timer = String(
      globalThis.setTimeout(() => {
        shown.textContent = label;
      }, 2_000),
    );
  };
  try {
    await navigator.clipboard.writeText(text);
    said("Copied.", "Copied");
    return;
  } catch {
    // Not allowed here: select the text instead.
  }
  if (source instanceof HTMLTextAreaElement) {
    source.select();
  } else {
    const range = document.createRange();
    range.selectNodeContents(source);
    const selection = document.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }
  let copied = false;
  try {
    copied = document.execCommand("copy");
  } catch {
    // The text stays selected.
  }
  if (copied) {
    said("Copied.", "Copied");
  } else {
    said("The text is selected. Copy it with your keyboard.", "Selected");
  }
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

  // The note for the model (task 2.3). A host that does not declare it is never sent one.
  const notes = new NoteSender({
    available: () => app.getHostCapabilities()?.updateModelContext !== undefined,
    send: (text) => app.updateModelContext({ content: [{ type: "text", text }] }),
  });

  const views = new Views({
    clock,
    callTool: async (name, callArgs) =>
      outcomeOf(await app.callServerTool({ name, arguments: callArgs })),
    // A call for an action of the person's may wait for them to approve it in the host, so it gets
    // more time than the host's own limit of a minute (design section 5.5, "When the answer is lost").
    callAction: async (name, callArgs, timeout) =>
      outcomeOf(await app.callServerTool({ name, arguments: callArgs }, { timeout })),
    // Where an accepted action is known: the note for the model is sent from here, for every kind
    // of action, and its words are in `actions/words.ts`.
    onAccepted: (click, state) => {
      notes.accepted(click, state);
      // A queued or sent follow-up: a check in Send's own box for a moment.
      if (click.action === "send") {
        flashConfirm(refs.composeSend, false);
      }
    },
    onChanged: (state) => notes.changed(state),
    onList: (state) => renderList(refs, state, clock.now()),
    onSession: (state) => {
      renderSession(refs, state, clock.now(), handlers);
      refs.back.hidden = !views.canLeave;
    },
  });

  /** Draw the session on screen again, for a change that no read made. */
  const redraw = () => {
    const state = views.sessionState;
    if (state) {
      renderSession(refs, state, clock.now(), handlers);
    }
  };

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
  // Where the host shows the card (surface.ts). `granted` is the mode that an answer to our own
  // request named, kept until the host's context says a mode itself: a host may answer the request
  // and send no change.
  let granted: Mode | undefined;
  let shownMode: Mode | undefined;
  let expanding: number | undefined;
  /** The mode a press of the toggle asked for, until the host's answer is drawn. */
  let asked: Mode | undefined;
  /** The host's context, with the mode that the host's answer named while its context does not say one. */
  const context = (): McpUiHostContext | undefined => {
    const ctx = app.getHostContext();
    return ctx && granted ? { ...ctx, displayMode: granted } : ctx;
  };
  const applySurface = () => {
    applyContext(app.getHostContext());
    const ctx = context();
    if (!ctx) {
      return;
    }
    const shown = ctx.displayMode;
    const surface = surfaceOf(ctx);
    renderSurface(refs, surface);
    fillHeight(refs);
    // Entering full screen after a press of the toggle is shown once, by the one-shot motion of
    // style.css. A host that shows the card full screen by itself (as it opens) gets no motion.
    if (surface.fullscreen && shownMode !== "fullscreen" && asked === "fullscreen") {
      refs.card.classList.add("expanding");
      clock.clearTimeout(expanding);
      expanding = clock.setTimeout(
        () => refs.card.classList.remove("expanding"),
        EXPAND_MS,
      ) as never;
    }
    shownMode = shown ?? shownMode;
  };
  app.addEventListener("hostcontextchanged", (changed) => {
    if (changed.displayMode !== undefined) {
      granted = undefined;
    }
    applySurface();
  });
  // Full screen and back. One request at a time: a double click, a double tap and a key that is
  // held send one. A host that refuses or fails leaves the card where it is, and nothing is said.
  let requesting = false;
  refs.fullscreen.addEventListener("keydown", (e) => {
    if (e.repeat && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
    }
  });
  refs.fullscreen.addEventListener("click", () => {
    const want = surfaceOf(context()).toggle;
    if (requesting || want === null) {
      return;
    }
    requesting = true;
    asked = want;
    app
      .requestDisplayMode({ mode: want })
      .then((answer) => {
        granted = answer.mode;
        applySurface();
      })
      .catch(() => undefined)
      .finally(() => {
        requesting = false;
        asked = undefined;
      });
  });

  watchScreen(refs.logBox.closest("main") ?? document.body, (visible) => {
    onScreen = visible;
    views.setOnScreen(visible);
    // The ring of a running session's orb stops while the card cannot be seen.
    refs.card.classList.toggle("off-screen", !visible);
  });

  /** Send what is in the box. The rules decide whether it goes: an empty text, or a click that is still out, sends nothing. */
  const sendNow = () => {
    const follower = views.follower;
    if (!follower) {
      return;
    }
    // The person has sent something: show it, even if they had scrolled up.
    refs.stick = true;
    clearConfirm(refs.composeSend);
    if (follower.send(refs.composeText.value)) {
      refs.discarded = false;
      refs.composeText.value = "";
      growBox(refs.composeText);
    }
    renderCompose(refs, follower.state);
  };
  refs.composeSend.addEventListener("click", sendNow);
  refs.composeText.addEventListener("input", () => {
    clearConfirm(refs.composeSend);
    growBox(refs.composeText);
    const state = views.sessionState;
    if (state) {
      renderCompose(refs, state);
    }
  });
  refs.composeText.addEventListener("keydown", (e) => {
    // Enter while a character is being composed chooses the character, and never sends.
    if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) {
      return;
    }
    const withModifier = e.ctrlKey || e.metaKey;
    const plain = !e.shiftKey && !e.altKey && !withModifier;
    if (withModifier || (plain && enterSends(document))) {
      e.preventDefault();
      if (!e.repeat) {
        sendNow();
      }
    }
  });
  refs.composeCopy.addEventListener("click", () => {
    void copyText(refs, refs.composeText.value, refs.composeText, refs.composeCopy);
  });
  // Discuss in chat: one button. One click makes one message (SV-59): the button is inert for a
  // while after a press, so a double click, a double tap and a held key send one. A key that is
  // held makes repeated clicks, and those are stopped before they click.
  // The same for the buttons of a follow-up: when one goes, the focus moves to the next, and a key
  // that is still held down must not press that one too.
  refs.log.addEventListener(
    "keydown",
    (e) => {
      const target = e.target as Element | null;
      if (
        e.repeat &&
        (target?.closest("button[data-discuss]") ||
          ((e.key === "Enter" || e.key === " ") && target?.closest("button[data-act]")))
      ) {
        e.preventDefault();
      }
    },
    true,
  );
  refs.log.addEventListener("click", (e) => {
    const button = (e.target as Element | null)?.closest<HTMLButtonElement>("button[data-discuss]");
    const state = views.sessionState;
    const turnId = button?.dataset.turn;
    if (button && state && turnId) {
      refs.discuss?.click(state.sessionId, turnId);
    }
  });
  // The buttons of a follow-up on the card: Try again, Discard, Send again, Copy text, Dismiss.
  refs.log.addEventListener("click", (e) => {
    const button = (e.target as Element | null)?.closest<HTMLButtonElement>("button[data-act]");
    const follower = views.follower;
    const clickId = button?.dataset.click;
    if (!button || !follower || !clickId || button.getAttribute("aria-disabled") === "true") {
      return;
    }
    switch (button.dataset.act) {
      case "retry":
        follower.retry(clickId);
        break;
      case "discard":
        refs.discarded = follower.discard(clickId);
        break;
      case "dismiss":
        follower.dismiss(clickId);
        break;
      case "send-again":
        refs.stick = true;
        follower.sendAgain(clickId);
        break;
      case "copy": {
        const text = button.closest(".follow")?.querySelector<HTMLElement>(".fu-text");
        if (text) {
          void copyText(refs, text.textContent ?? "", text, button);
        }
        break;
      }
    }
    renderCompose(refs, follower.state);
  });

  // What came of a press on pull requests is drawn where it is: the card never scrolls the page
  // by itself, since what would move under a finger or a pointer after a press could be another
  // button that writes (design section 5.5, SV-61).

  // Pull requests. The field and its two buttons link and wait; the entries of the list unlink and
  // stop; the entries above it say what became of a click and offer Try again, Discard and Dismiss.
  // A button that is `aria-disabled` stays in the tab order, says why, and does nothing.
  const pull = (action: "link" | "unlink" | "wait" | "stop", pr: string): boolean => {
    const follower = views.follower;
    if (!follower) {
      return false;
    }
    const made = follower.pull(action, pr);
    if (made && (action === "link" || action === "wait")) {
      refs.pr.sent = follower.actions.clicks.at(-1)?.id ?? null;
    }
    renderPullForm(refs.pr, follower.state);
    return made;
  };
  const isOff = (button: HTMLElement) => button.getAttribute("aria-disabled") === "true";
  refs.pr.link.addEventListener("click", () => {
    if (!isOff(refs.pr.link)) {
      pull("link", refs.pr.field.value);
    }
  });
  refs.pr.wait.addEventListener("click", () => {
    if (!isOff(refs.pr.wait)) {
      pull("wait", refs.pr.field.value);
    }
  });
  refs.pr.field.addEventListener("input", () => {
    const state = views.sessionState;
    if (state) {
      renderPullForm(refs.pr, state);
    }
  });
  // When the person leaves the field with text that cannot be read, a screen reader hears so.
  refs.pr.field.addEventListener("change", () => {
    const state = views.sessionState;
    if (state && refs.pr.field.value.trim() !== "" && parsePr(refs.pr.field.value) === null) {
      refs.announce.textContent = "";
      refs.announce.textContent = pullForm(state.actions, refs.pr.field.value).hint;
    }
  });
  // A row's one button: Unlink or Stop waiting. A key held down on it does not press again.
  refs.pr.list.addEventListener(
    "keydown",
    (e) => {
      if (
        e.repeat &&
        (e.key === "Enter" || e.key === " ") &&
        (e.target as Element | null)?.closest("button[data-act]")
      ) {
        e.preventDefault();
      }
    },
    true,
  );
  refs.pr.list.addEventListener("click", (e) => {
    const button = (e.target as Element | null)?.closest<HTMLButtonElement>("button[data-act]");
    const pr = button?.dataset.pr;
    const act = button?.dataset.act;
    if (!button || !pr || isOff(button) || (act !== "unlink" && act !== "stop")) {
      return;
    }
    pull(act, pr);
  });
  // The place at the end: Try again, Discard and Dismiss of the one click on pull requests.
  refs.pr.placeButtons.addEventListener("click", (e) => {
    const button = (e.target as Element | null)?.closest<HTMLButtonElement>("button[data-act]");
    const follower = views.follower;
    const clickId = button?.dataset.click;
    if (!button || !follower || !clickId || isOff(button)) {
      return;
    }
    switch (button.dataset.act) {
      case "retry":
        if (follower.retry(clickId)) {
          renderPullForm(refs.pr, follower.state);
          return;
        }
        break;
      case "discard":
        follower.discard(clickId);
        break;
      case "dismiss":
        follower.dismiss(clickId);
        break;
    }
    renderPullForm(refs.pr, follower.state);
  });

  // The delete. The line opens it and closes it, Delete now makes the one call, and Keep it closes
  // it. Only the rules say whether it is open (`deleteArmed`), so a tap that comes after what would
  // be lost has changed, or after the delete is closed, finds nothing to press. The focus stays on
  // the line when it opens, and returns to it when the buttons go.
  // A touch click lands on what is under the finger when it lifts, and Delete now stands below
  // parts that change height. So Delete now takes a pointer press only when the press began on it
  // and the card's height has not changed for DELETE_STILL_MS; opening the box starts that time too.
  // A click from the keyboard (detail 0) has no finger to land and passes. Nothing shows the wait.
  let cardChangedAt = performance.now();
  let pressOnNow = false;
  let lastHeight = -1;
  new ResizeObserver((entries) => {
    const h = entries.at(-1)?.contentRect.height ?? -1;
    if (h !== lastHeight) {
      lastHeight = h;
      cardChangedAt = performance.now();
    }
    // The width or the size of the text may have changed what the title's two lines hold.
    fitTitle(refs);
    // And the room that the log takes in a container of its own height.
    fillHeight(refs);
  }).observe(refs.card);
  // The container itself may change its height (a pane that is dragged, a window made smaller).
  window.addEventListener("resize", () => fillHeight(refs));
  document.addEventListener(
    "pointerdown",
    (e) => {
      pressOnNow = e.target instanceof Node && refs.del.now.contains(e.target);
    },
    { capture: true },
  );
  refs.del.summary.addEventListener("click", () => {
    const follower = views.follower;
    if (!follower) {
      return;
    }
    cardChangedAt = performance.now();
    if (follower.actions.deleteArmed) {
      follower.disarmDelete();
    } else {
      follower.armDelete();
    }
    focusHere(refs.del.summary, { preventScroll: true });
  });
  // A button held down with Enter or Space does not press again.
  for (const button of [refs.del.now, refs.del.keep]) {
    button.addEventListener("keydown", (e) => {
      if (e.repeat && (e.key === "Enter" || e.key === " ")) {
        e.preventDefault();
      }
    });
  }
  refs.del.now.addEventListener("click", (e) => {
    const follower = views.follower;
    const fromKeyboard = e.detail === 0;
    const aimed = pressOnNow && performance.now() - cardChangedAt >= DELETE_STILL_MS;
    pressOnNow = false;
    if (follower?.actions.deleteArmed && (fromKeyboard || aimed)) {
      follower.delete();
    }
  });
  refs.del.keep.addEventListener("click", () => {
    views.follower?.disarmDelete();
    focusHere(refs.del.summary, { preventScroll: true });
  });
  // The place under the line: Try again, Discard and Dismiss of the one delete.
  refs.del.placeButtons.addEventListener("click", (e) => {
    const button = (e.target as Element | null)?.closest<HTMLButtonElement>("button[data-act]");
    const follower = views.follower;
    const clickId = button?.dataset.click;
    if (!button || !follower || !clickId) {
      return;
    }
    switch (button.dataset.act) {
      case "retry":
        follower.retry(clickId);
        break;
      case "discard":
        follower.discard(clickId);
        break;
      case "dismiss":
        follower.dismiss(clickId);
        break;
    }
  });

  refs.refresh.addEventListener("click", () => {
    // Rows whose pull request has left the record go now.
    refs.pr.forget = true;
    views.refresh();
  });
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
  // A host that does not declare `message` gets no button: it would take no message (SV-22).
  if (app.getHostCapabilities()?.message !== undefined) {
    refs.discuss = new Discuss({
      clock,
      send: (text, timeout) =>
        app.sendMessage({ role: "user", content: [{ type: "text", text }] }, { timeout }),
      changed: (event) => {
        redraw();
        if (event === "taken" || event === "not-taken" || event === "unknown") {
          // Said once, as the screen reader hears nothing else of it.
          refs.announce.textContent = "";
          refs.announce.textContent = `${DISCUSS_WORDS[event === "taken" ? "passed" : event === "unknown" ? "unknown" : "refused"]}.`;
        }
      },
    });
  }
  applySurface();
}

main().catch((err: unknown) => {
  const refs = mount(document);
  renderMessage(
    refs,
    "Kiro session",
    `The page could not start: ${err instanceof Error ? err.message : String(err)}`,
  );
});
