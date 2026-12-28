#!/usr/bin/env node
// Opens, moves or leaves alone the pull request that changes packages/bridge/kiro-cli.version to
// a newer kiro-cli, and turns GitHub's auto-merge on for it (minor and patch) or leaves the merge
// to a person (major). The workflow runs it after scripts/kiro-cli-latest.mjs found a newer,
// served version; running it again is safe.
//
// One fixed branch (kiro-cli/version), made from main, with one commit `build(bridge): use
// kiro-cli <version>` that changes only the version file, by github-actions[bot]:
//
//   - An open pull request for the same version is left alone, except that auto-merge is turned
//     on if it should be and is not (or off, for a major version).
//   - An open one for an older version moves to the new one: the branch is made again from main
//     (replacing only a branch that this script made), and the title and body change.
//   - One that a person closed without merging is not opened again for that version. A newer
//     version opens one.
//   - A commit on the branch that this script did not make is a person's. It is never overwritten:
//     the script says so and stops (exit 0, with a warning).
//   - Auto-merge that cannot be turned on fails the run (exit 1), and the pull request stays.
//
// Environment (the values are checked; nothing is passed to a shell):
//
//   GH_TOKEN, GH_REPO   the token of the workflow, and owner/name
//   KIRO_CLI_NEW        the version to move to (three plain numbers)
//   KIRO_CLI_OUTCOME    minor, patch or major: what scripts/kiro-cli-latest.mjs said
//   RUN_URL             the link to the workflow run, for the pull request's body
//   KIRO_CLI_BRANCH     the branch (default kiro-cli/version)
//   KIRO_CLI_BASE       the base branch (default main)
//   KIRO_CLI_REMOTE     the git remote (default origin)
//
// Run it in a clone of the repository with the whole history. It leaves the working tree alone: the
// commit is made in a temporary worktree.
//
//   node scripts/kiro-cli-pr.mjs
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compare, isVersion, show } from "./kiro-cli-semver.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const VERSION_FILE = "packages/bridge/kiro-cli.version";
const BOT_NAME = "github-actions[bot]";
const BOT_EMAIL = "41898282+github-actions[bot]@users.noreply.github.com";
const SUBJECT = /^build\(bridge\): use kiro-cli ([0-9]+\.[0-9]+\.[0-9]+)$/;

const env = process.env;
const repo = env.GH_REPO ?? "";
const next = env.KIRO_CLI_NEW ?? "";
const outcome = env.KIRO_CLI_OUTCOME ?? "";
const branch = env.KIRO_CLI_BRANCH || "kiro-cli/version";
const base = env.KIRO_CLI_BASE || "main";
const remote = env.KIRO_CLI_REMOTE || "origin";
const runUrl = env.RUN_URL ?? "";

class Stop extends Error {}

const lines = [];
function say(line) {
  lines.push(line);
  console.log(line);
}
function warn(line) {
  lines.push(`**Warning:** ${line}`);
  console.error(`WARNING: ${line}`);
  if (env.GITHUB_ACTIONS) console.error(`::warning title=kiro-cli version::${line}`);
}
function summary() {
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${lines.join("\n\n")}\n`);
}
function die(message) {
  lines.push(`**Error:** ${message}`);
  console.error(`ERROR: ${message}`);
  if (env.GITHUB_ACTIONS) console.error(`::error title=kiro-cli version::${message}`);
  summary();
  process.exit(1);
}

// --- Input, from the environment: checked, and never passed to a shell.
if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo))
  die(`GH_REPO must be owner/name: ${show(repo)}`);
if (!env.GH_TOKEN) die("GH_TOKEN is not set.");
if (!isVersion(next)) die(`KIRO_CLI_NEW is not three plain numbers: ${show(next)}`);
if (!["minor", "patch", "major"].includes(outcome)) {
  die(`KIRO_CLI_OUTCOME must be minor, patch or major: ${show(outcome)}`);
}
if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(branch) || branch.includes("..")) {
  die(`KIRO_CLI_BRANCH is not a plain branch name: ${show(branch)}`);
}
if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(base) || base.includes("..")) {
  die(`KIRO_CLI_BASE is not a plain branch name: ${show(base)}`);
}
if (!/^[A-Za-z0-9._-]+$/.test(remote))
  die(`KIRO_CLI_REMOTE is not a plain remote name: ${show(remote)}`);
const owner = repo.split("/")[0];
const major = outcome === "major";
const title = `build(bridge): use kiro-cli ${next}`;
const marker = `<!-- kiro-cli-version: ${next} -->`;

// --- git and gh, without a shell.
// The token reaches git only through a credential helper that reads it from the environment: it is
// in no URL and no file.
const helper = '!f() { echo username=x-access-token; echo "password=$GH_TOKEN"; }; f';
function git(args, options = {}) {
  const result = spawnSync(
    "git",
    ["-c", "credential.helper=", "-c", `credential.helper=${helper}`, ...args],
    { encoding: "utf8", cwd: options.cwd, env },
  );
  if (result.status !== 0 && !options.allowFailure) {
    throw new Error(
      `git ${args[0]} failed: ${(result.stderr || result.stdout).trim().slice(0, 300)}`,
    );
  }
  return result;
}
function gh(args, options = {}) {
  const result = spawnSync("gh", args, { encoding: "utf8", env: { ...env, GH_REPO: repo } });
  if (result.status !== 0 && !options.allowFailure) {
    throw new Error(
      `gh ${args.slice(0, 2).join(" ")} failed: ${(result.stderr || "").trim().slice(0, 300)}`,
    );
  }
  return result;
}
function api(path, fields = {}, method = "GET") {
  const args = ["api", path];
  if (method !== "GET") args.push("-X", method);
  for (const [key, value] of Object.entries(fields)) args.push("-f", `${key}=${value}`);
  const text = gh(args).stdout.trim();
  return text ? JSON.parse(text) : null;
}

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
process.chdir(root);

/** The version that the reader of the file (scripts/kiro-cli-version.sh) finds in `file`. */
function readVersion(file) {
  return execFileSync("bash", [join(here, "kiro-cli-version.sh"), file], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** The version file as it is at `ref`, read through scripts/kiro-cli-version.sh. */
function versionAt(ref) {
  const dir = mkdtempSync(join(tmpdir(), "kiro-cli-version-"));
  try {
    const file = join(dir, "kiro-cli.version");
    writeFileSync(file, git(["show", `${ref}:${VERSION_FILE}`]).stdout);
    return readVersion(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function body(current) {
  const how = major
    ? [
        "## A person decides",
        "",
        `This is a **major** version (${current} to ${next}). Auto-merge is **not** turned on. A new major version can change what the bridge depends on without a notice: the launch command and environment of the engine, the ACP methods and what \`session/update\` carries (\`packages/bridge/src/kas-engine.ts\`). \`ci\` samples that, and does not cover all of it. Read what changed first ([how](https://github.com/${repo}/blob/${base}/docs/testing.md#moving-the-version)), and merge by hand when \`ci\` is green and the change is understood.`,
      ]
    : [
        "## Merge",
        "",
        `Auto-merge (rebase) is turned on. GitHub merges this pull request when \`ci\` is green on its last commit, and the deploy pipeline deploys it. When \`ci\` is red, the pull request stays open.`,
      ];
  return [
    marker,
    `Moves the kiro-cli version of the bridge image from **${current}** to **${next}**: the one line of \`${VERSION_FILE}\`, nothing else.`,
    "",
    "## What `ci` proves",
    "",
    `Job \`engine check\` builds the bridge image for linux/arm64 from ${next} and starts the engine in it with a dummy key, as the image's own user and as a non-root user. The engine has to answer \`initialize\` with protocol version 1, answer \`session/prompt\` for an unknown session with SessionNotFoundError, and get as far as Kiro with \`session/new\` (which Kiro rejects, because the key is a dummy one) ([the smoke](https://github.com/${repo}/blob/${base}/docs/testing.md#building-the-bridge-image-and-the-engine-smoke)).`,
    "",
    "## What it does not prove",
    "",
    "A real session. There is no Kiro key in CI and no real session after a deploy, so a version that starts and answers these, and then breaks real turns, is found only by a real session.",
    "",
    ...how,
    "",
    "## Going back",
    "",
    `Revert this change, or open a pull request with \`echo ${current} > ${VERSION_FILE}\`. The pipeline deploys it like any merge, and the next run of the workflow does not move the version back to ${next} on its own: a pull request that a person closed is not opened again for the same version.`,
    "",
    `Opened by the workflow [kiro-cli version](${runUrl}), see [The kiro-cli version](https://github.com/${repo}/blob/${base}/docs/pipeline.md#the-kiro-cli-version).`,
  ].join("\n");
}

/** Is every commit of the branch one that this script made, and what version does it hold? */
function inspect(sha) {
  const listing = git([
    "log",
    "--format=%H%x09%ae%x09%an%x09%s",
    `refs/remotes/${remote}/${base}..${sha}`,
  ])
    .stdout.split("\n")
    .filter(Boolean)
    .map((row) => row.split("\t"));
  const foreign = listing.find(
    ([, email, , subject]) => email !== BOT_EMAIL || !SUBJECT.test(subject ?? ""),
  );
  if (foreign) return { ours: false, who: `${foreign[0].slice(0, 12)} by ${foreign[2]}`, sha };
  const files = git(["diff", "--name-only", `refs/remotes/${remote}/${base}...${sha}`])
    .stdout.split("\n")
    .filter(Boolean);
  if (files.some((f) => f !== VERSION_FILE)) {
    return { ours: false, who: `${sha.slice(0, 12)}, which changes ${files.join(", ")}`, sha };
  }
  return { ours: true, version: versionAt(sha), sha };
}

/** Makes the branch again from the base, with the one commit, and pushes it. Returns its sha. */
function makeBranch(current, replacing) {
  const dir = mkdtempSync(join(tmpdir(), "kiro-cli-branch-"));
  try {
    git(["worktree", "add", "--detach", join(dir, "tree"), `refs/remotes/${remote}/${base}`]);
    const tree = join(dir, "tree");
    writeFileSync(join(tree, VERSION_FILE), `${next}\n`);
    if (readVersion(join(tree, VERSION_FILE)) !== next)
      throw new Error("the version file does not read back");
    git(["add", "--", VERSION_FILE], { cwd: tree });
    const staged = git(["diff", "--cached", "--name-only"], { cwd: tree }).stdout.trim();
    if (staged !== VERSION_FILE) throw new Error(`the commit would change ${show(staged)}`);
    const message = [
      title,
      "",
      `Moves ${VERSION_FILE} from ${current} to ${next}.`,
      ...(runUrl ? ["", `Workflow run: ${runUrl}`] : []),
    ].join("\n");
    git(
      [
        "-c",
        `user.name=${BOT_NAME}`,
        "-c",
        `user.email=${BOT_EMAIL}`,
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--no-verify",
        "-m",
        message,
      ],
      { cwd: tree },
    );
    const sha = git(["rev-parse", "HEAD"], { cwd: tree }).stdout.trim();
    // Replace only the branch that was inspected: a push that came in since fails the lease.
    const lease = replacing
      ? [`--force-with-lease=refs/heads/${branch}:${replacing}`]
      : [`--force-with-lease=refs/heads/${branch}:`];
    git(["push", ...lease, remote, `${sha}:refs/heads/${branch}`], { cwd: tree });
    return sha;
  } finally {
    git(["worktree", "remove", "--force", join(dir, "tree")], { allowFailure: true });
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Turns auto-merge on or off so that it is what the version needs. */
function autoMerge(number, sha, { rewritten }) {
  const pull = api(`repos/${repo}/pulls/${number}`);
  const on = Boolean(pull?.auto_merge);
  if (major) {
    if (on) {
      gh(["pr", "merge", String(number), "--disable-auto"]);
      say(
        `Auto-merge is turned off on pull request #${number}: a major version waits for a person.`,
      );
    } else {
      say(
        `Pull request #${number} is for a major version: auto-merge stays off, a person decides.`,
      );
    }
    return;
  }
  if (on && !rewritten) {
    say(`Auto-merge is on for pull request #${number} already.`);
    return;
  }
  // A branch that was made again gets a clean start: off, then on for the new head.
  if (on) gh(["pr", "merge", String(number), "--disable-auto"], { allowFailure: true });
  const merge = gh(
    ["pr", "merge", String(number), "--auto", "--rebase", "--match-head-commit", sha],
    { allowFailure: true },
  );
  if (merge.status !== 0) {
    die(
      `Auto-merge could not be turned on for pull request #${number}, which stays open: ${(merge.stderr || "").trim().slice(0, 300)}. Check that "Allow auto-merge" is on (repository Settings, General, Pull Requests), that rebase merging is allowed, and that the ruleset for ${base} requires the check ci: GitHub allows auto-merge only where a check is required. docs/pipeline.md, "The kiro-cli version", lists the settings.`,
    );
  }
  say(
    `Auto-merge (rebase) is turned on for pull request #${number}, for commit ${sha.slice(0, 12)}.`,
  );
}

try {
  git(["fetch", "--no-tags", remote, `+refs/heads/${base}:refs/remotes/${remote}/${base}`]);
  const current = versionAt(`refs/remotes/${remote}/${base}`);
  if (compare(next, current) <= 0) {
    say(`${base} holds kiro-cli ${current}, and ${next} is not newer: nothing to do.`);
    throw new Stop();
  }

  const listed = git(["ls-remote", "--heads", remote, `refs/heads/${branch}`]).stdout.trim();
  const remoteSha = listed ? listed.split(/\s+/)[0] : "";
  if (remoteSha) {
    git(["fetch", "--no-tags", remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`]);
  }

  const head = `${owner}:${branch}`;
  const [open] =
    api(`repos/${repo}/pulls?state=open&head=${encodeURIComponent(head)}&per_page=100`) ?? [];

  if (!open) {
    const closed =
      api(`repos/${repo}/pulls?state=closed&head=${encodeURIComponent(head)}&per_page=100`) ?? [];
    const declined = closed.find(
      (pull) =>
        !pull.merged_at && (pull.title === title || String(pull.body ?? "").includes(marker)),
    );
    if (declined) {
      say(
        `Pull request #${declined.number} for kiro-cli ${next} was closed without a merge: it is not opened again for this version. A newer version opens one.`,
      );
      throw new Stop();
    }
  }

  let state = null;
  if (remoteSha) {
    state = inspect(remoteSha);
    if (!state.ours) {
      warn(
        `The branch ${branch} has a commit that ${BOT_NAME} did not make (${state.who}). It is not overwritten, and nothing else is done until a person merges, closes or deletes it.`,
      );
      throw new Stop();
    }
  }

  if (open && !state) {
    throw new Error(
      `Pull request #${open.number} is open, and the branch ${branch} is not on ${remote}.`,
    );
  }
  if (open) {
    const same = state.version === next;
    if (compare(state.version, next) > 0) {
      say(
        `Pull request #${open.number} is for kiro-cli ${state.version}, which is newer than ${next}: left alone.`,
      );
      throw new Stop();
    }
    if (same) {
      say(`Pull request #${open.number} is open for kiro-cli ${next} already.`);
      autoMerge(open.number, state.sha, { rewritten: false });
    } else {
      const sha = makeBranch(current, remoteSha);
      api(`repos/${repo}/pulls/${open.number}`, { title, body: body(current) }, "PATCH");
      say(
        `Pull request #${open.number} moved from kiro-cli ${state.version} to ${next} (title, body and branch, now ${sha.slice(0, 12)}).`,
      );
      autoMerge(open.number, sha, { rewritten: true });
    }
  } else {
    const sha = makeBranch(current, remoteSha);
    const created = api(
      `repos/${repo}/pulls`,
      { title, body: body(current), head: branch, base },
      "POST",
    );
    say(
      `Opened pull request #${created.number} for kiro-cli ${next}: ${created.html_url ?? ""}`.trim(),
    );
    autoMerge(created.number, sha, { rewritten: false });
  }
} catch (error) {
  if (!(error instanceof Stop)) {
    die(String(error.message ?? error));
  }
}
summary();
