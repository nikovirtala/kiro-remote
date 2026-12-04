#!/usr/bin/env node
// Builds the delivery boards (index.html beside it) from the repository's
// issue log and its pull requests: one board per plan, and an index of plans.
//
//   node build-board.mjs [--out docs/delivery] [--title "Mirror to Map delivery"]
//     [--repo owner/name] [--issues-root docs/issues]
//
// It writes <out>/plans.json, the index, and <out>/<plan>.json for each plan.
// index.html shows the index, and one plan with ?plan=<name>.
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
// Needs Node 24 or newer, the issues CLI (ISSUES_CMD, default
// "npx --no-install issues") and, for pull requests, the GitHub CLI signed in.
// Without gh the boards are built from the issues alone.
//
// The functions are exported for build-board.test.mjs (node --test).

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const PLAN = /^Plan:\s*([a-z0-9]+(?:-[a-z0-9]+)*)(?:\s+[—–-]\s+(.+))?$/;
export const PHASE = /^Phase\s+(\S+?):\s*(.+)$/;
export const TASK = /^(\d+\.\d+)\s+(.+)$/;
const REQ = /\b[A-Z][A-Z0-9]{0,7}-\d+\b/g;
const LINK = /\[[^\]]*\]\(([^)\s]+)\)/;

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
 * path into a link, and `source` goes into every document as it is.
 * Returns { index, boards: { <plan>: board }, warnings: [string] }.
 */
export function buildBoards({ title, list, prs, readBody, blob, source }) {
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

// --- the command ----------------------------------------------------------

function main() {
  const { values: opt } = parseArgs({
    options: {
      title: { type: "string", default: "Delivery" },
      out: { type: "string", default: "docs/delivery" },
      repo: { type: "string" },
      "issues-root": { type: "string" },
    },
  });
  const fail = (msg) => {
    console.error(`build-board: ${msg}`);
    process.exit(2);
  };
  const run = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

  const commit = run("git", ["rev-parse", "--short", "HEAD"]).trim();
  const remote = opt.repo ? null : run("git", ["remote", "get-url", "origin"]).trim();
  const repo = opt.repo ?? repoFromUrl(remote);
  if (!repo) fail(`can't read owner/name from the origin remote (${remote}); pass --repo`);
  const blob = (path) => `https://github.com/${repo}/blob/${commit}/${path}`;

  const [cmd, ...args] = (process.env.ISSUES_CMD ?? "npx --no-install issues").split(" ");
  const rootArgs = opt["issues-root"] ? ["--root", opt["issues-root"]] : [];
  let list;
  try {
    list = JSON.parse(run(cmd, [...args, "list", "--all", "--json", ...rootArgs]));
  } catch (error) {
    fail(`issues list failed: ${error.stderr || error.message}`);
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
  let result;
  try {
    result = buildBoards({ title: opt.title, list, prs, readBody, blob, source });
  } catch (error) {
    fail(error.message);
  }
  for (const w of result.warnings) console.error(`build-board: ${w}`);
  mkdirSync(opt.out, { recursive: true });
  const write = (file, doc) => writeFileSync(join(opt.out, file), `${JSON.stringify(doc, null, 1)}\n`);
  write("plans.json", result.index);
  for (const [name, board] of Object.entries(result.boards)) write(`${name}.json`, board);
  for (const p of result.index.plans) {
    console.log(
      `build-board: ${p.plan} (${p.state}): ${p.gates} phases, ${p.tasks} tasks, ${p.openPrs} open pull requests -> ${join(opt.out, `${p.plan}.json`)}`,
    );
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
