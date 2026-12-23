import { AsyncLocalStorage } from "node:async_hooks";

/** What a tool call tells the HTTP layer about the request it is in. */
export interface RequestScope {
  /** The run a probe_open call opened. */
  openedRunId?: string;
}

export const requestScope = new AsyncLocalStorage<RequestScope>();
