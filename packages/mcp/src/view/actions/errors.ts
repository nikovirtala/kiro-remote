/**
 * What a failed call means for its click: refused, or not confirmed.
 *
 * Refused says that the call was not carried out, so the person may click again, and that click
 * gets a key of its own. Not confirmed says that it may have been carried out, so the person may
 * only repeat the same call with the same key. A wrong "refused" invites a second effect and a
 * wrong "not confirmed" costs a click, so everything not known to be a refusal is not confirmed.
 *
 * Over MCP a tool error is a result with `isError` whose text is the error's message, and a
 * reason such as `steer_unsupported` or `idempotency-key-in-progress` is at the start of that text
 * (docs/mcp.md, "Retrying safely"). A scope the login lacks arrives as a JSON-RPC error whose
 * message is `insufficient_scope`.
 */

import type { ActionEvent, CallFailure, CallOutcome } from "./types.ts";

export type Verdict =
  | { readonly kind: "refused"; readonly code: string }
  | { readonly kind: "unconfirmed"; readonly code: string };

interface Rule {
  readonly kind: Verdict["kind"];
  readonly code: string;
  /** Matched at the start of the error's text. */
  readonly start: RegExp;
}

/**
 * Each error the six tools can answer. The messages are those of packages/core/src/service
 * (errors.ts, index.ts, links.ts, waits.ts) and packages/api/src (idempotency.ts, problem.ts).
 */
const TOOL_RULES: readonly Rule[] = [
  // The call is still running on the server: it may be carried out, send the same key again.
  {
    kind: "unconfirmed",
    code: "idempotency-key-in-progress",
    start: /^idempotency-key-in-progress\b/,
  },
  // A call that worked can answer these to a retry after a function died halfway (docs/mcp.md).
  {
    kind: "unconfirmed",
    code: "not-linked",
    start: /^pull request \S+ is not linked to this session/,
  },
  {
    kind: "unconfirmed",
    code: "not-waiting",
    start: /^this session is not waiting for pull request /,
  },
  // Not carried out.
  { kind: "refused", code: "steer-unsupported", start: /^steer_unsupported\b/ },
  { kind: "refused", code: "busy", start: /^session is busy and whenBusy=reject/ },
  {
    kind: "refused",
    code: "queued-prompts",
    start: /^session has queued prompts and whenBusy=reject/,
  },
  { kind: "refused", code: "session-not-found", start: /^session not found: / },
  // Every call that changes a session answers so while it is being deleted (docs/mcp.md).
  { kind: "refused", code: "session-deleting", start: /^session_deleting\b/ },
  { kind: "refused", code: "forbidden", start: /^forbidden$/ },
  { kind: "refused", code: "unauthorized", start: /^unauthorized$/ },
  { kind: "refused", code: "repo-not-allowed", start: /^repos not permitted: / },
  { kind: "refused", code: "invalid-pr", start: /^invalid pull request reference/ },
  {
    kind: "refused",
    code: "linked-elsewhere",
    start: /^pull request \S+ is already linked to another session/,
  },
  {
    kind: "refused",
    code: "github-not-enabled",
    start: /^GitHub wake is not enabled on this deployment/,
  },
  {
    kind: "refused",
    code: "key-reused",
    start: /^this idempotency key was already used for a different request/,
  },
];

const PROTOCOL_RULES: readonly Rule[] = [
  { kind: "refused", code: "insufficient-scope", start: /^insufficient_scope$/ },
];

/** Decide what became of a call that failed. */
export function classifyFailure(failure: CallFailure): Verdict {
  if (failure.kind === "lost") {
    return { kind: "unconfirmed", code: "connection-lost" };
  }
  const text = (failure.kind === "tool-error" ? failure.text : failure.message).trimStart();
  const rules = failure.kind === "tool-error" ? TOOL_RULES : PROTOCOL_RULES;
  for (const rule of rules) {
    if (rule.start.test(text)) {
      return { kind: rule.kind, code: rule.code };
    }
  }
  // The server answered with an error that no rule knows: an answer, and not a refusal that the
  // card can vouch for. Any other error is the host's or the connection's.
  return {
    kind: "unconfirmed",
    code: failure.kind === "tool-error" ? "unknown-error" : "unrecognised",
  };
}

/** The verdict for a call that was not answered within the time allowed. */
export const TIMED_OUT: Verdict = { kind: "unconfirmed", code: "timeout" };

/** How long a call may go unanswered: a host may first ask the person. */
export const CALL_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * What a call that was rejected, and not answered, means. A JSON-RPC error has a number as its
 * code and a message, and the message says what the server refused (`insufficient_scope`). Every
 * other rejection is the connection, the host or the clock: the call may have been carried out.
 */
export function failureOf(thrown: unknown): CallFailure {
  if (typeof thrown === "object" && thrown !== null) {
    const { code, message } = thrown as { code?: unknown; message?: unknown };
    if (typeof code === "number" && typeof message === "string") {
      return { kind: "protocol-error", message };
    }
  }
  return { kind: "lost" };
}

/** The id of the turn that `kiro_send_prompt` answered with: `{ turn: { id } }`. Null when it has none. */
function turnIdOf(payload: unknown): string | null {
  const turn = (payload as { turn?: unknown } | null | undefined)?.turn;
  const id = (turn as { id?: unknown } | null | undefined)?.id;
  return typeof id === "string" && id !== "" ? id : null;
}

/**
 * The pull request that `kiro_link_pull_request` (`{ link: { pr } }`) or `kiro_wait_for_pull_request`
 * (`{ wait: { pr } }`) answered with, as the server's record spells it. Null when the answer has
 * none: the other tools, and a raw task handle.
 */
function prOf(payload: unknown): string | null {
  const body = payload as { link?: unknown; wait?: unknown } | null | undefined;
  for (const part of [body?.link, body?.wait]) {
    const pr = (part as { pr?: unknown } | null | undefined)?.pr;
    if (typeof pr === "string" && pr !== "") {
      return pr;
    }
  }
  return null;
}

/**
 * The event for a call that was answered. An error result is a failure. Any other result is an
 * answer (SV-55): a raw task handle, which a host that declares Tasks gives for a tool that
 * answers with a task, is one too, and has no turn in it. The turn then comes from a read.
 */
export function outcomeEvent(clickId: string, outcome: CallOutcome): ActionEvent {
  if (outcome.isError) {
    return { type: "failed", clickId, failure: { kind: "tool-error", text: outcome.text } };
  }
  return {
    type: "answered",
    clickId,
    turnId: turnIdOf(outcome.payload),
    pr: prOf(outcome.payload),
  };
}
