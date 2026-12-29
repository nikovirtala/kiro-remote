#!/usr/bin/env node
// Opens, moves or leaves alone the pull request that changes packages/bridge/kiro-cli.version to
// a newer kiro-cli, and turns GitHub's auto-merge on for it (minor and patch) or leaves the merge
// to a person (major). The workflow runs it after scripts/kiro-cli-latest.mjs found a newer,
// served version; running it again is safe.
//
// One fixed branch (kiro-cli/version), made from main, with one commit `build(bridge): use
// kiro-cli <version>` that changes only the version file, by github-actions[bot]:
//
//   - A version that the version file on main has held before, and holds no longer, is never
//     proposed again: it was reverted or moved away from, by a merge or by hand. The git history
//     of the file on main decides, not the titles of pull requests. A later version is proposed.
//   - A draft pull request is held by a person: it is left alone, and not moved to a newer
//     version, until it is marked ready for review.
//   - An open pull request for the same version is left alone, except that auto-merge is turned
//     on if it should be and is not (or off, for a major version).
//   - An open one for an older version moves to the new one. Auto-merge is turned off, and read
//     back as off, before anything is pushed; then the branch is made again from main (replacing
//     only a branch that this script made), and the title and body change.
//   - One that a person closed without merging is not opened again for that version. A newer
//     version opens one.
//   - A commit on the branch that this script did not make is a person's. It is never overwritten:
//     the script says so and stops, with a warning while a pull request is open for the branch,
//     and red when none is, because then no version is proposed until a person merges the commit
//     or deletes the branch (closing the pull request is not enough).
//   - An open pull request for the same version whose body does not hold the marker of that
//     version (a run that failed between the push and the edit) gets its title and body repaired
//     first. The title alone is not looked at: a person may have changed it, and the body's
//     marker says which version the pull request is for.
//   - An open pull request of the workflow for a version that main held and left gets auto-merge
//     turned off, read back as off.
//   - GitHub may answer a read right after a write with the old state: such reads, and gh pr merge
//     right after the pull request is opened, are tried again a few times, and fail closed.
//   - Minor or patch is worked out from main's version and the new one, and KIRO_CLI_OUTCOME must
//     say the same. A major version never has auto-merge.
//   - After `gh pr merge --auto` the pull request is read back: GitHub may have merged it at once
//     (its checks were green already), or turned auto-merge on, and the log says which.
//   - Auto-merge that cannot be turned on fails the run (exit 1), and the pull request stays.
//
// A write that the token may not make fails with the permission it needs: GitHub has no way to ask
// what a fine-grained token may write without writing (scripts/kiro-cli-token-check.mjs).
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
//   KIRO_CLI_READ_DELAY_MS  the wait between tries of a read right after a write (default 2000)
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
import { compare, isVersion, kind, show } from "./kiro-cli-semver.mjs";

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
const delayMs = Number.parseInt(env.KIRO_CLI_READ_DELAY_MS ?? "2000", 10);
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
if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 60_000) {
  die(
    `KIRO_CLI_READ_DELAY_MS must be a number of milliseconds up to 60000: ${show(env.KIRO_CLI_READ_DELAY_MS)}`,
  );
}
if (!/^[A-Za-z0-9._-]+$/.test(remote))
  die(`KIRO_CLI_REMOTE is not a plain remote name: ${show(remote)}`);
const owner = repo.split("/")[0];
// Set once main's version is known: what the versions say, never only what the caller said.
let major = false;
const SECRET = "KIRO_CLI_VERSION_TOKEN";
const REPLACE = `docs/pipeline.md, "Replacing the token", says how to make a token with Contents and Pull requests, read and write, and store it in ${SECRET}.`;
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
    // No prompt: a remote that refuses the helper's answer fails instead of waiting for a person.
    { encoding: "utf8", cwd: options.cwd, env: { ...env, GIT_TERMINAL_PROMPT: "0" } },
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
        `Auto-merge (rebase) is turned on. GitHub merges this pull request when \`ci\` is green on its head commit, and the deploy pipeline deploys it. When \`ci\` is red, the pull request stays open. A later push to the branch by anyone with write access keeps auto-merge on, and GitHub then merges that commit once \`ci\` is green on it. To hold the pull request, mark it as a draft: the workflow leaves a draft alone.`,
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
    `Revert this change, or open a pull request with \`echo ${current} > ${VERSION_FILE}\`. The pipeline deploys it like any merge, and the workflow never proposes ${next} again: a version that the file on ${base} has held and holds no longer is not proposed again, and a later version is.`,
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
    const pushed = git(["push", ...lease, remote, `${sha}:refs/heads/${branch}`], {
      cwd: tree,
      allowFailure: true,
    });
    if (pushed.status !== 0) {
      throw new Error(
        `git push failed (${(pushed.stderr || pushed.stdout).trim().slice(0, 300)}): could not push ${branch}: a token without Contents: Read and write is refused here, and a branch that changed since it was read is not replaced. ${REPLACE}`,
      );
    }
    return sha;
  } finally {
    git(["worktree", "remove", "--force", join(dir, "tree")], { allowFailure: true });
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Is a gh error GitHub refusing the token, rather than a setting or a state? */
const refusedToken = (text) =>
  /not accessible by (personal access|integration)|HTTP 403|FORBIDDEN|Must have (admin|push)/i.test(
    text,
  );

/** A write to the pull requests API, failing with the permission it needs. */
function write(path, fields, method, what) {
  try {
    return api(path, fields, method);
  } catch (error) {
    const said = String(error.message ?? error);
    if (refusedToken(said)) {
      throw new Error(
        `GitHub refused ${what} to the token in ${SECRET} (${said}): it needs Pull requests: Read and write on ${repo}. ${REPLACE}`,
      );
    }
    throw error;
  }
}

/** The pull request as GitHub holds it now. */
const pullNow = (number) => api(`repos/${repo}/pulls/${number}`);

const TRIES = 5;
const pause = () => {
  if (delayMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
};

/** Reads the pull request until `ok` holds, up to TRIES times; returns the last read. */
function pullUntil(number, ok) {
  let pull;
  for (let i = 0; i < TRIES; i++) {
    if (i > 0) pause();
    pull = pullNow(number);
    if (ok(pull)) return pull;
  }
  return pull;
}

/**
 * Turns auto-merge off and reads it back as off. Anything else stops the run before a push or an
 * edit: a major version, or a branch about to change, must not merge on a green ci by itself.
 */
function ensureOff(number, why) {
  if (!pullNow(number)?.auto_merge) return false;
  const off = gh(["pr", "merge", String(number), "--disable-auto"], { allowFailure: true });
  if (off.status !== 0) {
    throw new Error(
      `Auto-merge of pull request #${number} could not be turned off (${(off.stderr || "").trim().slice(0, 300)}): nothing was pushed and the pull request was not changed. Turn it off by hand (gh pr merge ${number} --disable-auto) or close the pull request.`,
    );
  }
  if (pullUntil(number, (pull) => !pull?.auto_merge)?.auto_merge) {
    throw new Error(
      `Auto-merge of pull request #${number} is still on after gh pr merge --disable-auto: nothing was pushed and the pull request was not changed. Turn it off by hand (gh pr merge ${number} --disable-auto) or close the pull request.`,
    );
  }
  say(`Auto-merge is turned off on pull request #${number}, and read back as off: ${why}.`);
  return true;
}

/** Turns auto-merge on for the commit `sha`, and says what GitHub did. */
function ensureOn(number, sha) {
  let merge;
  for (let i = 0; i < TRIES; i++) {
    if (i > 0) pause();
    merge = gh(["pr", "merge", String(number), "--auto", "--rebase", "--match-head-commit", sha], {
      allowFailure: true,
    });
    // Tried again only while GitHub does not know the pull request yet (right after the POST).
    if (merge.status === 0 || !/Could not resolve to a PullRequest/i.test(merge.stderr || ""))
      break;
  }
  const said = (merge.stderr || "").trim().slice(0, 300);
  if (merge.status !== 0 && refusedToken(said)) {
    throw new Error(
      `GitHub refused auto-merge to the token in ${SECRET} for pull request #${number}, which stays open: ${said}. The token has Contents and Pull requests, read and write; if GitHub names another permission (the header X-Accepted-GitHub-Permissions of a REST call, or the error of the GraphQL mutation enablePullRequestAutoMerge), add it to the token. ${REPLACE}`,
    );
  }
  if (merge.status !== 0) {
    throw new Error(
      `Auto-merge could not be turned on for pull request #${number}, which stays open: ${said}. Check that "Allow auto-merge" is on (repository Settings, General, Pull Requests), that rebase merging is allowed, and that the ruleset for ${base} requires the check ci: GitHub allows auto-merge only where a check is required. docs/pipeline.md, "The kiro-cli version", lists the settings.`,
    );
  }
  const pull = pullUntil(number, (p) => Boolean(p?.merged || p?.auto_merge));
  if (pull?.merged) {
    say(
      `Pull request #${number} was merged at once (commit ${sha.slice(0, 12)}): its checks were green already.`,
    );
  } else if (pull?.auto_merge) {
    say(
      `Auto-merge (rebase) is turned on for pull request #${number}, for commit ${sha.slice(0, 12)}. GitHub merges it when ci is green on its head commit.`,
    );
  } else {
    throw new Error(
      `Auto-merge is not on for pull request #${number} after gh pr merge --auto, and it was not merged. It stays open; read it with gh pr view ${number}.`,
    );
  }
}

/** The newest commit on the base whose version file held `version`, or "". */
function heldBefore(version) {
  const shallow = git(["rev-parse", "--is-shallow-repository"]).stdout.trim();
  if (shallow === "true") {
    throw new Error(
      "the clone is shallow, so the history of the version file on the base cannot be read: check out with fetch-depth: 0.",
    );
  }
  const commits = git([
    "log",
    "--format=%H",
    "--full-history",
    `refs/remotes/${remote}/${base}`,
    "--",
    VERSION_FILE,
  ])
    .stdout.split("\n")
    .filter(Boolean);
  for (const sha of commits) {
    let held;
    try {
      held = versionAt(sha);
    } catch {
      continue; // a commit that removed the file, or one that held no version
    }
    if (held === version) return sha;
  }
  return "";
}

try {
  git(["fetch", "--no-tags", remote, `+refs/heads/${base}:refs/remotes/${remote}/${base}`]);
  const current = versionAt(`refs/remotes/${remote}/${base}`);
  if (!isVersion(current)) {
    throw new Error(
      `${base} holds ${show(current)}, which is not three plain numbers without leading zeros.`,
    );
  }
  if (compare(next, current) <= 0) {
    say(`${base} holds kiro-cli ${current}, and ${next} is not newer: nothing to do.`);
    throw new Stop();
  }
  const change = kind(current, next);
  if (change !== outcome) {
    throw new Error(
      `KIRO_CLI_OUTCOME is ${outcome}, but ${current} to ${next} is a ${change} version: nothing is done.`,
    );
  }
  major = change === "major";

  const held = heldBefore(next);

  const listed = git(["ls-remote", "--heads", remote, `refs/heads/${branch}`]).stdout.trim();
  const remoteSha = listed ? listed.split(/\s+/)[0] : "";
  if (remoteSha) {
    git(["fetch", "--no-tags", remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`]);
  }

  const head = `${owner}:${branch}`;
  const [open] =
    api(`repos/${repo}/pulls?state=open&head=${encodeURIComponent(head)}&per_page=100`) ?? [];

  if (held) {
    say(
      `${base} held kiro-cli ${next} before (commit ${held.slice(0, 12)}) and holds ${current} now: ${next} is not proposed again. A later version is.`,
    );
    // A pull request of the workflow for that version must not merge it again on a green ci.
    const ours = remoteSha ? inspect(remoteSha) : null;
    if (open && ours?.ours && ours.version === next) {
      if (!ensureOff(open.number, `${base} held kiro-cli ${next} before and left it`)) {
        say(`Pull request #${open.number} is for kiro-cli ${next}, and auto-merge is off on it.`);
      }
    }
    throw new Stop();
  }

  if (open?.draft) {
    say(
      `Pull request #${open.number} is a draft: a person holds it, and it is left alone. Mark it ready for review to let the workflow move it and merge it.${open.title === title ? "" : ` It is not moved to kiro-cli ${next}.`}`,
    );
    throw new Stop();
  }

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
      const what = `The branch ${branch} has a commit that ${BOT_NAME} did not make (${state.who}). It is not overwritten.`;
      const end = "Merge it, or delete the branch; closing the pull request is not enough.";
      if (open) {
        warn(`${what} Nothing else is done while it is there. ${end}`);
        throw new Stop();
      }
      throw new Error(
        `${what} No pull request is open for it, so no version is proposed until a person acts. ${end}`,
      );
    }
  }

  if (open && !state) {
    throw new Error(
      `Pull request #${open.number} is open, and the branch ${branch} is not on ${remote}.`,
    );
  }
  if (open) {
    if (compare(state.version, next) > 0) {
      say(
        `Pull request #${open.number} is for kiro-cli ${state.version}, which is newer than ${next}: left alone.`,
      );
      throw new Stop();
    }
    if (state.version === next) {
      say(`Pull request #${open.number} is open for kiro-cli ${next} already.`);
      if (!String(open.body ?? "").includes(marker)) {
        write(
          `repos/${repo}/pulls/${open.number}`,
          { title, body: body(current) },
          "PATCH",
          `the edit of pull request #${open.number}`,
        );
        say(`Pull request #${open.number} said an older version: its title and body are repaired.`);
      }
      if (major) {
        if (!ensureOff(open.number, "a major version waits for a person")) {
          say(
            `Pull request #${open.number} is for a major version: auto-merge stays off, a person decides.`,
          );
        }
      } else if (pullNow(open.number)?.auto_merge) {
        say(`Auto-merge is on for pull request #${open.number} already.`);
      } else {
        ensureOn(open.number, state.sha);
      }
    } else {
      // Off, and read back as off, before the branch or the pull request changes.
      ensureOff(
        open.number,
        major ? "a major version waits for a person" : `the branch moves to kiro-cli ${next}`,
      );
      const sha = makeBranch(current, remoteSha);
      write(
        `repos/${repo}/pulls/${open.number}`,
        { title, body: body(current) },
        "PATCH",
        `the edit of pull request #${open.number}`,
      );
      say(
        `Pull request #${open.number} moved from kiro-cli ${state.version} to ${next} (title, body and branch, now ${sha.slice(0, 12)}).`,
      );
      if (major) {
        say(
          `Pull request #${open.number} is for a major version: auto-merge stays off, a person decides.`,
        );
      } else {
        ensureOn(open.number, sha);
      }
    }
  } else {
    const sha = makeBranch(current, remoteSha);
    const created = write(
      `repos/${repo}/pulls`,
      { title, body: body(current), head: branch, base },
      "POST",
      "a new pull request",
    );
    say(
      `Opened pull request #${created.number} for kiro-cli ${next}: ${created.html_url ?? ""}`.trim(),
    );
    if (major) {
      say(
        `Pull request #${created.number} is for a major version: auto-merge stays off, a person decides.`,
      );
    } else {
      ensureOn(created.number, sha);
    }
  }
} catch (error) {
  if (!(error instanceof Stop)) {
    die(String(error.message ?? error));
  }
}
summary();
