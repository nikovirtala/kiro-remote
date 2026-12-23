import assert from "node:assert/strict";
import { test } from "node:test";
import { APP_MIME, UI_EXTENSION } from "../src/detect.ts";
import type { RequestRecord } from "../src/log.ts";
import { buildReport } from "../src/report.ts";
import type { Run, RunEvent, Snapshot } from "../src/runs.ts";

const WORDS = {
  openStructured: "PROBE-AAAAAA",
  openText: "PROBE-BBBBBB",
  openMeta: "PROBE-CCCCCC",
  read: "PROBE-DDDDDD",
  readShared: "PROBE-EEEEEE",
  write: "PROBE-FFFFFF",
};
const NOTE = "PROBE-GGGGGG";
const SECRET = "Zx9Qv-secretpart-1234";
const ADDRESS = "https://quiet-river-1234.trycloudflare.com";

const t = (s: number) => new Date(Date.UTC(2026, 11, 23, 12, 0, s)).toISOString();
const ev = (s: number, kind: string, data: Record<string, unknown>): RunEvent => ({
  at: t(s),
  kind,
  step: undefined,
  data,
});

function req(s: number, over: Partial<RequestRecord>): RequestRecord {
  return {
    receivedAt: t(s),
    answeredAt: t(s + 0.2),
    method: "tools/call",
    tool: undefined,
    era: "2025",
    clientName: undefined,
    clientVersion: undefined,
    extensions: [],
    extensionsFrom: "none",
    declaresApps: false,
    declaresTasks: false,
    userAgent: "ua/1",
    runId: undefined,
    step: undefined,
    caller: undefined,
    abortedByClient: false,
    ...over,
  };
}

const requests: RequestRecord[] = [
  req(1, {
    method: "initialize",
    clientName: "claude-ai",
    clientVersion: "1.0",
    extensions: [UI_EXTENSION],
    extensionsFrom: "initialize",
    declaresApps: true,
  }),
  req(2, { method: "tools/list" }),
  req(3, { tool: "probe_open", runId: "r1", caller: "model" }),
  req(500, { tool: "probe_report", caller: "model" }),
];

function run(events: RunEvent[]): Run {
  return { id: "r1", createdAt: t(3), words: WORDS, noteWord: NOTE, events };
}

const progress = (s: number, step: string) => ev(s, "progress", { step });

function report(events: RunEvent[], reports: Snapshot["reports"] = [], reqs = requests): string {
  return buildReport({ startedAt: t(0), runs: [run(events)], reports }, reqs);
}

const row = (md: string, name: string): string => {
  const line = md.split("\n").find((l) => l.startsWith(`| ${name}`));
  assert.ok(line, `row ${name}`);
  return line;
};

test("Q-1 reads the declaration from initialize and says the design's rule would not show the view", () => {
  const md = report([ev(10, "host", { name: "Claude", version: "1" })]);
  assert.match(row(md, "Protocol era"), /2025/);
  assert.match(row(md, "Client"), /claude-ai 1\.0/);
  assert.match(
    row(md, "Extensions on initialize"),
    /io\.modelcontextprotocol\/ui \(initialize\); MCP Apps: yes/,
  );
  assert.match(row(md, "Extensions on server/discover"), /not seen/);
  assert.match(row(md, "Extensions on tools/list"), /no capabilities in the request/);
  assert.match(
    row(md, "The design's rule"),
    /No: declared on initialize only.*the host did show the view/,
  );
});

test("Q-1 says yes when tools/list itself carried the declaration", () => {
  const modern = [
    req(1, {
      method: "server/discover",
      era: "2026-07-28",
      extensions: [UI_EXTENSION],
      extensionsFrom: "envelope",
      declaresApps: true,
    }),
    req(2, {
      method: "tools/list",
      era: "2026-07-28",
      extensions: [UI_EXTENSION],
      extensionsFrom: "envelope",
      declaresApps: true,
    }),
    req(3, { tool: "probe_open", runId: "r1", caller: "model", era: "2026-07-28" }),
  ];
  const md = report([], [], modern);
  assert.match(row(md, "The design's rule"), /Yes: tools\/list carried the declaration/);
  assert.match(row(md, "Extensions on tools/list"), /\(envelope\); MCP Apps: yes/);
  assert.equal(APP_MIME, "text/html;profile=mcp-app");
});

test("a skipped step, and a step never reached, are Not measured", () => {
  const md = report([
    progress(11, "s1"),
    ev(12, "calls", { step: "s1", tool: "probe_read", n: 20, ok: 20, refused: 0 }),
    ev(13, "calls", { step: "s1", tool: "probe_read_shared", n: 5, ok: 5, refused: 0 }),
    ev(14, "answer", { q: "q1", a: "no" }),
    progress(15, "s2"),
    ev(16, "skip", { step: "s2" }),
    progress(17, "s3"),
    ev(18, "answer", { q: "q3", a: "every" }),
  ]);
  assert.match(row(md, "probe_read, probe_read_shared"), /\| no \|$/);
  assert.match(row(md, "probe_write: did Claude"), /Not measured \(skipped\)/);
  assert.match(row(md, "probe_delete"), /every time/);
  assert.match(row(md, "probe_write_shared: did"), /Not measured \(step not reached\)/);
  assert.match(row(md, "probe_task: how"), /Not measured \(step not reached\)/);
  assert.match(row(md, "The view kept its place"), /Not measured \(step not reached\)/);
  assert.match(row(md, "Longest approval"), /Not measured \(step not reached\)/);
});

test("a step that was not needed is said so, not called not measured", () => {
  const md = report([progress(11, "s6"), ev(12, "skip", { step: "s6", reason: "not-needed" })]);
  assert.match(row(md, "Longest approval"), /Not needed/);
});

test("a host that refuses the note is reported as refused, and the word is not blamed on the model", () => {
  const md = report(
    [
      progress(20, "s9"),
      ev(21, "note", {
        word: NOTE,
        updateContext: "refused",
        updateError: "denied",
        message: "refused",
        messageError: "denied",
        messageAt: t(22),
      }),
      ev(23, "answer", { q: "q9a", a: "no" }),
    ],
    [{ at: t(600), words: [WORDS.openText] }],
  );
  assert.match(row(md, "ui/update-model-context note"), /refused by the host/);
  assert.match(row(md, "Did Claude answer by itself"), /refused the message/);
  assert.match(row(md, "Did Claude ask before"), /\| no \|$/);
  // The model did report, so the other ways are decided by its list.
  assert.match(row(md, "probe_open: text content"), /\| seen \|$/);
  assert.match(row(md, "probe_open: structuredContent"), /\| not reported \|$/);
});

test("a word is seen when reported, not reported otherwise, and never 'not sent'", () => {
  const events = [
    progress(11, "s1"),
    ev(12, "calls", { step: "s1", tool: "probe_read", n: 20, ok: 20, refused: 0 }),
    ev(13, "calls", { step: "s1", tool: "probe_read_shared", n: 5, ok: 5, refused: 0 }),
    progress(14, "s9"),
    ev(15, "note", { word: NOTE, updateContext: "ok", message: "ok", messageAt: t(16) }),
  ];
  const md = report(events, [{ at: t(600), words: [WORDS.read, NOTE] }]);
  assert.match(row(md, "probe_read result"), /\| seen \|$/);
  assert.match(row(md, "probe_read_shared result"), /\| not reported \|$/);
  assert.match(row(md, "ui/update-model-context note"), /\| seen \|$/);
  assert.match(
    row(md, "Ways the model reported"),
    /probe_read result; ui\/update-model-context note/,
  );
  assert.match(
    row(md, "Did Claude answer by itself"),
    /Yes: probe_report was called 484\.0 s after the message/,
  );
  assert.ok(!/not sent/i.test(md));
});

test("with no report from the model the words are Not measured, not 'not reported'", () => {
  const md = report([], [], requests.slice(0, 3));
  assert.match(row(md, "probe_open: text content"), /Not measured \(the model made no report\)/);
});

test("an empty list from the model is an answer: every delivered word is not reported", () => {
  const md = report([], [{ at: t(600), words: [] }]);
  assert.match(row(md, "probe_open: _meta"), /\| not reported \|$/);
});

test("task timing, late approval, off-screen calls and probe_slow are read from what was measured", () => {
  const md = report(
    [
      progress(30, "s5"),
      ev(31, "task", { outcome: "ok", seconds: 30.4, handle: false, way: "task" }),
      progress(40, "s6"),
      ev(41, "late", { waitedS: 74.2, outcome: "ok", asked: true }),
      progress(50, "s7"),
      ev(51, "offscreen", {
        observerHidden: 1,
        visibilityHidden: 0,
        reads: 4,
        hidden: [{ from: t(60), to: t(80) }],
      }),
      progress(90, "s8"),
      ev(91, "away", { pressedAt: t(91) }),
      ev(130, "resume", { from: "s8" }),
      ev(131, "answer", { q: "q8", a: "reloaded" }),
    ],
    [],
    [
      ...requests,
      req(55, { tool: "probe_read", runId: "r1", step: "s7", caller: "view" }),
      req(65, { tool: "probe_read", runId: "r1", step: "s7", caller: "view" }),
      req(92, {
        tool: "probe_slow",
        runId: "r1",
        step: "s8",
        caller: "view",
        answeredAt: t(112),
        abortedByClient: true,
      }),
    ],
  );
  assert.match(row(md, "probe_task: how"), /as a task/);
  assert.match(row(md, "probe_task: when"), /When the task ended \(30\.4 s\)/);
  assert.match(row(md, "Longest approval"), /74 s \(the call still worked\)/);
  assert.match(
    row(md, "Calls that reached"),
    /\| 1 \(the view made 4 reads; observer said hidden 1 times/,
  );
  assert.match(
    row(md, "probe_slow"),
    /Arrived 1\.0 s after the press; answered after 20\.0 s; the client had closed the connection by then: yes/,
  );
  assert.match(
    row(md, "The view kept its place"),
    /reloaded 1 time\(s\).*step s8.*opened it again/,
  );
});

test("the report holds no address, no random path and no marked word", () => {
  const md = report(
    [
      progress(11, "s2"),
      ev(12, "calls", {
        step: "s2",
        tool: "probe_write",
        n: 2,
        ok: 0,
        refused: 2,
        firstError: `failed at ${ADDRESS}/mcp/${SECRET} with ${WORDS.write}`,
      }),
      progress(20, "s9"),
      ev(21, "note", {
        word: NOTE,
        updateContext: "refused",
        updateError: `${ADDRESS}`,
        message: "ok",
        messageAt: t(22),
      }),
    ],
    [{ at: t(600), words: Object.values(WORDS) }],
  );
  for (const bad of [...Object.values(WORDS), NOTE, SECRET, "trycloudflare", "/mcp/"]) {
    assert.ok(!md.includes(bad), `report holds ${bad}`);
  }
  assert.match(md, /probe_write: 2 of 2/);
});

test("a start with no run says so", () => {
  const md = buildReport({ startedAt: t(0), runs: [], reports: [] }, []);
  assert.match(md, /No run was opened/);
});

test("a report made in a later run does not count for an earlier one", () => {
  const second = { ...run([]), id: "r2", createdAt: t(400) };
  const md = buildReport(
    { startedAt: t(0), runs: [run([]), second], reports: [{ at: t(500), words: [] }] },
    [...requests, req(400, { tool: "probe_open", runId: "r2", caller: "model" })],
  );
  assert.match(
    row(md, "probe_open: _meta"),
    /\| Not measured \(the model made no report\) \| not reported \|$/,
  );
});

test("every client that asked is listed, also one that Q-1 can't match to a run", () => {
  const md = report([], [], [...requests, req(5, { method: "tools/list", userAgent: "other/2" })]);
  assert.match(md, /\| tools\/list \| 2025 \| no name given \| other\/2 \|/);
});
