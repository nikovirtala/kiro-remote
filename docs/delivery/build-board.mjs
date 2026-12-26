#!/usr/bin/env node
// Builds the delivery boards (index.html beside it) from the repository's
// issue log and its pull requests: one board per plan, and an index of plans.
//
//   node build-board.mjs [--repo owner/name] [--issues-root docs/issues]
//   node build-board.mjs --serve [--title "Mirror to Map delivery"] [--port 0] [--no-open]
//   node build-board.mjs --out <folder>
//
// Alone it prints where each plan stands and every warning, and exits: 1 when
// there is a warning, otherwise 0. This is the one for agents.
//
// --serve serves the boards on this computer only, opens them in the browser and
// runs until it is stopped (Ctrl+C). Nothing is written: the data is built when
// the page asks for it, so a reload shows the log as it is now. index.html shows
// the index of plans, and one plan with ?plan=<name>.
//
// --out writes plans.json and <plan>.json into a folder, for another server.
// The data is derived, so it is never committed.
//
// Conventions it reads (the plan-work skill writes issues this way):
//   - a plan is an issue titled "Plan: <name> — <title>", where <name> is short,
//     lower-case and hyphenated (blog, platform). Its Goal says what the plan
//     delivers and its Notes link the design doc. Closed as done, it is finished.
//   - a phase is an issue part-of a plan, titled "Phase <id>: <name>". Its Goal
//     is the phase's intro, its "Done when" the gate, its Notes a note shown on
//     the roadmap. Label "cutover" marks the phase that changes what users see,
//     "parallel" one that may run beside the others.
//   - a task is an issue part-of a phase, titled "<phase>.<n> <what changes>",
//     for example "2.3 Import the caches". Ids are unique within a plan, not
//     across plans. Requirement ids such as PL-3 or Q-1 are read from its Goal
//     and Notes.
//   - a pull request belongs to task <id> of plan <name> when its branch starts
//     "<name>/<id>-" or its title has "<name>(<id>)" or "(<name>/<id>)", as in
//     "platform/2.3-caches", "platform(2.3): ..." or "feat(blog/2.3): ...".
//
// Coverage: for an active plan whose Notes link a design doc in the repository,
// it reads the design's Requirements and Open questions and warns about every
// MUST (not withdrawn) that no task names, and every Q-<n> that no task or
// phase names (closed by a task, or deferred to a phase that says so).
//
// Needs Node 24 or newer, the issues CLI (ISSUES_CMD, default
// "npx --no-install issues") and, for pull requests, the GitHub CLI signed in.
// Without gh the boards are built from the issues alone.
//
// The functions are exported for build-board.test.mjs (node --test).

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const PLAN = /^Plan:\s*([a-z0-9]+(?:-[a-z0-9]+)*)(?:\s+[—–-]\s+(.+))?$/;
export const PHASE = /^Phase\s+(\S+?):\s*(.+)$/;
export const TASK = /^(\d+\.\d+)\s+(.+)$/;
const REQ = /\b[A-Z][A-Z0-9]{0,7}-\d+\b/g;
const LINK = /\[[^\]]*\]\(([^)\s]+)\)/;
const REQ_ID = /^[*_`\s]*([A-Z][A-Z0-9]*-\d+)(?![\w-])/;
const Q_ID = /^[*_`\s]*(Q-\d+)(?![\w-])/;

/** The `## ` sections of an issue body, keyed by lower-case heading, each on one line. */
export function parseSections(markdown) {
  const out = {};
  let key = null;
  for (const line of markdown.split("\n")) {
    const h = line.match(/^##\s+(.+?)\s*$/);
    if (h) {
      key = h[1].toLowerCase();
      out[key] = "";
    } else if (key) out[key] += `${line}\n`;
  }
  for (const k of Object.keys(out)) out[k] = out[k].trim().replace(/\s*\n\s*/g, " ");
  return out;
}

/**
 * The MUST requirements (not withdrawn) and the open questions of a design doc: the ids
 * that start the list items or table rows of its "## Requirements" and "## Open questions"
 * sections, outside code. A list item runs over its indented continuation lines, so a MUST
 * (or "withdrawn") on a later line counts. Returns { musts: [{id, line}], questions: [{id, line}] }.
 */
export function designIds(markdown) {
  const musts = [];
  const questions = [];
  let section = null;
  let fence = null;
  let cur = null; // the list item being read: its first cell and all its lines
  const close = () => {
    if (cur === null) return;
    if (cur.section === "requirements") {
      const id = cur.first.match(REQ_ID)?.[1];
      if (id && /\bMUST\b/.test(cur.text) && !/\bwithdrawn\b/i.test(cur.text)) musts.push({ id, line: cur.line });
    } else if (cur.section === "open questions") {
      const id = cur.first.match(Q_ID)?.[1];
      if (id) questions.push({ id, line: cur.line });
    }
    cur = null;
  };
  const lines = markdown.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const f = line.match(/^\s*(```|~~~)/);
    if (f && (fence === null || f[1] === fence)) {
      fence = fence === null ? f[1] : null;
      continue;
    }
    if (fence !== null) continue;
    const h = line.match(/^##\s+(.+?)\s*$/);
    if (h) {
      close();
      section = h[1].toLowerCase();
      continue;
    }
    const list = line.match(/^(?:[-*+]|\d+[.)])\s+(.*)$/)?.[1];
    const row = line.match(/^\|(.*)\|\s*$/)?.[1];
    if (list !== undefined || row !== undefined) {
      close();
      cur = { section, first: list ?? row.split("|")[0], text: line, line: i + 1 };
    } else if (cur !== null && /^\s+\S/.test(line)) {
      cur.text += ` ${line.trim()}`; // a continuation line of the list item
    } else if (line.trim() !== "") {
      close();
    }
  }
  close();
  return { musts, questions };
}

/** Orders ids such as "0", "1.2" and "1.10" numerically, part by part. */
export function compareIds(a, b) {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  }
  return 0;
}

/**
 * The pull requests of task `id` in plan `plan`: the branch starts "<plan>/<id>-" (or is
 * "<plan>/<id>"), or the title has "<plan>(<id>)" or "(<plan>/<id>)".
 */
export function prsForTask(prs, plan, id) {
  const p = plan.replace(/[-]/g, "\\-");
  const i = id.replace(/[.]/g, "\\.");
  const branch = new RegExp(`^${p}/${i}(-|$)`);
  const title = new RegExp(`(^|[^a-z0-9-])${p}\\(${i}\\)|\\(${p}/${i}\\)`);
  return prs.filter((pr) => branch.test(pr.head) || title.test(pr.title)).sort((a, b) => a.number - b.number);
}

/** A task's state on the board, from its issue and its pull requests. */
export function taskStatus(issue, prs) {
  if (issue.labels.includes("deferred")) return "deferred";
  if (issue.state === "closed") return issue.resolution === "done" ? "done" : "deferred";
  if (prs.some((p) => p.state === "open")) return "in_review";
  if (prs.some((p) => p.state === "merged")) return "built";
  if (issue.state === "in-progress") return "in_progress";
  return "todo";
}

const firstSentence = (s) => (s.match(/^(.+?[.!?])(\s|$)/)?.[1] ?? s).replace(/[.]$/, "");
const day = (iso) => iso?.slice(0, 10) ?? null;

/**
 * Every plan's board, and the index of plans. `list` is `issues list --all --json`, `prs`
 * the repository's pull requests ({number, state: open|closed|merged, mergedAt, head,
 * title, url}), `readBody` returns an issue's markdown (or ""), `blob` turns a repository
 * path into a link, `readDoc` returns a repository file's text (or null) for the coverage
 * check, and `source` goes into every document as it is.
 * Returns { index, boards: { <plan>: board }, warnings: [string] }.
 */
export function buildBoards({ title, list, prs, readBody, blob, source, readDoc = () => null }) {
  if (list.format !== "issues-list/v1") throw new Error(`unexpected issues output format ${list.format}`);
  const sectionsOf = (issue) => parseSections(readBody(issue) ?? "");
  const childrenOf = (id, pattern) => list.issues.filter((i) => i.parent === id && pattern.test(i.title));
  const planIssues = list.issues.filter((i) => PLAN.test(i.title));
  if (planIssues.length === 0) throw new Error('no plan issues found; titles must start "Plan: <name>"');

  const warnings = [];
  const names = new Set();
  for (const pi of planIssues) {
    const name = pi.title.match(PLAN)[1];
    if (names.has(name)) throw new Error(`two plans are named "${name}"; plan names must be unique`);
    if (name === "plans") throw new Error('a plan can\'t be named "plans"; plans.json is the index');
    names.add(name);
  }
  const planIds = new Set(planIssues.map((i) => i.id));
  for (const i of list.issues) {
    if (PHASE.test(i.title) && !planIds.has(i.parent)) {
      warnings.push(`${i.display} "${i.title}" is not part of a plan, so no board shows it`);
    }
  }

  const boards = {};
  const entries = [];
  for (const pi of planIssues) {
    const [, name, planTitle] = pi.title.match(PLAN);
    const ps = sectionsOf(pi);
    const designHref = (ps.notes ?? "").match(LINK)?.[1] ?? null;
    const designUrl = designHref === null ? null : /^https?:/.test(designHref) ? designHref : blob(designHref);

    const phases = childrenOf(pi.id, PHASE)
      .map((phi) => {
        const [, id, phaseName] = phi.title.match(PHASE);
        const s = sectionsOf(phi);
        const tasks = childrenOf(phi.id, TASK)
          .map((i) => {
            const [, tid, text] = i.title.match(TASK);
            const ts = sectionsOf(i);
            const taskPrs = prsForTask(prs, name, tid);
            const status = taskStatus(i, taskPrs);
            const reqs = [...new Set(`${ts.goal ?? ""} ${ts.notes ?? ""}`.match(REQ) ?? [])];
            return {
              id: tid,
              text: ts.goal ? `**${text}.** ${ts.goal}` : text,
              doneWhen: ts["done when"] ?? "",
              status,
              statusNote:
                status === "done"
                  ? `Closed ${day(i.closed_at)}`
                  : i.assignees.length
                    ? `Assigned to ${i.assignees.join(", ")}`
                    : null,
              date: day(i.closed_at),
              issue: i.display,
              issueUrl: i.body_path ? blob(i.body_path) : null,
              prs: taskPrs,
              reqs: [...reqs, ...i.implements],
            };
          })
          .sort((a, b) => compareIds(a.id, b.id));
        const met = phi.state === "closed" && phi.resolution === "done";
        return {
          id,
          name: phaseName,
          short: phaseName,
          intro: s.goal ?? "",
          notes: [],
          note: s.notes || null,
          cutover: phi.labels.includes("cutover"),
          parallel: phi.labels.includes("parallel"),
          tasks,
          gate: {
            id,
            met,
            metNote: met ? `met ${day(phi.closed_at)}` : null,
            text: s["done when"] ?? "",
            short: firstSentence(s["done when"] ?? ""),
          },
        };
      })
      .sort((a, b) => compareIds(a.id, b.id));

    if (pi.state !== "closed") {
      warnings.push(...coverageWarnings({ name, planId: pi.id, designHref, readDoc, phases, issues: list.issues, sectionsOf }));
    }

    const ids = phases.flatMap((p) => p.tasks.map((t) => t.id));
    const openPrs = prs.filter((p) => p.state === "open" && ids.some((id) => prsForTask([p], name, id).length > 0));
    const finished = pi.state === "closed";
    boards[name] = {
      title: planTitle ?? name,
      plan: name,
      state: finished ? "finished" : "active",
      intro: ps.goal ?? "",
      issue: pi.display,
      source: { ...source, designUrl },
      openPrs,
      phases,
    };

    const tasks = phases.flatMap((p) => p.tasks);
    const next = phases.find((p) => !p.gate.met && !p.parallel) ?? phases.find((p) => !p.gate.met) ?? null;
    entries.push({
      plan: name,
      title: planTitle ?? name,
      state: finished ? "finished" : "active",
      finishedAt: finished ? day(pi.closed_at) : null,
      intro: ps.goal ?? "",
      designUrl,
      tasks: tasks.length,
      done: tasks.filter((t) => t.status === "done").length,
      gates: phases.length,
      gatesMet: phases.filter((p) => p.gate.met).length,
      nextGate: next ? { id: next.id, text: next.gate.short || next.gate.text } : null,
      openPrs: openPrs.length,
    });
  }

  entries.sort(
    (a, b) =>
      (a.state === "active" ? 0 : 1) - (b.state === "active" ? 0 : 1) ||
      (b.finishedAt ?? "").localeCompare(a.finishedAt ?? "") ||
      a.plan.localeCompare(b.plan),
  );
  return { index: { title, source, plans: entries }, boards, warnings };
}

/**
 * The coverage warnings of one active plan: each MUST of its design that no task names in
 * its Goal, Notes, Done when or `implements`, and each open question that no task or phase
 * names. A design the plan doesn't link, or that isn't in the repository, gets one warning.
 */
export function coverageWarnings({ name, planId, designHref, readDoc, phases, issues, sectionsOf }) {
  if (designHref === null) return [`plan ${name}: its Notes link no design doc, so coverage isn't checked`];
  if (/^https?:/.test(designHref)) return [`plan ${name}: its design doc is a URL (${designHref}), so coverage isn't checked`];
  const path = designHref.replace(/#.*$/, "");
  const text = readDoc(path);
  if (text === null || text === undefined) return [`plan ${name}: can't read its design doc ${path}, so coverage isn't checked`];
  const { musts, questions } = designIds(text);
  const byId = new Map(issues.map((i) => [i.id, i]));
  const textOf = (issueId) => {
    const s = sectionsOf(byId.get(issueId) ?? {});
    return `${s.goal ?? ""} ${s.notes ?? ""} ${s["done when"] ?? ""}`;
  };
  const taskText = phases
    .flatMap((p) => p.tasks)
    .map((t) => `${t.text} ${t.doneWhen} ${t.reqs.join(" ")}`)
    .join(" ");
  const phaseIssues = issues.filter((i) => i.parent === planId && PHASE.test(i.title));
  const phaseText = phaseIssues.map((i) => textOf(i.id)).join(" ");
  const mentions = (text, id) => new RegExp(`(?<![\\w-])${id}(?![\\w-])`).test(text);
  const out = [];
  for (const m of musts) {
    if (!mentions(taskText, m.id)) out.push(`plan ${name}: ${m.id} (${path}:${m.line}) is a MUST that no task names`);
  }
  for (const q of questions) {
    if (!mentions(`${taskText} ${phaseText}`, q.id)) {
      out.push(`plan ${name}: ${q.id} (${path}:${q.line}) is closed by no task and deferred to no phase`);
    }
  }
  return out;
}

/** owner/name from a GitHub remote URL, or null. */
export function repoFromUrl(url) {
  return url.match(/github\.com[:/](.+?\/.+?)(?:\.git)?$/)?.[1] ?? null;
}

/** One pull request from the REST API, in the boards' shape. */
export function toPr(p) {
  return {
    number: p.number,
    state: p.merged_at ? "merged" : p.state,
    mergedAt: p.merged_at ?? null,
    head: p.head,
    title: p.title,
    url: p.url,
  };
}

// --- the page on this computer ---------------------------------------------

const LOCAL_HOST = /^(localhost|127\.0\.0\.1)(:\d+)?$/;

/** How long a build is used again: long enough for a page that opens at once, too short to be stale. */
const FRESH_MS = 3000;

/** A server for the page and its data. `first` is a build that was made just now, if there is one. */
export function boardServer({ page, build, first = null, now = Date.now }) {
  let last = first && { result: first, at: now() };
  const send = (res, status, type, body) => {
    res.writeHead(status, { "content-type": `${type}; charset=utf-8`, "cache-control": "no-store" });
    res.end(body);
  };
  return createServer((req, res) => {
    // A page on another site can reach this port under a name of its own; it doesn't get the data.
    if (!LOCAL_HOST.test(req.headers.host ?? "")) return send(res, 403, "text/plain", "Only for this computer.\n");
    if (req.method !== "GET") return send(res, 405, "text/plain", "Only GET.\n");
    const pathname = req.url.replace(/[?#].*$/s, "");
    if (pathname === "/" || pathname === "/index.html") return send(res, 200, "text/html", page);
    const name = pathname.match(/^\/([a-z0-9-]+)\.json$/)?.[1];
    if (!name) return send(res, 404, "text/plain", "Not found.\n");
    try {
      if (!last || now() - last.at > FRESH_MS) {
        last = null;
        const result = build();
        last = { result, at: now() };
      }
      const { result } = last;
      const doc = name === "plans" ? result.index : Object.hasOwn(result.boards, name) ? result.boards[name] : null;
      if (!doc) return send(res, 404, "text/plain", `No plan named ${name}.\n`);
      return send(res, 200, "application/json", JSON.stringify(doc));
    } catch (error) {
      console.error(`build-board: ${error.message}`);
      return send(res, 500, "text/plain", `${error.message}\n`);
    }
  });
}

function openBrowser(url) {
  const [cmd, args] =
    process.platform === "darwin" ? ["open", [url]]
    : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
    : ["xdg-open", [url]];
  // The address is printed too, so a computer without a browser is no error.
  spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
}

// --- the summary for a terminal --------------------------------------------

const NAMED = { built: "merged, not marked", in_review: "in review", in_progress: "in progress" };

/** A task's name: its text is "**<name>.** <goal>", or the name alone. */
const nameOf = (task) => task.text.match(/^\*\*(.+?)\.\*\*/)?.[1] ?? task.text;

/** Where each plan stands, in lines: progress, the next gate, and the tasks that are under way or need a close. */
export function summaryLines({ index, boards }) {
  return index.plans.flatMap((p) => {
    const head = `${p.plan} (${p.state}): ${p.done} of ${p.tasks} tasks done, ${p.gatesMet} of ${p.gates} gates met, open pull requests: ${p.openPrs}`;
    if (p.state === "finished") return [head];
    const tasks = boards[p.plan].phases.flatMap((phase) => phase.tasks);
    const named = Object.entries(NAMED).flatMap(([status, label]) =>
      tasks.filter((t) => t.status === status).map((t) => `  ${label}: ${t.id} ${nameOf(t)}${t.prs.map((pr) => ` #${pr.number}`).join("")}`),
    );
    return [head, ...(p.nextGate ? [`  next gate: ${p.nextGate.id}: ${p.nextGate.text.replace(/^- /, "")}`] : []), ...named];
  });
}

// --- the command ----------------------------------------------------------

/** Reads the issue log and the pull requests, and builds every board. Throws with a message for the person. */
function readBoards(opt) {
  const run = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });

  const commit = run("git", ["rev-parse", "--short", "HEAD"]).trim();
  const remote = opt.repo ? null : run("git", ["remote", "get-url", "origin"]).trim();
  const repo = opt.repo ?? repoFromUrl(remote);
  if (!repo) throw new Error(`can't read owner/name from the origin remote (${remote}); pass --repo`);
  const blob = (path) => `https://github.com/${repo}/blob/${commit}/${path}`;

  const [cmd, ...args] = (process.env.ISSUES_CMD ?? "npx --no-install issues").split(" ");
  const rootArgs = opt["issues-root"] ? ["--root", opt["issues-root"]] : [];
  let list;
  try {
    list = JSON.parse(run(cmd, [...args, "list", "--all", "--json", ...rootArgs]));
  } catch (error) {
    throw new Error(`issues list failed: ${error.stderr || error.message}`);
  }
  const readBody = (issue) => {
    if (!issue.body_path) return "";
    const path = [issue.body_path, join(list.root ?? ".", issue.body_path)].find((p) => existsSync(p));
    return path ? readFileSync(path, "utf8") : "";
  };

  let prs = [];
  try {
    const out = run("gh", [
      "api", "--paginate", `repos/${repo}/pulls?state=all&per_page=100`,
      "--jq", ".[] | {number, state, merged_at, head: .head.ref, title, url: .html_url}",
    ]);
    prs = out.split("\n").filter(Boolean).map((l) => toPr(JSON.parse(l)));
  } catch (error) {
    console.error(`build-board: no pull requests read (${(error.stderr || error.message).trim()}); building from issues alone`);
  }

  const source = { repo, commit, builtAt: new Date().toISOString(), docsBase: blob("") };
  const readDoc = (path) => (existsSync(path) ? readFileSync(path, "utf8") : null);
  return buildBoards({ title: opt.title, list, prs, readBody, blob, source, readDoc });
}

function main() {
  const { values: opt } = parseArgs({
    allowNegative: true,
    options: {
      title: { type: "string", default: "Delivery" },
      serve: { type: "boolean", default: false },
      out: { type: "string" },
      port: { type: "string", default: "0" },
      open: { type: "boolean", default: true },
      repo: { type: "string" },
      "issues-root": { type: "string" },
    },
  });
  const fail = (msg) => {
    console.error(`build-board: ${msg}`);
    process.exit(2);
  };

  let result;
  try {
    result = readBoards(opt);
  } catch (error) {
    fail(error.message);
  }
  for (const w of result.warnings) console.error(`build-board: ${w}`);
  for (const line of summaryLines(result)) console.log(line);
  if (opt.out) {
    mkdirSync(opt.out, { recursive: true });
    const write = (file, doc) => writeFileSync(join(opt.out, file), `${JSON.stringify(doc, null, 1)}\n`);
    write("plans.json", result.index);
    for (const [name, board] of Object.entries(result.boards)) write(`${name}.json`, board);
    return;
  }
  if (!opt.serve) {
    process.exitCode = result.warnings.length ? 1 : 0;
    return;
  }

  const page = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "index.html"), "utf8");
  const server = boardServer({ page, build: () => readBoards(opt), first: result });
  server.on("error", (error) => fail(`can't serve the boards: ${error.message}`));
  server.listen(Number(opt.port), "127.0.0.1", () => {
    const url = `http://localhost:${server.address().port}/`;
    console.log(`build-board: ${url} (stop with Ctrl+C; reload the page for fresh data)`);
    if (opt.open) openBrowser(url);
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
