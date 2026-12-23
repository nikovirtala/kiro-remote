/**
 * The probe view: one card that walks the person through the test, one step
 * at a time, and records what it measures on the server under the run id.
 *
 * It talks to the host through {@link HostApp}, which the App of
 * @modelcontextprotocol/ext-apps satisfies (main.ts), so a test can hand it a
 * fake host. It never shows a marked word: the only word it handles is its
 * own note's, and that goes to the server and the host, not to the screen.
 */

import { makeWord } from "../words.ts";

export interface ToolResult {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
  resultType?: string;
  taskId?: string;
}

export interface HostApp {
  callServerTool(
    params: { name: string; arguments?: Record<string, unknown> },
    options?: { timeout?: number },
  ): Promise<ToolResult>;
  updateModelContext(params: { content: Array<{ type: "text"; text: string }> }): Promise<unknown>;
  sendMessage(params: {
    role: "user";
    content: Array<{ type: "text"; text: string }>;
  }): Promise<{ isError?: boolean } | undefined | null>;
  getHostVersion(): { name?: string; version?: string } | undefined;
  getHostCapabilities(): Record<string, unknown> | undefined;
  getHostContext(): Record<string, unknown> | undefined;
}

export interface ViewOptions {
  /** Divides every wait the view makes itself, so a test does not take 15 minutes. Default 1. */
  speed?: number;
}

type Answers = Array<[value: string, label: string]>;

class Skipped extends Error {}

interface Outcome {
  ok: boolean;
  ms: number;
  result?: ToolResult;
  error?: string;
}

interface RunState {
  step: string;
  answers: Record<string, string>;
  skipped: string[];
  seen: string[];
}

const NOTE_MESSAGE = "Please fill in the probe report.";
const ASK3: Answers = [
  ["no", "No"],
  ["once", "Once"],
  ["every", "Every time"],
];
const ASK3_WRITE: Answers = [
  ["no", "No"],
  ["once", "Once, and it offered to remember"],
  ["every", "Every time"],
];

const errorText = (e: unknown): string =>
  (e instanceof Error ? e.message : typeof e === "string" ? e : JSON.stringify(e)) ??
  "unknown error";

function resultError(r: ToolResult): string {
  return r.content?.find((c) => c.type === "text")?.text ?? "the host answered with an error";
}

export async function startView(
  app: HostApp,
  doc: Document,
  firstResult: Promise<ToolResult>,
  options: ViewOptions = {},
): Promise<void> {
  const speed = options.speed ?? 1;
  const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms / speed));
  const root = doc.getElementById("app") as HTMLElement;

  // ---- the page's pieces
  const el = <T extends keyof HTMLElementTagNameMap>(tag: T, className = "", text = "") => {
    const node = doc.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
  };
  const head = el("h1");
  const todo = el("p", "todo");
  const expect = el("p", "expect");
  const status = el("p", "status");
  status.setAttribute("aria-live", "polite");
  const actions = el("div", "actions");
  const skipRow = el("div", "skip");
  root.replaceChildren(head, todo, expect, status, actions, skipRow);

  let skipNow: (() => void) | undefined;
  let skipped: Promise<never> = new Promise(() => {});
  let skipFlag = false;

  const until = <T>(p: Promise<T>): Promise<T> => Promise.race([p, skipped]);
  const check = () => {
    if (skipFlag) {
      throw new Skipped();
    }
  };

  function screen(
    n: number | undefined,
    title: string,
    todoText: string,
    expectText: string,
    canSkip = true,
  ) {
    skipFlag = false;
    skipped = new Promise<never>((_, reject) => {
      skipNow = () => {
        skipFlag = true;
        reject(new Skipped());
      };
    });
    skipped.catch(() => {});
    head.textContent = n === undefined ? title : `Step ${n} of 9: ${title}`;
    todo.textContent = todoText;
    expect.textContent = expectText;
    status.textContent = "";
    actions.replaceChildren();
    skipRow.replaceChildren();
    if (canSkip) {
      const b = el("button", "link", "Skip this step");
      b.onclick = () => skipNow?.();
      skipRow.append(b);
    }
  }

  const say = (text: string) => {
    status.textContent = text;
  };

  function press(label: string, primary = true): Promise<void> {
    return until(
      new Promise<void>((resolve) => {
        const b = el("button", primary ? "primary" : "", label);
        b.onclick = () => {
          b.remove();
          resolve();
        };
        actions.append(b);
      }),
    );
  }

  async function ask(q: string, text: string, answers: Answers): Promise<string> {
    const box = el("div", "question");
    box.append(el("p", "q", text));
    const chosen = await until(
      new Promise<string>((resolve) => {
        for (const [value, label] of answers) {
          const b = el("button", "answer", label);
          b.onclick = () => resolve(value);
          box.append(b);
        }
        actions.append(box);
      }),
    );
    box.remove();
    state.answers[q] = chosen;
    await record("answer", { q, a: chosen });
    return chosen;
  }

  // ---- talking to the server, and to the host
  let runId = "";
  let current = "label";
  const state: RunState = { step: "label", answers: {}, skipped: [], seen: [] };

  type Stat = {
    tool: string;
    n: number;
    ok: number;
    refused: number;
    minMs: number;
    maxMs: number;
    firstError?: string;
  };
  const stats = new Map<string, Stat>();

  async function rawCall(
    name: string,
    args: Record<string, unknown> = {},
    timeout = 120_000,
  ): Promise<Outcome> {
    const t0 = performance.now();
    try {
      const result = await app.callServerTool(
        { name, arguments: { ...args, runId, step: current, via: "view" } },
        { timeout },
      );
      const ms = performance.now() - t0;
      return result.isError
        ? { ok: false, ms, result, error: resultError(result) }
        : { ok: true, ms, result };
    } catch (e) {
      return { ok: false, ms: performance.now() - t0, error: errorText(e) };
    }
  }

  /** A call whose outcome is counted for the report. A refusal is shown and the walk goes on. */
  async function call(
    name: string,
    args: Record<string, unknown> = {},
    timeout?: number,
  ): Promise<Outcome> {
    const outcome = await rawCall(name, args, timeout);
    const s = stats.get(name) ?? { tool: name, n: 0, ok: 0, refused: 0, minMs: Infinity, maxMs: 0 };
    s.n++;
    if (outcome.ok) {
      s.ok++;
    } else {
      s.refused++;
      s.firstError ??= outcome.error;
    }
    s.minMs = Math.min(s.minMs, outcome.ms);
    s.maxMs = Math.max(s.maxMs, outcome.ms);
    stats.set(name, s);
    return outcome;
  }

  async function record(kind: string, data: Record<string, unknown>): Promise<void> {
    await rawCall("probe_record", { kind, data });
  }

  async function flush(): Promise<void> {
    for (const s of stats.values()) {
      await record("calls", {
        step: current,
        ...s,
        minMs: Math.round(s.minMs),
        maxMs: Math.round(s.maxMs),
      });
    }
    stats.clear();
  }

  const shown = (o: Outcome, what: string) =>
    o.ok ? `${what}: done in ${(o.ms / 1000).toFixed(1)} s` : `${what}: refused (${o.error})`;

  // ---- the steps
  async function stepLabel() {
    screen(
      undefined,
      "Probe: how does this app treat a view?",
      "This card walks you through nine short steps, about 15 minutes. It tells you what to press and what should happen. Nothing here touches your data or any Kiro session.",
      "First: which Claude are you using for this walk?",
      false,
    );
    const label = await ask("label", "Where are you?", [
      ["web", "Claude on the web"],
      ["desktop", "Claude desktop"],
      ["iOS", "Claude on iOS"],
      ["other", "Something else"],
    ]);
    await record("label", { value: label });
  }

  async function step1() {
    screen(
      1,
      "Reading",
      "Press Start. The card reads for one minute, once every 3 seconds, then five more reads that the model can also use. Do not touch anything else. If Claude asks you to approve, approve.",
      "The counter below goes to 20 and then to 5. Note whether Claude asked you to approve anything, and how often.",
    );
    await press("Start reading");
    const total = 20;
    const t0 = performance.now();
    for (let i = 0; i < total; i++) {
      check();
      const due = t0 + (i * 3000) / speed;
      await until(wait(Math.max(0, (due - performance.now()) * speed)));
      const o = await call("probe_read");
      say(o.ok ? `probe_read ${i + 1} of ${total}` : shown(o, `probe_read ${i + 1}`));
    }
    for (let i = 0; i < 5; i++) {
      check();
      const o = await call("probe_read_shared");
      say(o.ok ? `probe_read_shared ${i + 1} of 5` : shown(o, `probe_read_shared ${i + 1}`));
      await until(wait(1000));
    }
    await flush();
    await ask("q1", "Did Claude ask you to approve anything?", ASK3);
  }

  async function writeStep(n: number, tool: string, q: string, what: string) {
    screen(
      n,
      what,
      `Press the button twice. It calls ${tool}, which changes nothing. If Claude asks first, answer it the way you would for real.`,
      "The card says done or refused after each press.",
    );
    for (let i = 1; i <= 2; i++) {
      await press(`Press ${i} of 2: ${tool}`);
      say(`${tool}: waiting for the host...`);
      const o = await call(tool);
      say(shown(o, `${tool} ${i} of 2`));
    }
    await flush();
    await ask(q, "Did Claude ask first?", ASK3_WRITE);
  }

  async function step5() {
    screen(
      5,
      "A task",
      "Press the button. The call takes 30 seconds on the server. Wait until the card shows its answer.",
      "A counter runs while the card waits. The card says how many seconds it took.",
    );
    await press("Start probe_task");
    const t0 = performance.now();
    const timer = setInterval(
      () => say(`Waiting: ${((performance.now() - t0) / 1000).toFixed(0)} s`),
      250,
    );
    const o = await call("probe_task", {}, 120_000).finally(() => clearInterval(timer));
    const seconds = o.ms / 1000;
    const r = o.result;
    const handle = r?.resultType === "task" || r?.taskId !== undefined;
    const way = r?.structuredContent?.way;
    await record("task", {
      outcome: o.ok ? "ok" : "refused",
      error: o.error,
      seconds,
      handle,
      way: way === "task" || way === "plain" ? way : handle ? "task" : "unknown",
    });
    say(o.ok ? `The answer came after ${seconds.toFixed(1)} s.` : shown(o, "probe_task"));
    await flush();
    await press("Next step");
  }

  async function step6() {
    const order: Array<[string, string]> = [
      ["probe_write", "q2"],
      ["probe_delete", "q3"],
      ["probe_write_shared", "q4"],
    ];
    const pick = order.find(([, q]) => state.answers[q] !== undefined && state.answers[q] !== "no");
    if (!pick) {
      await record("skip", { step: "s6", reason: "not-needed" });
      return;
    }
    const [tool] = pick;
    screen(
      6,
      "A late approval",
      `Press the button. Claude should ask about ${tool}. Wait 70 seconds, and only then approve. The counter shows the time.`,
      "If the call still works after 70 seconds the card says done. If not, it says refused.",
    );
    await press(`Start ${tool}`);
    const t0 = performance.now();
    const timer = setInterval(
      () =>
        say(
          `Waiting: ${((performance.now() - t0) / 1000).toFixed(0)} s. Approve at 70 s or later.`,
        ),
      500,
    );
    const o = await call(tool, {}, 300_000).finally(() => clearInterval(timer));
    const waitedS = o.ms / 1000;
    say(shown(o, tool));
    await flush();
    const asked =
      (await ask("qL", "Did Claude ask this time?", [
        ["yes", "Yes"],
        ["no", "No"],
      ])) === "yes";
    await record("late", { waitedS, outcome: o.ok ? "ok" : "refused", error: o.error, asked });
  }

  async function step7() {
    screen(
      7,
      "Off screen",
      "Scroll the conversation until this card is out of sight. Count to 20. Scroll back and press the button.",
      "While the card is out of sight it should not read. The server counts what arrives.",
    );
    let observerVisible = true;
    let observerHidden = 0;
    let visibilityHidden = 0;
    let reads = 0;
    const hidden: Array<{ from: string; to: string }> = [];
    let since: string | undefined;
    const isVisible = () => observerVisible && doc.visibilityState === "visible";
    const io = new IntersectionObserver((entries) => {
      const last = entries.at(-1);
      if (last) {
        observerVisible = last.isIntersecting;
        if (!last.isIntersecting) {
          observerHidden++;
        }
      }
    });
    io.observe(root);
    const onVis = () => {
      if (doc.visibilityState !== "visible") {
        visibilityHidden++;
      }
    };
    doc.addEventListener("visibilitychange", onVis);

    const finished = until(press("I am back: finish this step"));
    let over = false;
    finished.then(
      () => {
        over = true;
      },
      () => {
        over = true;
      },
    );
    let lastRead = -Infinity;
    try {
      while (!over) {
        const visible = isVisible();
        const nowIso = new Date().toISOString();
        if (!visible && since === undefined) {
          since = nowIso;
        } else if (visible && since !== undefined) {
          hidden.push({ from: since, to: nowIso });
          since = undefined;
        }
        if (visible && performance.now() - lastRead >= 3000 / speed) {
          lastRead = performance.now();
          reads++;
          void call("probe_read").then((o) =>
            say(o.ok ? `${reads} reads so far` : shown(o, "probe_read")),
          );
        }
        await wait(500);
      }
      await finished;
    } finally {
      io.disconnect();
      doc.removeEventListener("visibilitychange", onVis);
      if (since !== undefined) {
        hidden.push({ from: since, to: new Date().toISOString() });
      }
      await flush();
      await record("offscreen", { observerHidden, visibilityHidden, reads, hidden });
    }
  }

  async function step8() {
    // A view that opens on this step with the button already pressed is the host's reload.
    if (state.seen.includes("away")) {
      screen(
        8,
        "Going away",
        "The card was opened again and went on at this step, from what the server kept.",
        "Nothing more to do here.",
        false,
      );
      await record("answer", { q: "q8", a: "reloaded" });
      state.answers.q8 = "reloaded";
      await press("Next step");
      return;
    }
    screen(
      8,
      "Going away",
      "Press the button, then at once leave this conversation. Wait half a minute and open it again.",
      "The call takes 20 seconds. When you come back, this card should be on step 8 or, if the host opened it again, carry on from there.",
    );
    await press("Start probe_slow");
    await record("away", { pressedAt: new Date().toISOString() });
    say("Leave the conversation now.");
    const o = await call("probe_slow", {}, 120_000);
    await flush();
    say(shown(o, "probe_slow"));
    const back = await ask(
      "q8s",
      "Did you leave the conversation, wait half a minute and come back?",
      [
        ["yes", "Yes"],
        ["no", "No, I stayed"],
      ],
    );
    if (back === "yes") {
      await record("answer", { q: "q8", a: "same" });
      state.answers.q8 = "same";
    } else {
      await record("skip", { step: "s8" });
    }
  }

  async function step9() {
    screen(
      9,
      "The note",
      "Press the first button: the card leaves Claude a note. Then press the second: it asks Claude to fill in the probe report.",
      "Claude may ask first. It may answer by itself with a report. Say whether it asked.",
    );
    await press("Send the note");
    const word = makeWord();
    await record("note", { word, updateContext: "pending" });
    let updateContext = "ok";
    let updateError: string | undefined;
    try {
      await app.updateModelContext({ content: [{ type: "text", text: `Probe note: ${word}` }] });
    } catch (e) {
      updateContext = "refused";
      updateError = errorText(e);
    }
    say(updateContext === "ok" ? "The note was sent." : `The note: refused (${updateError})`);
    await press("Ask Claude to fill in the report");
    let message = "ok";
    let messageError: string | undefined;
    const messageAt = new Date().toISOString();
    try {
      const r = await app.sendMessage({
        role: "user",
        content: [{ type: "text", text: NOTE_MESSAGE }],
      });
      if (r?.isError) {
        message = "refused";
        messageError = "the host answered with an error";
      }
    } catch (e) {
      message = "refused";
      messageError = errorText(e);
    }
    await record("note", { word, updateContext, updateError, message, messageError, messageAt });
    say(message === "ok" ? "The message was sent." : `The message: refused (${messageError})`);
    await ask("q9a", "Did Claude ask before sending the note and the message?", ASK3);
  }

  // ---- the walk
  async function hostInfo() {
    const v = app.getHostVersion();
    const caps = app.getHostCapabilities() ?? {};
    const ctx = app.getHostContext() ?? {};
    const keys = Object.keys(caps);
    await record("host", {
      name: v?.name,
      version: v?.version,
      platform: ctx.platform,
      userAgent: ctx.userAgent,
      displayModes: ctx.availableDisplayModes,
      displayMode: ctx.displayMode,
      navigatorUserAgent: navigator.userAgent,
      capabilityKeys: keys,
      // The saved state of views is in the draft specification only: record whether the host says it offers it.
      offersState: keys.some((k) => /state/i.test(k)),
    });
  }

  const first = await firstResult;
  const id = first.structuredContent?.runId ?? first._meta?.runId;
  if (typeof id !== "string") {
    screen(
      undefined,
      "No run id",
      "The tool result carried no run id, so the walk cannot start.",
      "",
      false,
    );
    return;
  }
  runId = id;

  const hello = await rawCall("probe_record", { kind: "hello", data: {} });
  const saved = hello.result?.structuredContent?.state as RunState | undefined | null;
  if (saved) {
    Object.assign(state, saved);
  }
  const reloaded = saved !== undefined && saved !== null && saved.step !== "label";
  if (reloaded) {
    await record("resume", {});
  }
  await hostInfo();

  const runners: Record<string, () => Promise<void>> = {
    label: stepLabel,
    s1: step1,
    s2: () => writeStep(2, "probe_write", "q2", "A write"),
    s3: () => writeStep(3, "probe_delete", "q3", "A delete"),
    s4: () => writeStep(4, "probe_write_shared", "q4", "A write the model can see too"),
    s5: step5,
    s6: step6,
    s7: step7,
    s8: step8,
    s9: step9,
  };
  const order = ["label", "s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9"];

  const startAt = state.step === "end" ? order.length : Math.max(0, order.indexOf(state.step));
  for (let i = startAt; i < order.length; i++) {
    const step = order[i] as string;
    current = step;
    state.step = step;
    await record("progress", { step });
    try {
      await (runners[step] as () => Promise<void>)();
    } catch (e) {
      if (!(e instanceof Skipped)) {
        throw e;
      }
      await flush();
      await record("skip", { step });
    }
  }
  current = "end";
  await record("progress", { step: "end" });
  screen(
    undefined,
    "Done",
    "That is all. Thank you. If Claude answered with a report, you do not need to do anything with it.",
    "On the Mac, press Ctrl-C in the terminal when you have walked every Claude: it prints the report.",
    false,
  );
}
