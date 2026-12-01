/**
 * What the deployment does with a session after its linked PR merges
 * (`GITHUB_AUTO_CLOSE_ON_MERGE`), and what a client can tell about it up front.
 *
 * The rules live in docs/github.md (`autoCloseOnMerge`). This module holds the
 * parts every reader shares, so the GitHub consumer's decision and the answer
 * the API and MCP give a client cannot drift apart.
 */

/** `off` keeps a merged session; `after_turn` deletes it once the post-merge turn completes. */
export type AutoCloseOnMerge = "off" | "after_turn";

/** Parse the env value: anything but `after_turn` is `off`. */
export function parseAutoCloseOnMerge(value: string | undefined): AutoCloseOnMerge {
  return value === "after_turn" ? "after_turn" : "off";
}

/** The slice of a PR link the decision reads. */
export interface LinkState {
  pr: string;
  prState: "open" | "closed" | "merged" | "unknown";
}

/**
 * The links that keep a session alive after a merge: a PR still `open`, or
 * `unknown` (a manual link starts there until GitHub reports it).
 */
export function openLinks<T extends LinkState>(links: readonly T[]): T[] {
  return links.filter((l) => l.prState === "open" || l.prState === "unknown");
}

/**
 * Whether a client should expect the deployment to delete the session once a
 * linked PR merges: the setting is `after_turn` and at least one linked PR is
 * open or unknown.
 *
 * An expectation, not a promise. The server decides after the post-merge turn:
 * a failed turn, a closed-unmerged PR, prompts still queued (the close waits
 * for the queue) or a PR still open after the merge each leave the session.
 */
export function closesOnMerge(setting: AutoCloseOnMerge, links: readonly LinkState[]): boolean {
  return setting === "after_turn" && openLinks(links).length > 0;
}

/** The server-owned facts a client reads from kiro_capabilities (separate from the kiro-cli caps). */
export interface ServerInfo {
  github: {
    /** The GitHub feature is deployed. */
    enabled: boolean;
    /** What happens to a session after the post-merge turn. Always `off` when the feature is off. */
    autoCloseOnMerge: AutoCloseOnMerge;
  };
}

/** Build {@link ServerInfo}: the setting only counts while the GitHub feature is deployed. */
export function serverInfo(input: {
  githubEnabled: boolean;
  autoCloseOnMerge: AutoCloseOnMerge | undefined;
}): ServerInfo {
  return {
    github: {
      enabled: input.githubEnabled,
      autoCloseOnMerge: input.githubEnabled ? (input.autoCloseOnMerge ?? "off") : "off",
    },
  };
}
