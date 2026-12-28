/**
 * What the card says about pull requests: what a link and a wait mean, how the field reads what
 * is typed, how the one click on pull requests stands, and the lines that say when nothing on
 * GitHub wakes the session and when a merge is expected to delete it.
 *
 * Like the rest of this folder it uses no DOM and no clock. Every sentence is for a person who
 * does not know the tools, so none names one, and each is as short as it can be and still let a
 * person decide. A pull request is named as the person typed it, in `owner/repo#n`, which the
 * field has already checked (`parsePr`). The server's own words for a refusal are shown only
 * where the card has none of its own.
 */

import { parsePr, prKey, prShort } from "./pr.ts";
import { offered, pullOut } from "./rules.ts";
import type { ActionKind, ActionsState, Click, ClickWords } from "./types.ts";
import { isUnconfirmedCode } from "./words.ts";

/** The two ways a pull request is written. */
const FORMS = "owner/repo#7 or https://github.com/owner/repo/pull/7";

/** What a link means, said once, where it is chosen. */
export const LINK_MEANS =
  "Link: the session's work is in it, and its reviews, checks and merge wake the session.";

/** What a wait means, said once, where it is chosen. */
export const WAIT_MEANS = "Wait: the session is woken once when it merges or closes.";

/**
 * The line that says that a merge is expected to delete the session (`closesOnMerge`): the
 * server deletes it after the turn that the merge of its last open linked pull request starts
 * (packages/core/src/github/auto-close.ts), and only expects to (docs/github.md).
 */
export const CLOSES_ON_MERGE =
  "This session is expected to be deleted when its last open linked pull request merges.";

/**
 * Why nothing on GitHub wakes this session now, for one line under the whole list, or null when
 * GitHub does wake it, or while the card does not know yet. `hasLink`: the record lists a link.
 */
export function wakeLine(state: {
  github: string;
  session: { status: string; deleting: boolean } | null;
  notFound: boolean;
  hasLink?: boolean;
}): string | null {
  if (state.notFound || state.session?.status === "deleted") {
    return "This session is not found, so nothing here wakes it.";
  }
  if (state.session?.deleting) {
    return "This session is being deleted, so nothing here wakes it.";
  }
  if (state.github === "off") {
    return "GitHub wakes no session on this deployment.";
  }
  if (state.github === "failed") {
    return "The card could not find out whether GitHub wakes sessions here. Refresh asks again.";
  }
  if (state.github !== "on") {
    // Still being read: nothing is said until it has answered or failed.
    return null;
  }
  if (state.session?.status === "failed") {
    return state.hasLink
      ? "This session failed, so nothing here wakes it. You can still unlink."
      : "This session failed, so nothing here wakes it.";
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* The field                                                                  */
/* -------------------------------------------------------------------------- */

export interface PullFormFacts {
  /** `empty`: nothing typed. `unreadable`: it is neither form. `readable`: it names a pull request. */
  readonly reading: "empty" | "unreadable" | "readable";
  /** The pull request as `owner/repo#n` in the case typed, or null. */
  readonly ref: string | null;
  /** The one line under the field: how the text was read, or why a button waits. "" for nothing. */
  readonly hint: string;
  /** A longer reason, for the place at the end of the part. "" for none. */
  readonly more: string;
  /** The field is in the wrong (it holds text that is not a pull request). */
  readonly invalid: boolean;
  readonly link: { readonly disabled: boolean };
  readonly wait: { readonly disabled: boolean };
}

/**
 * What the field and its two buttons say for the text in it. A button is disabled (`aria-disabled`
 * in the page, so that it stays in the tab order) when the text cannot be read, when the session
 * already has what the button would make, or while a click on pull requests is out or not
 * confirmed: the place at the end says that one. The hint is one short line, and says nothing
 * that was typed as it reads.
 */
export function pullForm(state: ActionsState, typed: string): PullFormFacts {
  const text = typed.trim();
  const out = pullOut(state) !== null;
  if (text === "") {
    return {
      reading: "empty",
      ref: null,
      hint: "",
      more: "",
      invalid: false,
      link: { disabled: true },
      wait: { disabled: true },
    };
  }
  const ref = parsePr(text);
  if (!ref) {
    return {
      reading: "unreadable",
      ref: null,
      hint: "Not a pull request.",
      more: `Write a pull request as ${FORMS}.`,
      invalid: true,
      link: { disabled: true },
      wait: { disabled: true },
    };
  }
  const key = prKey(ref);
  const name = prShort(ref);
  const linked = state.record?.links.includes(key) ?? false;
  const waiting = state.record?.waits.includes(key) ?? false;
  // What blocks a button comes first: the hint is one line that is cut at its end, and a long
  // name would cut it off.
  const parts: string[] = [];
  if (linked) {
    parts.push("Already linked.");
  }
  if (waiting) {
    parts.push("Already waited for.");
  }
  if (name !== text) {
    parts.push(`Reads as ${name}.`);
  }
  return {
    reading: "readable",
    ref: name,
    hint: parts.join(" "),
    more: "",
    invalid: false,
    link: { disabled: linked || out },
    wait: { disabled: waiting || out },
  };
}

/* -------------------------------------------------------------------------- */
/* The click                                                                  */
/* -------------------------------------------------------------------------- */

const IS_PULL: ReadonlySet<ActionKind> = new Set(["link", "unlink", "wait", "stop"]);

/** Whether a click is on a pull request: the four actions of this part. */
export function isPullClick(c: Click): boolean {
  return IS_PULL.has(c.action) && c.pr !== null;
}

function repoOf(pr: string): string {
  const ref = parsePr(pr);
  return ref ? `${ref.owner}/${ref.repo}` : "that repository";
}

/** The words of each action, for the pull request `pr`. */
const VERB: Readonly<
  Record<
    string,
    {
      doing(pr: string): string;
      done(pr: string): string;
      not(pr: string): string;
      may(pr: string): string;
    }
  >
> = {
  link: {
    doing: (pr) => `Linking ${pr}\u2026`,
    done: (pr) => `Linked ${pr}.`,
    not: (pr) => `Not linked ${pr}`,
    may: (pr) => `${pr} may be linked`,
  },
  unlink: {
    doing: (pr) => `Unlinking ${pr}\u2026`,
    done: (pr) => `Unlinked ${pr}.`,
    not: (pr) => `Not unlinked ${pr}`,
    may: (pr) => `${pr} may be unlinked`,
  },
  wait: {
    doing: (pr) => `Setting up the wait for ${pr}\u2026`,
    done: (pr) => `Waiting for ${pr}.`,
    not: (pr) => `Not waiting for ${pr}`,
    may: (pr) => `the wait for ${pr} may be set up`,
  },
  stop: {
    doing: (pr) => `Stopping the wait for ${pr}\u2026`,
    done: (pr) => `Stopped waiting for ${pr}.`,
    not: (pr) => `Still waiting for ${pr}`,
    may: (pr) => `the wait for ${pr} may be stopped`,
  },
};

/**
 * Why the server refused, in a few words, or null when the card has no words of its own for it:
 * the server's text is then shown, since it adds something.
 */
export function prRefusalWords(action: ActionKind, code: string | null, pr: string): string | null {
  switch (code) {
    case "repo-not-allowed":
      return action === "link"
        ? `this session doesn't work in ${repoOf(pr)}, or it isn't allowed here.`
        : `${repoOf(pr)} isn't allowed here.`;
    case "linked-elsewhere":
      return "another session has it. Unlink it there first.";
    case "forbidden":
      return "this login may not change it.";
    case "unauthorized":
      return "you are signed out.";
    case "insufficient-scope":
      return "this login may only read.";
    case "github-not-enabled":
      return "this deployment does not use GitHub.";
    case "invalid-pr":
      return "it is not a pull request.";
    case "session-not-found":
      return "the session is not found.";
    case "session-deleting":
      return "the session is being deleted.";
    default:
      return null;
  }
}

/** Whether this click could be made again on this session: what the card offers now (SV-48). */
export function canRetry(state: ActionsState, c: Click): boolean {
  const o = offered(state);
  return c.action === "link" || c.action === "wait" ? o.pullRequestsAdd : o.pullRequests;
}

/**
 * How the one click on pull requests stands, and what the card offers for it, for the place at the
 * end of the part; null once there is nothing to say (`Click.finished`). `canAct`: see
 * {@link canRetry}. While it is out or not confirmed, the other buttons of the part wait, and the
 * words say so.
 */
export function prClickWords(c: Click, canAct: boolean): ClickWords | null {
  if (!isPullClick(c) || c.finished) {
    return null;
  }
  const pr = c.pr as string;
  const v = VERB[c.action] as (typeof VERB)[string];
  const words = (
    text: string,
    tone: ClickWords["tone"],
    offers: ClickWords["offers"],
    extra: { note?: string | null; detail?: string | null } = {},
  ): ClickWords => ({
    words: text,
    tone,
    offers,
    held: [],
    note: extra.note ?? null,
    detail: extra.detail ?? null,
  });
  switch (c.stage) {
    case "sending":
      return words(v.doing(pr), "neutral", [], {
        note: "The other buttons here wait for the answer.",
      });
    case "refused": {
      const why = prRefusalWords(c.action, c.reason, pr);
      return words(`${v.not(pr)}: ${why ?? "the server refused it."}`, "bad", ["dismiss"], {
        detail: why === null ? c.detail : null,
      });
    }
    case "unconfirmed": {
      const refusedRetry = c.attempts > 1 && c.reason !== null && !isUnconfirmedCode(c.reason);
      // The server answered, with an error that the card has no rule for: it is said as an error,
      // with the server's words, and it may still have been done.
      const unknown = c.reason === "unknown-error";
      const head = unknown
        ? `The server answered with an error, so ${v.may(pr)}.`
        : `No answer came, so ${v.may(pr)}.`;
      const known = unknown ? c.detail : null;
      if (!canAct) {
        return words(`${head} It cannot be tried again on this session.`, "warn", ["discard"], {
          note: "Discard: it may still have gone through.",
          detail: known,
        });
      }
      const why = refusedRetry ? prRefusalWords(c.action, c.reason, pr) : null;
      return words(
        refusedRetry
          ? `${head} Trying again was refused: ${why ?? "the server refused it."}`
          : `${head} Try again is safe: it is done once at most.`,
        "warn",
        ["retry", "discard"],
        {
          note: "Discard: it may still have gone through. The other buttons here wait for your choice.",
          detail: (refusedRetry && why === null) || unknown ? c.detail : null,
        },
      );
    }
    case "accepted":
      if (c.notListed) {
        return words(
          `The wait for ${pr} is not listed. If the pull request had already merged or closed, that woke the session.`,
          "neutral",
          ["dismiss"],
        );
      }
      return words(v.done(pr), "ok", []);
  }
}

/** What a screen reader hears for a click: its words, or what was done once there are none. */
export function prSaid(c: Click, canAct: boolean): string {
  const w = prClickWords(c, canAct);
  if (w) {
    return w.words;
  }
  const v = VERB[c.action];
  return c.stage === "accepted" && v && c.pr !== null ? v.done(c.pr) : "";
}
