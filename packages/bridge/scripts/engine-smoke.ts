#!/usr/bin/env node
/**
 * The engine smoke on a built bridge image (src/engine-smoke.ts says what it judges). Use
 * `scripts/engine-smoke.sh`, which builds the image from the version in
 * packages/bridge/kiro-cli.version and runs this as the image's own user and as a non-root user;
 * CI runs that script. Needs Docker, no secret and no AWS credentials: the engine gets a dummy key.
 *
 *   node packages/bridge/scripts/engine-smoke.ts --image <ref> --expect-version <x.y.z> [--user 10001:10001]
 *       [--platform linux/arm64] [--timeout-ms 90000]
 *
 * Exit 0 when the image is the expected version and the engine gave every answer; 1 otherwise.
 */

import { execFileSync, spawn } from "node:child_process";
import { parseArgs } from "node:util";
import {
  checkImageVersion,
  dockerRunArgs,
  runEngineSmoke,
  type SmokeResult,
  smokeSpec,
  stderrLogger,
} from "../src/engine-smoke.ts";
import type { SpawnFn } from "../src/transport.ts";

const { values } = parseArgs({
  options: {
    image: { type: "string" },
    "expect-version": { type: "string" },
    user: { type: "string" },
    platform: { type: "string", default: "linux/arm64" },
    "timeout-ms": { type: "string", default: "90000" },
  },
});

const image = values.image;
const expected = values["expect-version"];
if (!image || !expected) {
  process.stderr.write(
    "usage: engine-smoke.ts --image <ref> --expect-version <x.y.z> [--user uid:gid]\n",
  );
  process.exit(2);
}
const platform = values.platform;
const user = values.user;
const timeoutMs = Number(values["timeout-ms"]);
const who = user ? `as user ${user}` : "as the image's own user";

const docker = (args: string[]): string =>
  execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

// 1. What the image says about itself.
const env = JSON.parse(
  docker(["image", "inspect", "--format", "{{json .Config.Env}}", image]),
) as string[];
const envVersion = env
  .find((e) => e.startsWith("KIRO_CLI_VERSION="))
  ?.slice("KIRO_CLI_VERSION=".length);
const kasEntries = docker([
  "run",
  "--rm",
  "--platform",
  platform ?? "linux/arm64",
  "--entrypoint",
  "/bin/sh",
  image,
  "-c",
  "ls /opt/kiro/kas",
])
  .split("\n")
  .filter((e) => e !== "");
const problems = checkImageVersion({ expected, envVersion, kasEntries });
process.stdout.write(
  `image ${image}: KIRO_CLI_VERSION=${envVersion ?? "(not set)"}, engine release ${kasEntries.filter((e) => e !== "current").join(", ")}\n`,
);
if (problems.length > 0) {
  for (const p of problems) process.stdout.write(`FAIL image: ${p}\n`);
  process.exit(1);
}

// 2. The engine, started in the image the way the Lambda handlers start it.
const name = `engine-smoke-${process.pid}-${Date.now()}`;
const spec = smokeSpec();
const spawnFn: SpawnFn = (s) =>
  spawn(
    "docker",
    dockerRunArgs(s, {
      name,
      ref: image,
      ...(platform ? { platform } : {}),
      ...(user ? { user } : {}),
    }),
    {
      stdio: ["pipe", "pipe", "pipe"],
    },
  ) as ReturnType<SpawnFn>;

let result: SmokeResult;
try {
  result = await runEngineSmoke({ spawnFn, spec, timeoutMs, logger: stderrLogger() });
} finally {
  // `docker run` forwards SIGTERM, but a stuck container must not outlive the smoke.
  try {
    docker(["rm", "-f", name]);
  } catch {
    // It is gone already.
  }
}

for (const a of result.answers) {
  process.stdout.write(`${a.ok ? "PASS" : "FAIL"} ${who}: ${a.name}: ${a.detail}\n`);
}
process.stdout.write(
  `${result.ok ? "engine smoke passed" : "ENGINE SMOKE FAILED"} ${who}, kiro-cli ${expected}, in ${result.elapsedMs} ms\n`,
);
process.exit(result.ok ? 0 : 1);
