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

import type { CallFailure } from "./types.ts";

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
  return { kind: "unconfirmed", code: "unrecognised" };
}

/** The verdict for a call that was not answered within the time allowed. */
export const TIMED_OUT: Verdict = { kind: "unconfirmed", code: "timeout" };

/** How long a call may go unanswered: a host may first ask the person. */
export const CALL_TIMEOUT_MS = 5 * 60 * 1000;
