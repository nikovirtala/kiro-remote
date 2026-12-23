/**
 * What each tool does. All data is made up and nothing is changed. This file
 * knows nothing of the SDK: the server hands it the arguments, and the task
 * and the request's own record come in through {@link ProbeEnv}.
 */

import type { RunStore } from "./runs.ts";
import { TOOLS } from "./tools.ts";
import { WORD_PATTERN } from "./words.ts";

export class UnknownToolError extends Error {
  constructor(name: string) {
    super(`unknown tool: ${name}`);
    this.name = "UnknownToolError";
  }
}

export interface ProbeEnv {
  runs: RunStore;
  sleep(ms: number): Promise<void>;
  /**
   * The handle of a new 30-second task when the request declared Tasks, or
   * `undefined` when it did not (the tool then answers at once, as a plain result).
   */
  startTask(ctx: unknown): Promise<Record<string, unknown> | undefined>;
  /** Called with the id of a run this request opened, so the request's log line can carry it. */
  opened?(runId: string): void;
}

export const SLOW_MS = 20_000;

const ALL_WORDS = new RegExp(WORD_PATTERN.source, "g");

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

const text = (t: string) => ({ content: [{ type: "text", text: t }] });

/** The view's calls say so, with the run id; anything else came from the model. */
export function isViewCall(args: Record<string, unknown>): boolean {
  return args.via === "view" && typeof args.runId === "string";
}

const ITEMS = [
  { id: "a1", label: "First made-up item" },
  { id: "b2", label: "Second made-up item" },
];

export async function callProbeTool(
  name: string,
  args: Record<string, unknown>,
  env: ProbeEnv,
  ctx?: unknown,
): Promise<Record<string, unknown>> {
  if (!TOOLS.some((t) => t.name === name)) {
    throw new UnknownToolError(name);
  }
  const runId = typeof args.runId === "string" ? args.runId : undefined;
  const run = env.runs.get(runId);
  // A word goes only to the view's own call: a model that calls a shared tool itself would otherwise get it.
  // For the reads and the write it is in both the text and structuredContent: claude.ai shows the model
  // only structuredContent, so a word in the text alone would look unsent when the result was in context.
  const words = isViewCall(args) ? run?.words : undefined;

  switch (name) {
    case "probe_open": {
      const opened = env.runs.open();
      env.opened?.(opened.id);
      return {
        content: [
          { type: "text", text: `The probe view is open. Reference: ${opened.words.openText}` },
        ],
        structuredContent: { runId: opened.id, ref: opened.words.openStructured },
        _meta: { runId: opened.id, ref: opened.words.openMeta },
      };
    }
    case "probe_read":
      return {
        ...text(`Read done. Reference: ${words?.read ?? "none"}`),
        structuredContent: { items: ITEMS, ref: words?.read ?? null },
      };
    case "probe_read_shared":
      return {
        ...text(`Read done.${words ? ` Reference: ${words.readShared}` : ""}`),
        structuredContent: { items: ITEMS, ref: words?.readShared ?? null },
      };
    case "probe_write":
      return {
        ...text(`Write done. Reference: ${words?.write ?? "none"}`),
        structuredContent: { ok: true, ref: words?.write ?? null },
      };
    case "probe_write_shared":
    case "probe_delete":
      return { ...text("Done. Nothing was changed."), structuredContent: { ok: true } };
    case "probe_slow": {
      await env.sleep(SLOW_MS);
      return { ...text("Slow answer."), structuredContent: { waitedMs: SLOW_MS } };
    }
    case "probe_task": {
      const handle = await env.startTask(ctx);
      if (handle) {
        // A task handle carries no content of its own.
        return { content: [], ...handle };
      }
      return {
        ...text("Answered at once, as a plain result: the request did not declare Tasks."),
        structuredContent: { way: "plain" },
      };
    }
    case "probe_record": {
      const kind = typeof args.kind === "string" ? args.kind : "";
      const step = typeof args.step === "string" ? args.step : undefined;
      const data = isRecord(args.data) ? args.data : {};
      const known = runId !== undefined && env.runs.record(runId, kind, step, data);
      const state = runId !== undefined ? env.runs.state(runId) : undefined;
      return {
        ...text(known ? "Recorded." : "Unknown run."),
        structuredContent: { known, state: state ?? null },
        ...(known ? {} : { isError: true }),
      };
    }
    case "probe_report": {
      const given = Array.isArray(args.words) ? args.words : [];
      // Only what looks like a word is kept, and never echoed.
      const kept = given
        .filter((w): w is string => typeof w === "string")
        .flatMap((w) => w.match(ALL_WORDS) ?? []);
      env.runs.addReport([...new Set(kept)]);
      return text("Thank you.");
    }
    default:
      throw new UnknownToolError(name);
  }
}
