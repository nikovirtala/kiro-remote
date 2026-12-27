/**
 * "Waits for": a session asks to be woken once when a pull request it depends on, but does not
 * own, merges or closes.
 *
 * A wait is its own record (see PrWaitItem), not a field on a link: the PR may be linked to
 * another session, to none, and may be in a repo the session does not use. It is created with
 * `attribute_not_exists`, so registering twice is a no-op.
 *
 * The API holds no GitHub credentials, so registering stores the wait and asks the GitHub
 * consumer, through the GitHub queue, to read the PR once (`wait_check`): merged or closed fires
 * the wait at once, open leaves it stored for the webhook. Storing first closes the window in
 * which the PR could merge between the read and the write. A check that cannot be asked for leaves
 * the wait stored: the scheduled sweep reads it (see {@link askForCheck}).
 */

import type { Principal } from "../auth/authenticate.ts";
import { authorize } from "../auth/authorize.ts";
import { parsePrRef, prKeyOf, repoOf } from "../github/pr-ref.ts";
import type { PrWaitItem, WaitSource } from "../repo/types.ts";
import type { WaitView } from "../schemas/index.ts";
import { matchesAllowList } from "./allowlist.ts";
import {
  GithubNotEnabledError,
  InvalidStateError,
  RepoNotAllowedError,
  SessionNotFoundError,
} from "./errors.ts";
import {
  effectMark,
  type IdempotentRun,
  loadOwnedForChange,
  type ServiceDeps,
  toWaitView,
} from "./index.ts";

/**
 * POST /v1/sessions/{id}/waits. The PR's repo must match ALLOWED_REPOS; it may differ from the
 * session's repos (a draft session may wait for an ark PR).
 */
export async function waitForPullRequest(
  deps: ServiceDeps,
  principal: Principal,
  sessionId: string,
  input: string,
  source: Extract<WaitSource, "mcp" | "rest">,
  run?: IdempotentRun,
): Promise<{ wait: WaitView; created: boolean }> {
  authorize(principal, "link");
  // A run that took the key over from one that died after it stored the wait answers what that
  // call answered. The wait may be gone since (the PR merged and fired it, or the caller stopped
  // it), which is not this call's doing, and a second wait must not be registered for it. The
  // check of the PR may not have been asked for, so it is asked again: a check of a wait that is
  // gone, or asked twice, does nothing.
  const written = run?.effect?.wait as WaitView | undefined;
  if (run?.effect?.kind === "wait" && written) {
    await askForCheck(deps, sessionId, written.pr, source);
    return { wait: written, created: true };
  }
  const session = await loadOwnedForChange(deps, principal, sessionId);
  authorize(principal, "link", { createdBy: session.createdBy });
  const ref = parsePrRef(input);
  if (!ref) {
    throw new InvalidStateError("invalid pull request reference");
  }
  const repo = repoOf(ref);
  if (!matchesAllowList(repo, deps.allowedRepos)) {
    throw new RepoNotAllowedError([repo]);
  }
  if (!deps.githubQueue) {
    throw new GithubNotEnabledError();
  }
  const pr = prKeyOf(ref);
  const result = await deps.repo.createWait({
    sessionId,
    pr,
    source,
    ...(run?.hold
      ? {
          mark: {
            hold: run.hold,
            effect: (made: PrWaitItem) => ({ kind: "wait", wait: toWaitView(made) }),
          },
        }
      : {}),
  });
  if (!result.created) {
    return { wait: toWaitView(result.wait), created: false };
  }
  await askForCheck(deps, sessionId, pr, source);
  return { wait: toWaitView(result.wait), created: true };
}

/**
 * Ask the GitHub consumer to read the awaited PR once. A queue that refuses the message does not
 * undo the wait and does not fail the call.
 *
 * The wait is stored, with the record of the call's answer, before this runs. Deleting it on a
 * refusal could remove a wait that is not this call's (a retry that took the key over meets a wait
 * another call registered after the first one fired), and throwing releases the key together with
 * its record, so the next retry would register a second wait for one that had fired. The check
 * only makes a wait for a PR that is already merged or closed fire at once. The scheduled sweep
 * reads every stored wait (`waitsPass`, `SWEEP_INTERVAL_MINUTES` = 15) and fires it the same way,
 * so such a wait fires within the next sweep run (up to 15 minutes, longer only when more than
 * the sweep's read budget of distinct PRs wait: the pass rotates through them).
 */
async function askForCheck(
  deps: ServiceDeps,
  sessionId: string,
  pr: string,
  source: Extract<WaitSource, "mcp" | "rest">,
): Promise<void> {
  try {
    await deps.githubQueue?.send({ kind: "wait_check", sessionId, pr });
  } catch (err) {
    // No caller is told (the call answers as made), so it is counted and logged.
    deps.metrics?.waitCheckNotAsked(source);
    console.warn(
      JSON.stringify({
        level: "WARN",
        message: "wait_check_not_asked",
        sessionId,
        pr,
        source,
        error: err instanceof Error ? { name: err.name, message: err.message } : String(err),
      }),
    );
  }
}

/**
 * DELETE /v1/sessions/{id}/waits/{owner}/{repo}/{n}. Works on a deleted session too, like
 * unlinking, so a wait is never stuck behind a session that no longer exists.
 */
export async function stopWaitingForPullRequest(
  deps: ServiceDeps,
  principal: Principal,
  sessionId: string,
  input: string,
  source: "mcp" | "rest" = "rest",
  run?: IdempotentRun,
): Promise<void> {
  authorize(principal, "link");
  // As for unlinking: the run that died removed the wait and recorded it in one transaction.
  // Without the record, a wait that is gone fired or was stopped by someone else, and "not
  // waiting" is the true answer.
  if (run?.effect?.kind === "stopWait") {
    return;
  }
  const session = await deps.repo.getSession(sessionId);
  if (!session || session.createdBy !== principal.sub) {
    throw new SessionNotFoundError(sessionId);
  }
  const ref = parsePrRef(input);
  if (!ref) {
    throw new InvalidStateError("invalid pull request reference");
  }
  const mark = effectMark(run, { kind: "stopWait" });
  const removed = await deps.repo.deleteWait(sessionId, prKeyOf(ref), {
    source,
    ...(mark ? { mark } : {}),
  });
  if (!removed) {
    throw new InvalidStateError(`this session is not waiting for pull request ${prKeyOf(ref)}`);
  }
}

/** The wakes that fire a wait, by the outcome each says (github/types.ts WAIT_WAKE_KINDS). */
export const WAIT_WAKE_OUTCOMES: Readonly<Record<string, "merged" | "closed" | "gone">> = {
  pr_wait_merged: "merged",
  pr_wait_closed: "closed",
  pr_wait_gone: "gone",
};

/** Where a session's wait for a pull request stands, as its owner sees it. */
export interface WaitState {
  sessionId: string;
  /** The awaited PR, owner/repo#n, lower-cased. */
  pr: string;
  /** The session's status, deleted included. */
  sessionStatus: string;
  /** Whether the wait is still registered (the PR has not merged or closed yet). */
  waiting: boolean;
  /** The wake the wait fired, the newest one created at or after `since`; null before it fires. */
  wake: {
    id: string;
    outcome: "merged" | "closed" | "gone";
    /**
     * pending: waiting for the session to be idle, or (with `unsentAttempts`) to be sent again;
     * delivered: claimed for a turn; dropped.
     */
    status: "pending" | "delivered" | "dropped";
    /** The turn the wake runs as, once a drain claimed it. */
    turnId: string | null;
    dropReason: string | null;
    createdAt: string;
    /**
     * How many turns were claimed for the wake and ended with `not_sent`; 0 when
     * none. The sixth drops it (`dropReason: "not_sent"`).
     */
    unsentAttempts: number;
    /** When a pending wake is due: after a turn that was not sent, the time it is sent again. */
    notBefore: string;
  } | null;
}

/**
 * Where a session's wait for `input` stands, for a poller that follows the wait to its wake turn
 * (an MCP task). `since` (ISO-8601) is when the wait was registered: a wake item for the same PR
 * from before it belongs to an earlier wait and is ignored. `null` when the session is missing or
 * another user's, the same answer for both. A deleted session still answers, as getSessionState
 * does.
 */
export async function getWaitState(
  deps: ServiceDeps,
  principal: Principal,
  sessionId: string,
  input: string,
  since: string,
): Promise<WaitState | null> {
  authorize(principal, "read");
  const session = await deps.repo.getSession(sessionId);
  if (!session || session.createdBy !== principal.sub) {
    return null;
  }
  const ref = parsePrRef(input);
  if (!ref) {
    throw new InvalidStateError("invalid pull request reference");
  }
  const pr = prKeyOf(ref);
  const [wait, inbox] = await Promise.all([
    deps.repo.getWait(sessionId, pr),
    deps.repo.queryInbox(sessionId),
  ]);
  const item = inbox
    .filter((i) => i.key === pr && WAIT_WAKE_OUTCOMES[i.kind] && i.createdAt >= since)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    .at(-1);
  return {
    sessionId,
    pr,
    sessionStatus: session.status,
    waiting: wait !== null,
    wake: item
      ? {
          id: item.id,
          outcome: WAIT_WAKE_OUTCOMES[item.kind] as "merged" | "closed" | "gone",
          status: item.status,
          turnId: item.deliveredTurnId,
          dropReason: item.dropReason,
          createdAt: item.createdAt,
          unsentAttempts: item.unsentAttempts ?? 0,
          notBefore: item.notBefore,
        }
      : null,
  };
}
