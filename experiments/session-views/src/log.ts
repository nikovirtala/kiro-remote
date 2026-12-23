/**
 * The files of one start, under results/ (gitignored): `<start>.jsonl` has one
 * line per request, `<start>.runs.json` the runs. Neither holds a header other
 * than the user agent, or an address.
 */

import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Era, ExtensionsFrom } from "./detect.ts";
import type { Snapshot } from "./runs.ts";

export interface RequestRecord {
  receivedAt: string;
  answeredAt: string;
  method: string | undefined;
  tool: string | undefined;
  era: Era;
  clientName: string | undefined;
  clientVersion: string | undefined;
  extensions: string[];
  extensionsFrom: ExtensionsFrom;
  declaresApps: boolean;
  declaresTasks: boolean;
  userAgent: string | undefined;
  /** The view's run id; for probe_open, the run that call opened. */
  runId: string | undefined;
  step: string | undefined;
  caller: "view" | "model" | undefined;
  /** The client closed the connection before the answer was written. */
  abortedByClient: boolean;
}

export const RESULTS_DIR = join(import.meta.dirname, "..", "results");

/** `2026-12-23T19-20-00Z`: sortable, and safe in a file name. */
export function stamp(date: Date): string {
  return date
    .toISOString()
    .replace(/\.\d+Z$/, "Z")
    .replaceAll(":", "-");
}

export class ResultFiles {
  readonly requests: string;
  readonly runs: string;

  constructor(start: Date, dir = RESULTS_DIR) {
    mkdirSync(dir, { recursive: true });
    this.requests = join(dir, `${stamp(start)}.jsonl`);
    this.runs = join(dir, `${stamp(start)}.runs.json`);
  }

  appendRequest(record: RequestRecord): void {
    appendFileSync(this.requests, `${JSON.stringify(record)}\n`);
  }

  writeRuns(snapshot: Snapshot): void {
    writeFileSync(this.runs, JSON.stringify(snapshot, null, 2));
  }
}

export interface Loaded {
  snapshot: Snapshot;
  requests: RequestRecord[];
}

/** The files of the latest start, or `undefined` when there are none. */
export function loadLatest(dir = RESULTS_DIR): Loaded | undefined {
  let names: string[];
  try {
    names = readdirSync(dir)
      .filter((n) => n.endsWith(".runs.json"))
      .sort();
  } catch {
    return undefined;
  }
  const last = names.at(-1);
  if (!last) {
    return undefined;
  }
  const snapshot = JSON.parse(readFileSync(join(dir, last), "utf8")) as Snapshot;
  let requests: RequestRecord[] = [];
  try {
    requests = readFileSync(join(dir, last.replace(/\.runs\.json$/, ".jsonl")), "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as RequestRecord);
  } catch {
    // No request was logged: the report says so.
  }
  return { snapshot, requests };
}
