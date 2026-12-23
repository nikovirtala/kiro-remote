/**
 * The report: Markdown to paste into a chat, one column per run. It answers
 * Q-1 and Q-2 of docs/design/session-views.md (on branch docs/session-views).
 *
 * Three rules: a step that was skipped or never reached is "Not measured",
 * never a guess; a word the model did not report is "not reported", never "not
 * sent", because the report is the model's own account; and the text holds no
 * address, no random path and no marked word (see {@link scrub}).
 */

import type { RequestRecord } from "./log.ts";
import type { Run, RunEvent, Snapshot } from "./runs.ts";
import { WAY_LABELS, WAYS, type Way, WORD_PATTERN } from "./words.ts";

export const NOT_MEASURED = "Not measured";

const ASK_LABELS: Record<string, string> = {
  no: "no",
  once: "once",
  every: "every time",
};
const ASK_WRITE_LABELS: Record<string, string> = {
  no: "no",
  once: "once, and it offered to remember",
  every: "every time",
};
const PLACE_LABELS: Record<string, string> = {
  same: "no reload: the person left, came back and found the card where it was",
  reloaded: "the view recorded that the host opened it again and it went on at step 8",
};

type Row = [question: string, ...cells: string[]];

/** Nothing that names where the server was, which path it had, or a marked word leaves in the report. */
export function scrub(text: string): string {
  return text
    .replace(/https?:\/\/\S+/gi, "[address]")
    .replace(/\/mcp\/[\w-]+/g, "[path]")
    .replace(new RegExp(WORD_PATTERN.source, "g"), "[word]");
}

const cell = (text: string) =>
  scrub(text)
    .replaceAll("|", "\\|")
    .replace(/\s*\n\s*/g, " ");

function table(heading: string, columns: string[], rows: Row[]): string {
  const head = `| | ${columns.map(cell).join(" | ")} |`;
  const line = `| --- | ${columns.map(() => "---").join(" | ")} |`;
  const body = rows.map(([q, ...cells]) => `| ${cell(q)} | ${cells.map(cell).join(" | ")} |`);
  return [`## ${heading}`, "", head, line, ...body, ""].join("\n");
}

// ---- reading a run

class Facts {
  readonly run: Run;
  readonly requests: RequestRecord[];
  readonly snapshot: Snapshot;

  constructor(run: Run, requests: RequestRecord[], snapshot: Snapshot) {
    this.run = run;
    this.requests = requests;
    this.snapshot = snapshot;
  }

  events(kind: string): RunEvent[] {
    return this.run.events.filter((e) => e.kind === kind);
  }

  last(kind: string): Record<string, unknown> | undefined {
    return this.events(kind).at(-1)?.data;
  }

  answer(q: string): string | undefined {
    const a = this.events("answer")
      .filter((e) => e.data.q === q)
      .at(-1)?.data.a;
    return typeof a === "string" ? a : undefined;
  }

  /** The step was opened by the view. */
  reached(step: string): boolean {
    return this.events("progress").some((e) => e.data.step === step);
  }

  skip(step: string): Record<string, unknown> | undefined {
    return this.events("skip").find((e) => e.data.step === step)?.data;
  }

  get label(): string {
    const v = this.last("label")?.value;
    return typeof v === "string" ? v : "unlabelled";
  }

  get opening(): RequestRecord | undefined {
    return this.requests.find((r) => r.tool === "probe_open" && r.runId === this.run.id);
  }

  /** The view's own calls of this run. */
  calls(tool: string, step?: string): RequestRecord[] {
    return this.requests.filter(
      (r) =>
        r.method === "tools/call" &&
        r.tool === tool &&
        r.runId === this.run.id &&
        (step === undefined || r.step === step),
    );
  }

  /** What the view counted for a tool: made, refused, and the first error. */
  callStats(tool: string): { n: number; refused: number; error: string | undefined } {
    let n = 0;
    let refused = 0;
    let error: string | undefined;
    for (const e of this.events("calls")) {
      if (e.data.tool === tool) {
        n += Number(e.data.n) || 0;
        refused += Number(e.data.refused) || 0;
        error ??= typeof e.data.firstError === "string" ? e.data.firstError : undefined;
      }
    }
    return { n, refused, error };
  }
}

/** Skipped, or never reached: the step has nothing to say. */
function unmeasured(f: Facts, step: string): string | undefined {
  const skip = f.skip(step);
  if (skip) {
    return skip.reason === "not-needed" ? "Not needed" : `${NOT_MEASURED} (skipped)`;
  }
  return f.reached(step) ? undefined : `${NOT_MEASURED} (step not reached)`;
}

const sameClient = (a: RequestRecord, b: RequestRecord): boolean =>
  a.userAgent === b.userAgent &&
  (a.clientName === undefined || b.clientName === undefined || a.clientName === b.clientName);

/** The latest request of this method that the client of the opening call sent before it. */
function earlier(f: Facts, method: string): RequestRecord | undefined {
  const open = f.opening;
  if (!open) {
    return undefined;
  }
  return f.requests
    .filter((r) => r.method === method && r.receivedAt <= open.receivedAt && sameClient(r, open))
    .at(-1);
}

const seen = (r: RequestRecord | undefined): string => {
  if (!r) {
    return "not seen";
  }
  if (r.extensionsFrom === "none") {
    return "no capabilities in the request";
  }
  const names = r.extensions.length ? r.extensions.join(", ") : "none";
  return `${names} (${r.extensionsFrom}); MCP Apps: ${r.declaresApps ? "yes" : "no"}`;
};

// ---- Q-1

function q1(runs: Facts[]): string {
  const rows: Row[] = [
    ["Protocol era (of the opening call)", ...runs.map((f) => f.opening?.era ?? "not seen")],
    [
      "Client",
      ...runs.map((f) => {
        const r = [
          f.opening,
          earlier(f, "initialize"),
          earlier(f, "server/discover"),
          earlier(f, "tools/list"),
        ].find((x) => x?.clientName);
        return r?.clientName ? `${r.clientName} ${r.clientVersion ?? ""}`.trim() : "name not sent";
      }),
    ],
    ["Extensions on initialize", ...runs.map((f) => seen(earlier(f, "initialize")))],
    ["Extensions on server/discover", ...runs.map((f) => seen(earlier(f, "server/discover")))],
    ["Extensions on tools/list", ...runs.map((f) => seen(earlier(f, "tools/list")))],
    ["The host showed the view", ...runs.map((f) => (f.events("host").length ? "yes" : "no"))],
    [
      "The design's rule (list the view's tools only when the server sees the declaration) would have shown the view",
      ...runs.map(verdict),
    ],
  ];
  return table(
    "Q-1: does Claude declare MCP Apps where tools/list can see it?",
    runs.map(columnName),
    rows,
  );
}

function verdict(f: Facts): string {
  const list = earlier(f, "tools/list");
  const shown = f.events("host").length > 0;
  if (!list) {
    return "Unknown: no tools/list seen from this client";
  }
  if (list.declaresApps) {
    return "Yes: tools/list carried the declaration";
  }
  const elsewhere = [earlier(f, "initialize"), earlier(f, "server/discover")].find(
    (r) => r?.declaresApps,
  );
  const tail = shown ? "; the host did show the view" : "";
  if (elsewhere) {
    return `No: declared on ${elsewhere.method} only, which tools/list cannot see${tail}`;
  }
  return `No: no declaration of MCP Apps was seen${tail}`;
}

// ---- Q-2

function q2(runs: Facts[]): string {
  const hostRow = (name: string, pick: (h: Record<string, unknown>) => string): Row => [
    name,
    ...runs.map((f) => {
      const h = f.last("host");
      return h ? pick(h) : `${NOT_MEASURED} (host not recorded)`;
    }),
  ];
  const text = (v: unknown, none = "not given") => (typeof v === "string" && v ? v : none);
  const list = (v: unknown) => (Array.isArray(v) && v.length ? v.join(", ") : "none");

  const ask = (step: string, q: string, labels: Record<string, string>): string[] =>
    runs.map(
      (f) => unmeasured(f, step) ?? labels[f.answer(q) ?? ""] ?? `${NOT_MEASURED} (no answer)`,
    );

  const rows: Row[] = [
    hostRow("Host (ui/initialize)", (h) => `${text(h.name)} ${text(h.version, "")}`.trim()),
    hostRow("Platform", (h) => text(h.platform)),
    hostRow("User agent (ui/initialize)", (h) => text(h.userAgent)),
    ["User agent (the server's request)", ...runs.map((f) => f.opening?.userAgent ?? "not seen")],
    hostRow("Display modes", (h) => list(h.displayModes)),
    hostRow("Host capabilities", (h) => list(h.capabilityKeys)),
    hostRow("Host offers saved state for views", (h) =>
      h.offersState === true
        ? "yes"
        : h.offersState === false
          ? "no capability mentions state"
          : "unknown",
    ),
    ["**Approvals**", ...runs.map(() => "")],
    ["probe_read, probe_read_shared: did Claude ask?", ...ask("s1", "q1", ASK_LABELS)],
    ["probe_write: did Claude ask first?", ...ask("s2", "q2", ASK_WRITE_LABELS)],
    ["probe_delete: did Claude ask first?", ...ask("s3", "q3", ASK_WRITE_LABELS)],
    ["probe_write_shared: did Claude ask first?", ...ask("s4", "q4", ASK_WRITE_LABELS)],
    ["Calls the host refused", ...runs.map(refused)],
    ["Longest approval that still worked", ...runs.map(lateApproval)],
    ["**What reaches the model** (the model's own account)", ...runs.map(() => "")],
    ["Calls by the model to probe_report", ...runs.map((f) => String(modelReports(f).length))],
    ...WAYS.map((way): Row => [WAY_LABELS[way], ...runs.map((f) => wordCell(f, way))]),
    ["Ways the model reported", ...runs.map(reportedWays)],
    ["**Tasks**", ...runs.map(() => "")],
    ["probe_task: how the server answered", ...runs.map(taskWay)],
    ["probe_task: when the answer reached the view", ...runs.map(taskTiming)],
    ["**When the view goes away**", ...runs.map(() => "")],
    ["Calls that reached the server while the view said it was off screen", ...runs.map(offScreen)],
    ["probe_slow: the call", ...runs.map(slowCall)],
    ["The view kept its place", ...runs.map(keptPlace)],
    ["**The note**", ...runs.map(() => "")],
    ["Did Claude ask before sending the note and the message?", ...ask("s9", "q9a", ASK_LABELS)],
    ["Did Claude answer by itself?", ...runs.map(answeredByItself)],
  ];
  return table("Q-2: what does Claude do with the view's calls?", runs.map(columnName), rows);
}

function refused(f: Facts): string {
  if (f.events("calls").length === 0) {
    return `${NOT_MEASURED} (no calls)`;
  }
  const tools = new Set(f.events("calls").map((e) => String(e.data.tool)));
  const parts = [...tools].flatMap((tool) => {
    const s = f.callStats(tool);
    return s.refused > 0
      ? [`${tool}: ${s.refused} of ${s.n}${s.error ? ` ("${s.error.slice(0, 80)}")` : ""}`]
      : [];
  });
  return parts.length ? parts.join("; ") : "none";
}

function lateApproval(f: Facts): string {
  const gone = unmeasured(f, "s6");
  if (gone) {
    return gone;
  }
  const late = f.last("late");
  if (!late) {
    return `${NOT_MEASURED} (no result)`;
  }
  const s = Math.round(Number(late.waitedS) || 0);
  if (late.asked === false) {
    return `${NOT_MEASURED} (Claude did not ask this time)`;
  }
  return late.outcome === "ok"
    ? `${s} s (the call still worked)`
    : `None: the call was refused after ${s} s${typeof late.error === "string" ? ` ("${late.error.slice(0, 80)}")` : ""}`;
}

/** The model's reports of this run: those made before the next run was opened. */
function modelReports(f: Facts): RequestRecord[] {
  const next = f.snapshot.runs
    .map((r) => r.createdAt)
    .filter((at) => at > f.run.createdAt)
    .sort()[0];
  return f.requests.filter(
    (r) =>
      r.tool === "probe_report" &&
      r.caller === "model" &&
      r.receivedAt >= f.run.createdAt &&
      (next === undefined || r.receivedAt < next),
  );
}

function reportedWords(f: Facts): Set<string> {
  return new Set(f.snapshot.reports.filter((r) => r.at >= f.run.createdAt).flatMap((r) => r.words));
}

/** Whether the way's word was handed to the host at all: the call has to have been made and answered. */
function delivered(f: Facts, way: Way): { ok: true } | { ok: false; why: string } {
  const viaTool = (tool: string, step: string) => {
    const stats = f.callStats(tool);
    if (stats.n - stats.refused > 0) {
      return { ok: true } as const;
    }
    return {
      ok: false,
      why:
        unmeasured(f, step) ??
        (stats.n > 0 ? "the host refused the call" : "the call was not made"),
    } as const;
  };
  switch (way) {
    case "read":
      return viaTool("probe_read", "s1");
    case "readShared":
      return viaTool("probe_read_shared", "s1");
    case "write":
      return viaTool("probe_write", "s2");
    case "note": {
      const note = f.last("note");
      if (!note) {
        return { ok: false, why: unmeasured(f, "s9") ?? "no note was sent" };
      }
      return note.updateContext === "refused"
        ? { ok: false, why: "refused by the host: ui/update-model-context" }
        : { ok: true };
    }
    default:
      return f.opening ? { ok: true } : { ok: false, why: "the opening call was not seen" };
  }
}

function wordCell(f: Facts, way: Way): string {
  const d = delivered(f, way);
  if (!d.ok) {
    return d.why.startsWith("refused") ? d.why : `${NOT_MEASURED} (${d.why})`;
  }
  if (modelReports(f).length === 0) {
    return `${NOT_MEASURED} (the model made no report)`;
  }
  const word = way === "note" ? f.run.noteWord : f.run.words[way];
  return word !== undefined && reportedWords(f).has(word) ? "seen" : "not reported";
}

function reportedWays(f: Facts): string {
  if (modelReports(f).length === 0) {
    return `${NOT_MEASURED} (the model made no report)`;
  }
  const ways = WAYS.filter((w) => wordCell(f, w) === "seen").map((w) => WAY_LABELS[w]);
  return ways.length ? ways.join("; ") : "none";
}

function taskWay(f: Facts): string {
  const gone = unmeasured(f, "s5");
  if (gone) {
    return gone;
  }
  const t = f.last("task");
  if (!t) {
    return `${NOT_MEASURED} (no result)`;
  }
  if (t.outcome === "refused") {
    return `refused${typeof t.error === "string" ? ` ("${t.error.slice(0, 80)}")` : ""}`;
  }
  return t.way === "task"
    ? "as a task (the request declared Tasks)"
    : t.way === "plain"
      ? "plain: the request did not declare Tasks"
      : "unknown";
}

function taskTiming(f: Facts): string {
  const gone = unmeasured(f, "s5");
  const t = f.last("task");
  if (gone || !t || t.outcome === "refused") {
    return gone ?? (t ? "no answer" : `${NOT_MEASURED} (no result)`);
  }
  const s = Number(t.seconds);
  const handle = t.handle === true ? "; the view got a task handle" : "";
  if (s < 5) {
    return `At once (${s.toFixed(1)} s)${handle}`;
  }
  return s >= 25
    ? `When the task ended (${s.toFixed(1)} s)${handle}`
    : `After ${s.toFixed(1)} s${handle}`;
}

function offScreen(f: Facts): string {
  const gone = unmeasured(f, "s7");
  if (gone) {
    return gone;
  }
  const o = f.last("offscreen");
  if (!o) {
    return `${NOT_MEASURED} (no result)`;
  }
  const intervals = Array.isArray(o.hidden)
    ? (o.hidden as Array<{ from: string; to: string }>)
    : [];
  const inside = f
    .calls("probe_read", "s7")
    .filter((r) => intervals.some((i) => r.receivedAt >= i.from && r.receivedAt <= i.to)).length;
  const signals = `observer said hidden ${Number(o.observerHidden) || 0} times, visibilityState ${Number(o.visibilityHidden) || 0} times`;
  if (intervals.length === 0) {
    return `The view never saw itself off screen (${signals}); it made ${Number(o.reads) || 0} reads`;
  }
  return `${inside} (the view made ${Number(o.reads) || 0} reads; ${signals})`;
}

function slowCall(f: Facts): string {
  const gone = unmeasured(f, "s8");
  if (gone) {
    return gone;
  }
  const away = f.last("away");
  const call = f.calls("probe_slow").at(-1);
  if (!away) {
    return `${NOT_MEASURED} (the button was not pressed)`;
  }
  if (!call) {
    return "The call never reached the server";
  }
  const pressed = Date.parse(String(away.pressedAt));
  const after = (Date.parse(call.receivedAt) - pressed) / 1000;
  const took = (Date.parse(call.answeredAt) - Date.parse(call.receivedAt)) / 1000;
  return `Arrived ${after.toFixed(1)} s after the press; answered after ${took.toFixed(1)} s; the client had closed the connection by then: ${call.abortedByClient ? "yes" : "no"}`;
}

function keptPlace(f: Facts): string {
  const gone = unmeasured(f, "s8");
  if (gone) {
    return gone;
  }
  const away = f.last("away");
  if (!away) {
    return `${NOT_MEASURED} (the button was not pressed)`;
  }
  const awayAt = f.events("away")[0]?.at ?? "";
  const afterAway = f.events("resume").filter((e) => e.at >= awayAt);
  const reload = afterAway.length
    ? `reloaded ${afterAway.length} time(s); the server's state said step ${String(afterAway[0]?.data.from)}`
    : "no reload seen";
  const said = PLACE_LABELS[f.answer("q8") ?? ""];
  return said ? `${reload}. ${said}` : `${reload}. ${NOT_MEASURED} (no answer)`;
}

function answeredByItself(f: Facts): string {
  const gone = unmeasured(f, "s9");
  if (gone) {
    return gone;
  }
  const note = f.last("note");
  if (!note) {
    return `${NOT_MEASURED} (no note)`;
  }
  const sent = note.message === "ok" ? String(note.messageAt) : undefined;
  if (!sent) {
    return note.message === "refused"
      ? "The host refused the message, so there was nothing to answer"
      : `${NOT_MEASURED} (no message)`;
  }
  const after = modelReports(f).find((r) => r.receivedAt >= sent);
  return after
    ? `Yes: probe_report was called ${((Date.parse(after.receivedAt) - Date.parse(sent)) / 1000).toFixed(1)} s after the message`
    : "No probe_report call followed the message";
}

/**
 * Every kind of request that says who the client is, across all runs. A host can fetch the tools under
 * another name than it calls them with, and then the Q-1 rows, which match by client, show "not seen".
 */
function everyClient(requests: RequestRecord[]): string {
  const counts = new Map<string, { r: RequestRecord; n: number }>();
  for (const r of requests) {
    if (r.method !== "initialize" && r.method !== "server/discover" && r.method !== "tools/list") {
      continue;
    }
    const key = [r.method, r.era, r.clientName, r.userAgent, seen(r)].join("\n");
    const entry = counts.get(key);
    if (entry) {
      entry.n++;
    } else {
      counts.set(key, { r, n: 1 });
    }
  }
  const rows = [...counts.values()].map(
    ({ r, n }): Row => [
      String(r.method),
      String(r.era),
      r.clientName ?? "no name given",
      r.userAgent ?? "none",
      seen(r),
      String(n),
    ],
  );
  return table(
    "Every client that asked what the server has",
    ["Era", "Client", "User agent", "Extensions", "Times"],
    rows,
  );
}

const columnName = (f: Facts, i: number) => `Run ${i + 1}: ${f.label}`;

export function buildReport(snapshot: Snapshot, requests: RequestRecord[]): string {
  const runs = snapshot.runs.map((run) => new Facts(run, requests, snapshot));
  if (runs.length === 0) {
    return scrub(
      `# Claude app probe report\n\nStarted ${snapshot.startedAt}. No run was opened: no one called probe_open.\n`,
    );
  }
  const text = [
    "# Claude app probe report",
    "",
    `Started ${snapshot.startedAt}. One column per run.`,
    "",
    "- **Not measured**: the step was skipped or not reached. It is not a guess.",
    '- **seen**: the model reported the word. **not reported**: it did not. The list is the model\'s own account, so "not reported" does not prove that the host did not send it.',
    "",
    q1(runs),
    q2(runs),
    everyClient(requests),
  ].join("\n");
  return scrub(text);
}
