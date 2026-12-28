#!/usr/bin/env node
// Is there a newer stable kiro-cli than the one the bridge image is built from?
//
// Reads Kiro's manifest of the latest stable release, compares its version with ours (the one line
// of packages/bridge/kiro-cli.version, read only through scripts/kiro-cli-version.sh), and says
// which of these it is, as one plain line in the log and in the job summary:
//
//   same        Kiro's latest is ours.
//   older       Kiro's latest is older than ours. Never go back.
//   minor       newer minor version (or patch), and the package the image build downloads is
//   patch       served. scripts/kiro-cli-pr.mjs decides what follows (it does not propose a
//               version that main has held before and moved away from).
//   major       newer major version, served. A person decides whether it merges.
//   not-served  newer, but the package the image build downloads does not answer yet. Not an
//               error: the next run tries again.
//
// An unreachable or malformed manifest is an error: exit 1, and the message says what was read.
// The manifest is outside input. Only three plain numbers are a version, they are compared as
// numbers (3.9.0 is less than 3.14.0), and the version goes on only through the environment
// (GITHUB_OUTPUT), never into a command line.
//
// In GitHub Actions it appends `outcome=`, `current=` and `latest=` to $GITHUB_OUTPUT and the line to
// $GITHUB_STEP_SUMMARY. Environment:
//
//   KIRO_CLI_BASE_URL      where Kiro serves the stable channel
//                          (default https://prod.download.cli.kiro.dev/stable)
//   KIRO_CLI_VERSION_FILE  the file to compare with (default packages/bridge/kiro-cli.version)
//
//   node scripts/kiro-cli-latest.mjs
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { compare, isVersion, kind, show } from "./kiro-cli-semver.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const base = (process.env.KIRO_CLI_BASE_URL || "https://prod.download.cli.kiro.dev/stable").replace(
  /\/+$/,
  "",
);

// The package that the image build downloads. packages/bridge/Dockerfile.lambda pipes Kiro's
// install script (https://cli.kiro.dev/install) with `--version <version>`. For a given version the
// script reads <base>/index.json, and on Linux takes kirocli-<arch>-linux.zip, or
// kirocli-<arch>-linux-musl.zip where the C library is older than glibc 2.34 on x86_64 or 2.39 on
// aarch64. The image runs on Amazon Linux 2023 (glibc 2.34) and is built for linux/arm64, so the
// package is the musl one for aarch64. It downloads <base>/<version>/<file> and checks the sha256
// that index.json holds for it.
const PACKAGE = "kirocli-aarch64-linux-musl.zip";

class Failure extends Error {}

const lines = [];
function say(line) {
  lines.push(line);
  console.log(line);
}

function finish(outcome, current, latest) {
  const out = process.env.GITHUB_OUTPUT;
  if (out) appendFileSync(out, `outcome=${outcome}\ncurrent=${current}\nlatest=${latest}\n`);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) appendFileSync(summary, `${lines.join("\n\n")}\n`);
}

function fail(message) {
  console.error(`ERROR: ${message}`);
  if (process.env.GITHUB_ACTIONS) console.error(`::error title=kiro-cli version::${message}`);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) appendFileSync(summary, `${[...lines, `**Error:** ${message}`].join("\n\n")}\n`);
  process.exit(1);
}

/** GET with a timeout and two more tries when the server or the network fails. */
async function get(url, method = "GET") {
  let last;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      last = await fetch(url, { method, signal: AbortSignal.timeout(30_000) });
      if (last.status < 500) return last;
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
  }
  // Still failing: the last answer is the one to report, or the last error.
  if (last instanceof Response) return last;
  throw last;
}

/** What went wrong in a failed fetch: the system error's code (ECONNREFUSED) when it has one. */
function reason(error) {
  const code = error.cause?.code ?? error.cause?.errors?.[0]?.code ?? error.name;
  return show(`${code}: ${error.cause?.message ?? error.message}`);
}

function ours() {
  const args = [`${here}kiro-cli-version.sh`];
  if (process.env.KIRO_CLI_VERSION_FILE) args.push(process.env.KIRO_CLI_VERSION_FILE);
  try {
    return execFileSync("bash", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    throw new Failure(
      String(error.stderr || error.message)
        .trim()
        .replace(/^ERROR: /, ""),
    );
  }
}

async function manifest() {
  const url = `${base}/latest/manifest.json`;
  let response;
  try {
    response = await get(url);
  } catch (error) {
    throw new Failure(`${url} cannot be read: ${reason(error)}`);
  }
  const text = await response.text();
  if (!response.ok) {
    throw new Failure(
      `${url} answered HTTP ${response.status}, which is not a manifest: ${show(text)}`,
    );
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Failure(`${url} is not JSON. It begins: ${show(text)}`);
  }
  if (json === null || typeof json !== "object" || !Array.isArray(json.packages)) {
    throw new Failure(`${url} has no list of packages. It begins: ${show(text)}`);
  }
  if (!isVersion(json.version)) {
    throw new Failure(
      `${url} has a "version" that is not three plain numbers like 3.14.0: ${show(json.version)}`,
    );
  }
  return json;
}

/** Is the package that the image build downloads there? Returns "" when it is, else the reason. */
async function missing(version, packages) {
  const download = `${version}/${PACKAGE}`;
  const entry = packages.find(
    (p) => p && typeof p === "object" && p.download === download && /^[a-f0-9]{64}$/.test(p.sha256),
  );
  if (!entry) return `the manifest lists no ${PACKAGE} for it`;

  // The install script takes the checksum from index.json, so the version must be listed there.
  let index;
  try {
    const response = await get(`${base}/index.json`);
    if (!response.ok) return `${base}/index.json answered HTTP ${response.status}`;
    index = await response.json();
  } catch (error) {
    return `${base}/index.json cannot be read: ${reason(error)}`;
  }
  const release = Array.isArray(index?.versions)
    ? index.versions.find((v) => v?.version === version)
    : undefined;
  const listed = Array.isArray(release?.packages)
    ? release.packages.find((p) => p?.download === download)
    : undefined;
  if (!listed) return `${base}/index.json does not list ${PACKAGE} for it`;
  if (listed.sha256 !== entry.sha256) return "index.json and the manifest differ in its sha256";

  try {
    const response = await get(`${base}/${download}`, "HEAD");
    if (!response.ok) return `${base}/${download} answered HTTP ${response.status}`;
  } catch (error) {
    return `${base}/${download} cannot be read: ${reason(error)}`;
  }
  return "";
}

try {
  const current = ours();
  if (!isVersion(current)) {
    throw new Failure(
      `our kiro-cli version ${show(current)} is not three plain numbers without leading zeros.`,
    );
  }
  const json = await manifest();
  const latest = json.version;
  const order = compare(latest, current);

  if (order === 0) {
    say(`kiro-cli ${latest} is the latest, and it is the one we use: nothing to do.`);
    finish("same", current, latest);
  } else if (order < 0) {
    say(
      `Kiro's latest stable kiro-cli is ${latest}, which is older than ours (${current}): not going back.`,
    );
    finish("older", current, latest);
  } else {
    const why = await missing(latest, json.packages);
    if (why) {
      say(
        `kiro-cli ${latest} is newer than ours (${current}), but it is not served yet: ${why}. The next run tries again.`,
      );
      finish("not-served", current, latest);
    } else {
      const change = kind(current, latest);
      // What happens to it is the next job's to say: main may have held this version before.
      say(
        change === "major"
          ? `kiro-cli ${latest} is a new major version (ours is ${current}), and it is served. A major version waits for a person.`
          : `kiro-cli ${latest} is a new ${change} version (ours is ${current}), and it is served.`,
      );
      finish(change, current, latest);
    }
  }
} catch (error) {
  if (error instanceof Failure) fail(error.message);
  throw error;
}
