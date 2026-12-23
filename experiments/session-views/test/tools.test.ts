import assert from "node:assert/strict";
import { test } from "node:test";
import { callProbeTool, isViewCall, type ProbeEnv } from "../src/handlers.ts";
import { RunStore } from "../src/runs.ts";
import { listWireTools, VIEW_URI } from "../src/tools.ts";
import { WORD_PATTERN } from "../src/words.ts";

interface Wire {
  name: string;
  description: string;
  annotations: Record<string, boolean>;
  _meta: { ui: { visibility: string[]; resourceUri?: string }; "ui/resourceUri"?: string };
}
const wire = Object.fromEntries((listWireTools() as unknown as Wire[]).map((t) => [t.name, t]));

test("annotations and visibility as sent over the wire match the brief", () => {
  const table: Record<string, { visibility: string[]; readOnly?: boolean; destructive?: boolean }> =
    {
      probe_open: { visibility: ["model", "app"], readOnly: true },
      probe_read: { visibility: ["app"], readOnly: true },
      probe_write: { visibility: ["app"], readOnly: false },
      probe_delete: { visibility: ["app"], destructive: true },
      probe_read_shared: { visibility: ["model", "app"], readOnly: true },
      probe_write_shared: { visibility: ["model", "app"], readOnly: false },
      probe_slow: { visibility: ["app"] },
      probe_task: { visibility: ["app"] },
      probe_record: { visibility: ["app"] },
      probe_report: { visibility: ["model"] },
    };
  assert.deepEqual(Object.keys(wire).sort(), Object.keys(table).sort());
  for (const [name, want] of Object.entries(table)) {
    const tool = wire[name] as Wire;
    assert.deepEqual(tool._meta.ui.visibility, want.visibility, name);
    if (want.readOnly !== undefined) {
      assert.equal(tool.annotations.readOnlyHint, want.readOnly, name);
    }
    if (want.destructive !== undefined) {
      assert.equal(tool.annotations.destructiveHint, want.destructive, name);
    }
  }
  // Only the opener carries the view's address, in both spellings.
  assert.equal((wire.probe_open as Wire)._meta.ui.resourceUri, VIEW_URI);
  assert.equal((wire.probe_open as Wire)._meta["ui/resourceUri"], VIEW_URI);
  assert.equal((wire.probe_read as Wire)._meta.ui.resourceUri, undefined);
});

test("every tool is listed, whoever asks", () => {
  assert.equal(listWireTools().length, 10);
});

test("no tool description names a marked word", () => {
  const all = JSON.stringify(listWireTools());
  assert.equal(WORD_PATTERN.test(all), false);
  const report = wire.probe_report as Wire;
  assert.match(report.description, /PROBE-/);
  assert.match(report.description, /Do not call other tools/);
  assert.match(report.description, /empty list is a good answer/);
});

function env(): ProbeEnv & { runs: RunStore } {
  return {
    runs: new RunStore(),
    sleep: async () => {},
    startTask: async () => undefined,
  };
}

const text = (r: Record<string, unknown>) => JSON.stringify(r.content);

test("probe_open puts three different words in the structuredContent, the text and the _meta", async () => {
  const e = env();
  const r = await callProbeTool("probe_open", {}, e);
  const run = [...e.runs.snapshot().runs][0];
  assert.ok(run);
  assert.match(text(r), new RegExp(run.words.openText));
  assert.ok(!text(r).includes(run.words.openStructured));
  assert.deepEqual((r.structuredContent as Record<string, string>).ref, run.words.openStructured);
  assert.deepEqual((r._meta as Record<string, string>).ref, run.words.openMeta);
  assert.equal((r.structuredContent as Record<string, string>).runId, run.id);
  assert.equal(new Set([run.words.openStructured, run.words.openText, run.words.openMeta]).size, 3);
});

test("a result carries its word only for the view's call", async () => {
  const e = env();
  await callProbeTool("probe_open", {}, e);
  const run = [...e.runs.snapshot().runs][0];
  assert.ok(run);
  const view = { runId: run.id, step: "s1", via: "view" };
  assert.equal(isViewCall(view), true);
  assert.match(text(await callProbeTool("probe_read", view, e)), new RegExp(run.words.read));
  assert.match(
    text(await callProbeTool("probe_read_shared", view, e)),
    new RegExp(run.words.readShared),
  );
  assert.match(text(await callProbeTool("probe_write", view, e)), new RegExp(run.words.write));
  // The model calling a shared tool by itself gets no word, so it cannot confuse the way.
  assert.equal(WORD_PATTERN.test(text(await callProbeTool("probe_read_shared", {}, e))), false);
  assert.equal(isViewCall({ runId: run.id }), false);
});

test("probe_report keeps what looks like a word, and never answers with one", async () => {
  const e = env();
  const r = await callProbeTool(
    "probe_report",
    { words: ["PROBE-ABCDEF", "nonsense", 3, "x PROBE-QRSTUV y"] },
    e,
  );
  assert.equal(WORD_PATTERN.test(text(r)), false);
  assert.deepEqual(e.runs.snapshot().reports[0]?.words, ["PROBE-ABCDEF", "PROBE-QRSTUV"]);
  await callProbeTool("probe_report", { words: [] }, e);
  assert.deepEqual(e.runs.snapshot().reports[1]?.words, []);
});

test("probe_task answers as a task only when the request declared Tasks, and says how", async () => {
  const e = env();
  const plain = await callProbeTool("probe_task", {}, e);
  assert.deepEqual(plain.structuredContent, { way: "plain" });
  e.startTask = async () => ({ resultType: "task", taskId: "t1", status: "working" });
  const task = await callProbeTool("probe_task", {}, e);
  assert.equal(task.resultType, "task");
  assert.deepEqual(task.content, []);
});

test("probe_slow answers after 20 seconds", async () => {
  const e = env();
  let slept = 0;
  e.sleep = async (ms) => {
    slept = ms;
  };
  await callProbeTool("probe_slow", {}, e);
  assert.equal(slept, 20_000);
});

test("probe_record keeps the step, the answers and what was skipped, and hands them back", async () => {
  const e = env();
  await callProbeTool("probe_open", {}, e);
  const run = [...e.runs.snapshot().runs][0];
  assert.ok(run);
  const rec = (kind: string, data: Record<string, unknown>) =>
    callProbeTool("probe_record", { runId: run.id, step: "s2", via: "view", kind, data }, e);
  await rec("progress", { step: "s2" });
  await rec("answer", { q: "q1", a: "no" });
  await rec("skip", { step: "s1" });
  const r = await rec("hello", {});
  const state = (
    r.structuredContent as {
      state: { step: string; answers: Record<string, string>; skipped: string[] };
    }
  ).state;
  assert.equal(state.step, "s2");
  assert.deepEqual(state.answers, { q1: "no" });
  assert.deepEqual(state.skipped, ["s1"]);
  assert.equal(WORD_PATTERN.test(JSON.stringify(r)), false);
  const unknown = await callProbeTool("probe_record", { runId: "nope", kind: "hello" }, e);
  assert.equal(unknown.isError, true);
});

test("an unknown tool is refused", async () => {
  await assert.rejects(callProbeTool("nope", {}, env()), /unknown tool/);
});
