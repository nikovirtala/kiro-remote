#!/usr/bin/env node
// Does the token of the kiro-cli version workflow still work? Every run asks, with a read, so that
// a token that is missing, expired or revoked is seen on the day it stops working and not on the
// day a new version needs it. It reads what the workflow needs to read: the repository's pull
// requests and the version file on the default branch.
//
// Environment: GH_TOKEN (the secret KIRO_CLI_VERSION_TOKEN), GH_REPO (owner/name). Exit 1 with a
// message that names the secret and says how to replace it. A token with fewer than 14 days left
// is a warning: GitHub tells the date in the header github-authentication-token-expiration.
//
//   node scripts/kiro-cli-token-check.mjs
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const SECRET = "KIRO_CLI_VERSION_TOKEN";
const ENVIRONMENT = "kiro-cli-version";
const WARN_DAYS = 14;

const repo = process.env.GH_REPO ?? "";
const replace = `Replace it as docs/pipeline.md, "Replacing the token", says: create a new fine-grained token (Contents and Pull requests, read and write, for ${repo || "this repository"} only), then run \`gh secret set ${SECRET} --env ${ENVIRONMENT}\`.`;

function summary(text) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
}

function fail(message) {
  console.error(`ERROR: ${message}`);
  if (process.env.GITHUB_ACTIONS) console.error(`::error title=${SECRET}::${message}`);
  summary(`**Error:** ${message}`);
  process.exit(1);
}

if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
  fail(`GH_REPO must be owner/name, and it is ${JSON.stringify(repo.slice(0, 80))}.`);
}
if (!process.env.GH_TOKEN) {
  fail(
    `The secret ${SECRET} of the environment ${ENVIRONMENT} is not set, or this run cannot read it (the environment allows only the branch main). ${replace}`,
  );
}

function read(path) {
  try {
    return execFileSync("gh", ["api", "--include", path], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const said = String(error.stderr || error.message)
      .trim()
      .slice(0, 300);
    const refused = /HTTP 401|Bad credentials/i.test(said);
    fail(
      refused
        ? `GitHub refused the secret ${SECRET} (${said}): the token has expired or was revoked. ${replace}`
        : `The token in ${SECRET} cannot read ${path} (${said}): it lacks Contents or Pull requests read access to ${repo}, or does not include the repository. ${replace}`,
    );
  }
}

const answer = read(`repos/${repo}/pulls?state=open&per_page=1`);
read(`repos/${repo}/contents/packages/bridge/kiro-cli.version`);

const header = answer.match(/^github-authentication-token-expiration:\s*(.+?)\s*$/im);
let line = `The token in ${SECRET} reads ${repo}.`;
if (header) {
  const expires = new Date(header[1].replace(" UTC", "Z").replace(" ", "T"));
  if (Number.isNaN(expires.getTime())) {
    line += ` It expires ${header[1].slice(0, 40)}.`;
  } else {
    const days = Math.floor((expires.getTime() - Date.now()) / 86_400_000);
    line += ` It expires ${expires.toISOString().slice(0, 10)}, in ${days} days.`;
    if (days < WARN_DAYS) {
      const warning = `The token in ${SECRET} expires in ${days} days (${expires.toISOString().slice(0, 10)}). ${replace}`;
      console.error(`WARNING: ${warning}`);
      if (process.env.GITHUB_ACTIONS) console.error(`::warning title=${SECRET}::${warning}`);
      summary(`**Warning:** ${warning}`);
    }
  }
} else {
  line += " GitHub did not say when it expires.";
}
console.log(line);
summary(line);
