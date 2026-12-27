/**
 * A session that is being deleted (it carries the delete mark, `deleteRequestedAt`, and is not yet
 * `deleted`): how readers say so, how the API refuses to change it, and the list of every service
 * call that changes a session with what each does for such a session (ADR tdqj4fjt, design
 * docs/design/delete-during-a-turn.md sections 5.3 and 5.6, requirements DL-12 and DL-23).
 *
 * This module is the only place that reads the mark for a client's answer, and the only place that
 * refuses a call because of it ({@link refuseWhenDeleting}); `loadOwnedForChange` in `index.ts` is
 * what every refused call goes through.
 */

import type { SessionMetaItem } from "../repo/types.ts";
import { InvalidStateError } from "./errors.ts";

/** The reason of the 409 a call for a session that is being deleted gets. */
export const SESSION_DELETING_REASON = "session_deleting";

/**
 * Whether the session is being deleted: the mark is there and the session is not `deleted` yet. A
 * `deleted` session keeps its mark and is not "being deleted" any more, so a list that still shows
 * it says `deleted` and nothing else.
 */
export function isDeleting(
  session: Pick<SessionMetaItem, "status" | "deleteRequestedAt">,
): boolean {
  return session.deleteRequestedAt !== undefined && session.status !== "deleted";
}

/** What a client reads when the session is being deleted: the field only, and only then. */
export function deletingField(
  session: Pick<SessionMetaItem, "status" | "deleteRequestedAt">,
): { deleting: true } | Record<string, never> {
  return isDeleting(session) ? { deleting: true } : {};
}

/** A call that changes a session was made for one that is being deleted: 409, reason `session_deleting`. */
export class SessionDeletingError extends InvalidStateError {
  constructor(sessionId: string) {
    super(
      `session_deleting: session ${sessionId} is being deleted, so nothing else can change it`,
      SESSION_DELETING_REASON,
    );
    this.name = "SessionDeletingError";
  }
}

/** Whether `err` is the refusal of {@link SessionDeletingError}, as it arrives in-process or as a 409 body. */
export function isSessionDeletingRefusal(err: unknown): boolean {
  if (err instanceof SessionDeletingError) {
    return true;
  }
  if (err instanceof InvalidStateError) {
    return err.reason === SESSION_DELETING_REASON;
  }
  const body = (err as { body?: unknown } | null)?.body;
  if (typeof body === "string" && (err as { status?: unknown }).status === 409) {
    try {
      return (JSON.parse(body) as { reason?: unknown }).reason === SESSION_DELETING_REASON;
    } catch {
      return false;
    }
  }
  return false;
}

/** The one check: refuse a call that changes the session when it is being deleted. */
export function refuseWhenDeleting(session: SessionMetaItem): void {
  if (isDeleting(session)) {
    throw new SessionDeletingError(session.id);
  }
}

/**
 * Every call of the service layer that changes a session and is refused for one that is being
 * deleted, with what catches the call that read the session just before the mark landed (the mark
 * does not change `version`, so a version check does not): the refusal is a politeness, and the
 * repository or the bridge is the rule. `service.test`'s table test fails when an exported call of
 * `packages/core/src/service/` is in neither this list, {@link ACCEPTED_WHEN_DELETING} nor the
 * test's own list of calls that change nothing.
 */
export const REFUSED_WHEN_DELETING = {
  sendPrompt:
    "The prompt command comes after the delete command in the session's queue group. The bridge's write that gives the session a turn is refused for the mark (`deleting`), and the delete fails every queued or claimed prompt (`session_deleted`), also one stored after it ran, when its command is delivered.",
  steer:
    "The same command path as a prompt: a steer of a session that is not idle is refused by the bridge anyway, and one that would start a turn is refused for the mark at the repository's write.",
  cancelTurn:
    "A cancel command starts nothing. The bridge refuses a cancel of a cloud turn as unsupported, so it changes no session whether it comes before or after the mark.",
  answerPermission:
    "A cloud turn never asks for a permission, so the command is a logged no-op in the bridge and changes nothing.",
  setConfig:
    "A standalone setConfig is a logged no-op in the bridge (a turn's model, effort and mode travel with its launch), so it changes nothing.",
  linkPullRequest:
    "A link that is written just before the delete ends is a link of a session that is then deleted: links stay as history, and unlinking works on a deleted session, so the pull request is never held for ever. Its wakes are dropped (`session_deleted`).",
  waitForPullRequest:
    "A wait stored just before the delete ends is removed with the session's waits (`deleteSessionWaits`), or by the sweep's next run for a session that is deleted, which removes it without reading GitHub. Stopping a wait works on a deleted session.",
} as const;

/**
 * Every call of the service layer that changes a session and is not refused for one that is being
 * deleted, and why. The first three are the exceptions of design section 5.3; the others make no
 * session or run in a worker, which has its own rule for the mark.
 */
export const ACCEPTED_WHEN_DELETING = {
  deleteSession:
    "Exception (DL-12): another delete is accepted. It sends its command, leaves the first mark and answers the same.",
  unlinkPullRequest:
    "Exception (DL-12): works on a deleted session too, so a pull request is never stuck with a session that is on its way out.",
  stopWaitingForPullRequest:
    "Exception (DL-12): the end of a wait works on a deleted session too, as unlinking does.",
  launchSession:
    "Makes a new session, so it takes none that could be marked, except in a retry with the key of a run that died after it wrote the session's row: that row can be marked or deleted by then, and the retry stores the first prompt as `delivered` and nothing ends it (issue 7rg9wmsg).",
  adoptSession: "Makes a new session. It takes no session, so there is none marked to refuse.",
  failQueuedPrompt:
    "A worker's call (the delete itself, the drains): it ends a prompt, and does so for a session that is being deleted.",
  failOpenQueuedPrompts:
    "A worker's call, and the third step of the delete: it fails every open prompt of the session.",
  appendPromptFailedEvent:
    "A worker's call: the `turn.failed` event of a failed prompt, written by whoever failed it.",
  drainQueuedPrompts:
    "A worker's call: it treats the mark as a deleted session and fails the prompts (task 1.3).",
  drainInbox:
    "A worker's call: it treats the mark as a deleted session and drops the wakes (task 1.3).",
} as const;
