import type { RequestRecord } from "./log.ts";

/** What the HTTP side needs of the log, so a test can pass a list. */
export interface RequestLog {
  appendRequest(record: RequestRecord): void;
}
