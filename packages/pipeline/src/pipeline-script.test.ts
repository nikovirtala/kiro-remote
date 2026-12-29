/**
 * `scripts/pipeline.sh bootstrap` and the email subscription of the pipeline's topic. The stack's
 * subscription follows the context `pipelineAlarmEmail`, so a deploy that runs without the address
 * removes the confirmed subscription. These tests run the real script with a fake `aws` and a fake
 * `pnpm` (they record their calls and answer from the environment), and no address of a person:
 * every address here is on example.com.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const SCRIPT = path.join(ROOT, "scripts", "pipeline.sh");
const CONNECTION =
  "arn:aws:codeconnections:eu-north-1:827333031966:connection/00000000-0000-0000-0000-000000000000";
const TOPIC = "arn:aws:sns:eu-north-1:827333031966:kiro-remote-deployment";

const work = mkdtempSync(path.join(tmpdir(), "pipeline-script-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const FAKE_AWS = `#!/usr/bin/env bash
echo "aws $*" >> "$CALLS"
echo "profile=$AWS_PROFILE region=$AWS_REGION" >> "$CALLS"
case "$1 $2" in
  "sts get-caller-identity") echo 827333031966 ;;
  "ssm get-parameters-by-path") echo 5 ;;
  "codeconnections get-connection") echo AVAILABLE ;;
  "sns list-subscriptions-by-topic")
    if [ -n "\${FAKE_SUBS_ERROR:-}" ]; then echo "$FAKE_SUBS_ERROR" >&2; exit 254; fi
    printf '%s\\n' "\${FAKE_SUBS:-}" ;;
  *) echo "unexpected aws $*" >&2; exit 99 ;;
esac
`;
const FAKE_PNPM = `#!/usr/bin/env bash
echo "pnpm $*" >> "$CALLS"
`;

function bootstrap(args: string[], env: Record<string, string> = {}) {
  const dir = mkdtempSync(path.join(work, "run-"));
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  for (const [name, text] of [
    ["aws", FAKE_AWS],
    ["pnpm", FAKE_PNPM],
  ] as const) {
    writeFileSync(path.join(bin, name), text);
    chmodSync(path.join(bin, name), 0o755);
  }
  const calls = path.join(dir, "calls.log");
  writeFileSync(calls, "");
  const r = spawnSync("bash", [SCRIPT, "bootstrap", "--connection-arn", CONNECTION, ...args], {
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      HOME: dir,
      AWS_PROFILE: "fake",
      CALLS: calls,
      ...env,
    },
  });
  const log = readFileSync(calls, "utf8");
  return {
    status: r.status,
    out: `${r.stdout}${r.stderr}`,
    log,
    deployed: log.includes("cdk deploy"),
    email: /-c pipelineAlarmEmail=(\S+)/.exec(log)?.[1],
  };
}

describe("pipeline.sh bootstrap and the topic's email subscription", () => {
  it("keeps the subscription of the deployed topic when no --alarm-email is given, and says so", () => {
    const r = bootstrap([], { FAKE_SUBS: "owner@example.com" });
    expect(r.status).toBe(0);
    expect(r.email).toBe("owner@example.com");
    expect(r.out).toContain("keeping the email subscription of the topic kiro-remote-deployment");
    // It reads the topic of the stack, with the profile the script resolved (the flag wins).
    const flagged = bootstrap(["--profile", "from-the-flag"], { FAKE_SUBS: "owner@example.com" });
    expect(flagged.log).toContain("profile=from-the-flag region=eu-north-1");
    expect(flagged.log).not.toContain("profile=fake");
    expect(r.log).toContain(`aws sns list-subscriptions-by-topic --topic-arn ${TOPIC}`);
  });

  it("keeps a subscription that is still PendingConfirmation: the read does not filter on the subscription's ARN", () => {
    const r = bootstrap([], { FAKE_SUBS: "owner@example.com" });
    expect(r.log).not.toContain("SubscriptionArn");
    expect(r.email).toBe("owner@example.com");
  });

  it("stops before deploying when the read fails", () => {
    const r = bootstrap([], {
      FAKE_SUBS_ERROR: "An error occurred (AccessDenied) when calling ...",
    });
    expect(r.status).not.toBe(0);
    expect(r.deployed).toBe(false);
    expect(r.out).toContain("could not read the email subscription");
  });

  it("stops before deploying when the read fails even though an address is given", () => {
    const r = bootstrap(["--alarm-email", "owner@example.com"], {
      FAKE_SUBS_ERROR: "An error occurred (Throttling) when calling ...",
    });
    expect(r.status).not.toBe(0);
    expect(r.deployed).toBe(false);
  });

  it("goes on as the first bootstrap when there is no topic", () => {
    const r = bootstrap([], {
      FAKE_SUBS_ERROR:
        "An error occurred (NotFound) when calling the ListSubscriptionsByTopic operation: Topic does not exist",
    });
    expect(r.status).toBe(0);
    expect(r.deployed).toBe(true);
    expect(r.email).toBeUndefined();
  });

  it("goes on when the topic has no subscription yet, and when the answer is None", () => {
    for (const subs of ["", "None"]) {
      const r = bootstrap([], { FAKE_SUBS: subs });
      expect(r.status).toBe(0);
      expect(r.deployed).toBe(true);
      expect(r.email).toBeUndefined();
    }
  });

  it("stops when --alarm-email is empty, 'None' or not an address", () => {
    for (const bad of ["", "None", "not-an-address", "a b@example.com", "a@b"]) {
      const r = bootstrap(["--alarm-email", bad], { FAKE_SUBS: "owner@example.com" });
      expect(r.status, JSON.stringify(bad)).not.toBe(0);
      expect(r.deployed, JSON.stringify(bad)).toBe(false);
      expect(r.out).toContain("--alarm-email is empty or not an email address");
    }
    const joined = bootstrap(["--alarm-email="], { FAKE_SUBS: "owner@example.com" });
    expect(joined.deployed).toBe(false);
  });

  it("says it changes the subscription when the given address differs, and goes on", () => {
    const r = bootstrap(["--alarm-email", "new@example.com"], { FAKE_SUBS: "owner@example.com" });
    expect(r.status).toBe(0);
    expect(r.email).toBe("new@example.com");
    expect(r.out).toContain("CHANGING the email subscription");
    expect(r.out).toContain("from owner@example.com to new@example.com");
  });

  it("does not call a different case of the same address a change", () => {
    const r = bootstrap(["--alarm-email", "Owner@Example.com"], { FAKE_SUBS: "owner@example.com" });
    expect(r.status).toBe(0);
    expect(r.out).not.toContain("CHANGING");
    expect(r.email).toBe("Owner@Example.com");
  });

  it("deploys with the given address when there is no subscription yet", () => {
    const r = bootstrap(["--alarm-email", "new@example.com"], { FAKE_SUBS: "" });
    expect(r.status).toBe(0);
    expect(r.email).toBe("new@example.com");
    expect(r.out).not.toContain("CHANGING");
  });

  it("stops when the topic has several email subscriptions and no address is given, and says to pass one", () => {
    const r = bootstrap([], { FAKE_SUBS: "a@example.com\tb@example.com" });
    expect(r.status).not.toBe(0);
    expect(r.deployed).toBe(false);
    expect(r.out).toContain("pass --alarm-email");
  });

  it("goes on with an address that is given when the topic has several, and announces which one the stack keeps", () => {
    const r = bootstrap(["--alarm-email", "a@example.com"], {
      FAKE_SUBS: "a@example.com\tb@example.com",
    });
    expect(r.status).toBe(0);
    expect(r.email).toBe("a@example.com");
    expect(r.out).toContain("the stack keeps the one that was given, a@example.com");
  });

  it("takes only an answer that is None as a whole for no subscription: an address that starts or ends with None is kept as it is", () => {
    for (const address of ["NoneUser@example.com", "user@None.example.com", "user@example.None"]) {
      const r = bootstrap([], { FAKE_SUBS: address });
      expect(r.status, address).toBe(0);
      expect(r.email, address).toBe(address);
    }
  });

  it("is written for bash 3.2 and set -u: no array, no case conversion, no mapfile", () => {
    const text = readFileSync(SCRIPT, "utf8").replace(/^\s*#.*$/gm, "");
    const bootstrapPart = text.slice(text.indexOf("bootstrap)"), text.indexOf("status|unfreeze"));
    expect(bootstrapPart).not.toMatch(
      /read -r -a|mapfile|readarray|declare -A|\$\{[A-Za-z_]+,,\}|\$\{[A-Za-z_]+\^\^\}|\$\{#[A-Za-z_]+\[@\]\}/,
    );
  });
});
