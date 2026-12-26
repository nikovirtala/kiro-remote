/**
 * Commands enqueued to the SQS FIFO queue. The bridge consumes these; every
 * command carries the caller `sub` and is grouped by `sessionId`
 * (MessageGroupId) so a session's commands are processed in order.
 */

import type { TurnTrigger } from "../repo/types.ts";
import type { FeedSource } from "../schemas/feed.ts";

export interface CommandBase {
  /** Cognito sub of the caller who issued the command. */
  sub: string;
  /** Session the command targets (the FIFO MessageGroupId). */
  sessionId: string;
  /** Idempotency / dedupe id (the FIFO MessageDeduplicationId). */
  commandId: string;
}

export interface LaunchCommand extends CommandBase {
  kind: "launch";
  /**
   * The first turn's id, minted by the API, which stored the prompt under it (`delivered`) before
   * sending this command. Absent on commands sent before the API minted it: the bridge mints one.
   */
  turnId?: string;
  prompt: string;
  repos: string[];
  title?: string;
  mode?: string;
  model?: string;
  effort?: string;
}

export interface PromptCommand extends CommandBase {
  kind: "prompt";
  turnId: string;
  prompt: string;
  whenBusy: "steer" | "queue" | "reject";
  /**
   * Why this turn starts. Absent means a user prompt. A wake turn carries the
   * webhook deliveries (and inbox items) that caused it; the bridge records it
   * on the TURN# row and releases the inbox items if the turn cannot start.
   */
  trigger?: TurnTrigger;
  /**
   * The turn id is a queued prompt claimed for this command (`delivered`), by a drain or by the API
   * for a `steer` or `reject` to an idle session: the bridge starts it only from that state, and when
   * the session is not idle gives it back to the queue (or fails it, for a `reject`; see
   * service/queue.ts).
   */
  queued?: true;
}

export interface SteerCommand extends CommandBase {
  kind: "steer";
  content: string;
}

export interface CancelCommand extends CommandBase {
  kind: "cancel";
}

export interface AnswerPermissionCommand extends CommandBase {
  kind: "answerPermission";
  requestId: string;
  optionId: string;
  consent?: { scope: string; resource: string; workspaceRoot: string };
}

export interface SetConfigCommand extends CommandBase {
  kind: "setConfig";
  model?: string;
  effort?: string;
  mode?: string;
}

export interface DeleteCommand extends CommandBase {
  kind: "delete";
  /**
   * What asked for the deletion, for the change feed events the deletion writes (the removal of the
   * session's waits). Absent on commands queued before this field existed: read as `rest`.
   */
  source?: FeedSource;
  /**
   * An automatic close (source `webhook`) only: the turn it was decided after, the session's
   * `lastTurnId` when the GitHub consumer read it (design 5.4, DL-15). The bridge carries the close
   * out only while that is still the session's last turn, and otherwise puts it off or asks for the
   * decision again. Absent on a close that was queued before this field existed and on one decided
   * for a record without `lastTurnId`: both count as matching. A caller's delete never has it.
   */
  afterTurnId?: string;
}

export interface AdoptCommand extends CommandBase {
  kind: "adopt";
  /** The existing Kiro session id to load into this control-plane session. */
  kiroSessionId: string;
}

/**
 * The scheduled reconcile (EventBridge, via the command queue): list the sessions kiro-remote holds
 * as active and send each one a {@link ReconcileCommand}. Not about one session: it has the fixed
 * group `reconcile` and the sub `scheduler`.
 */
export interface ReconcileAllCommand extends CommandBase {
  kind: "reconcileAll";
}

/**
 * Ask Kiro whether the session still exists, and close kiro-remote's record of it when Kiro
 * definitely says it does not (it was deleted outside kiro-remote). Grouped by session, so it runs
 * in order with the session's other commands.
 */
export interface ReconcileCommand extends CommandBase {
  kind: "reconcile";
}

export type Command =
  | LaunchCommand
  | PromptCommand
  | SteerCommand
  | CancelCommand
  | AnswerPermissionCommand
  | SetConfigCommand
  | DeleteCommand
  | AdoptCommand
  | ReconcileAllCommand
  | ReconcileCommand;

/** Abstraction over the SQS FIFO queue so the service stays pure and testable. */
export interface CommandQueue {
  enqueue(command: Command): Promise<void>;
}
