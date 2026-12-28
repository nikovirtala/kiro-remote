/**
 * The engine smoke (src/engine-smoke.ts) against a fake engine in a real child process: it passes
 * for an engine that answers as kiro-cli's does, ends as soon as it has the answers, and fails,
 * saying which answer, for every engine that does not. The failing cases are the proof that the
 * job `engine` of CI can fail.
 */

import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import {
  checkImageVersion,
  dockerRunArgs,
  IDENTITY_REQUIRED,
  runEngineSmoke,
  type SmokeResult,
  smokeSpec,
} from "../src/engine-smoke.ts";
import {
  KAS_NODE_PATH,
  KAS_SERVER_PATH,
  KIRO_APP_ENDPOINT,
  kasSpawnSpec,
} from "../src/kas-engine.ts";
import { defaultSpawn, type SpawnFn } from "../src/transport.ts";

const FAKE_ENGINE = fileURLToPath(new URL("./fake-smoke-engine.ts", import.meta.url));

function smoke(mode: string, timeoutMs = 10_000) {
  const children: ChildProcessWithoutNullStreams[] = [];
  const spawnFn: SpawnFn = (spec) => {
    const child = defaultSpawn({
      command: process.execPath,
      args: [FAKE_ENGINE],
      env: { ...spec.env, FAKE_SMOKE_MODE: mode },
    });
    children.push(child);
    return child;
  };
  return { children, run: () => runEngineSmoke({ spawnFn, timeoutMs }) };
}

const failed = (r: SmokeResult) => r.answers.filter((a) => !a.ok);

describe("the engine smoke", () => {
  test("passes for an engine that answers as kiro-cli's does, and stops it", async () => {
    const s = smoke("good");
    const r = await s.run();
    expect(r.ok).toBe(true);
    expect(r.answers.map((a) => [a.name, a.ok])).toEqual([
      ["initialize", true],
      ["session/prompt for an unknown session", true],
      ["session/new", true],
    ]);
    expect(r.answers[2]?.detail).toContain(IDENTITY_REQUIRED);
    // The engine is gone when the smoke returns.
    expect(s.children[0]?.exitCode ?? s.children[0]?.signalCode).not.toBeNull();
  });

  test("ends as soon as it has the answers, not after a fixed time", async () => {
    const r = await smoke("good", 60_000).run();
    expect(r.ok).toBe(true);
    expect(r.elapsedMs).toBeLessThan(10_000);
  });

  test.each([
    ["new-succeeds", "session/new", /succeeded with the dummy key/],
    ["new-untrusted", "session/new", /expected "Identity provider is required".*untrusted runs/],
    ["prompt-succeeds", "session/prompt for an unknown session", /it succeeded/],
    ["prompt-other-error", "session/prompt for an unknown session", /not SessionNotFoundError/],
    ["prompt-renamed", "session/prompt for an unknown session", /not SessionNotFoundError/],
    ["no-load", "initialize", /agentCapabilities\.loadSession/],
    ["no-delete", "initialize", /sessionCapabilities\.delete/],
    ["protocol-2", "initialize", /protocolVersion 1 \(got 2\)/],
  ])("fails when the engine answers differently: %s", async (mode, name, detail) => {
    const r = await smoke(mode).run();
    expect(r.ok).toBe(false);
    expect(failed(r)[0]).toMatchObject({ name, ok: false });
    expect(failed(r)[0]?.detail).toMatch(detail);
  });

  test("fails, naming the answers not asked, at the first wrong answer", async () => {
    const r = await smoke("no-load").run();
    expect(r.answers.at(-1)).toMatchObject({
      name: "not asked",
      ok: false,
      detail: "session/prompt for an unknown session, session/new",
    });
  });

  test("fails when the engine does not answer within the bound", async () => {
    const r = await smoke("silent", 400).run();
    expect(r.ok).toBe(false);
    expect(failed(r)[0]).toMatchObject({ name: "initialize" });
    expect(failed(r)[0]?.detail).toMatch(/400 ms|timed out/);
  });

  test("fails when only the last answer is missing", async () => {
    const r = await smoke("new-hangs", 1500).run();
    expect(r.ok).toBe(false);
    expect(r.answers.slice(0, 2).every((a) => a.ok)).toBe(true);
    expect(failed(r)[0]).toMatchObject({ name: "session/new" });
  });

  test("fails when the engine exits", async () => {
    const r = await smoke("exits").run();
    expect(r.ok).toBe(false);
    expect(failed(r)[0]?.name).toBe("initialize");
    expect(failed(r)[0]?.detail).toMatch(/exited|not connected|EPIPE/);
  });
});

describe("what the smoke starts", () => {
  test("is the launch command and environment of the bridge, with the dummy key", () => {
    const spec = smokeSpec();
    expect(spec.command).toBe(KAS_NODE_PATH);
    expect(spec.args).toEqual([
      "--experimental-wasm-modules",
      KAS_SERVER_PATH,
      "--transport=stdio",
    ]);
    expect(spec.env).toMatchObject({
      KIRO_API_KEY: "dummy",
      CLOUD_CONFIG_ENDPOINT: KIRO_APP_ENDPOINT,
      KIRO_REMOTE_SESSIONS_ENDPOINT: KIRO_APP_ENDPOINT,
      NODE_USE_SYSTEM_CA: "1",
      HOME: "/tmp",
      KIRO_HOME: "/tmp/.kiro",
    });
    // The same spec the bridge builds for a real key, but for the key and the directories.
    const real = kasSpawnSpec({
      env: {},
      apiKey: "dummy",
      home: { root: "/tmp", home: "/tmp", kiroHome: "/tmp/.kiro", workspace: "/tmp", tmp: "/tmp" },
    });
    expect(spec).toEqual(real);
  });

  test("runs in docker with that command as the entrypoint, as the user asked", () => {
    const args = dockerRunArgs(smokeSpec(), {
      name: "n",
      ref: "img:1",
      platform: "linux/arm64",
      user: "10001:10001",
    });
    expect(args.slice(0, 3)).toEqual(["run", "--rm", "-i"]);
    expect(args).toContain("--user");
    expect(args[args.indexOf("--user") + 1]).toBe("10001:10001");
    expect(args[args.indexOf("--platform") + 1]).toBe("linux/arm64");
    expect(args[args.indexOf("--entrypoint") + 1]).toBe(KAS_NODE_PATH);
    expect(args).toContain("KIRO_API_KEY=dummy");
    // The image comes right before the engine's own arguments.
    expect(args.slice(args.indexOf("img:1"))).toEqual([
      "img:1",
      "--experimental-wasm-modules",
      KAS_SERVER_PATH,
      "--transport=stdio",
    ]);
    expect(dockerRunArgs(smokeSpec(), { name: "n", ref: "img:1" })).not.toContain("--user");
  });
});

describe("checkImageVersion", () => {
  const ok = {
    expected: "3.14.0",
    envVersion: "3.14.0",
    kasEntries: ["3.14.0-f9d7bba975045f27", "current"],
  };

  test("accepts an image built from the expected version", () => {
    expect(checkImageVersion(ok)).toEqual([]);
  });

  test("names an image whose environment is another version", () => {
    expect(checkImageVersion({ ...ok, envVersion: "3.8.0" })).toEqual([
      "the image's KIRO_CLI_VERSION is 3.8.0, not 3.14.0",
    ]);
    expect(checkImageVersion({ ...ok, envVersion: undefined })[0]).toMatch(/not set/);
  });

  test("names an engine release of another version, or more than one, or no current link", () => {
    expect(checkImageVersion({ ...ok, kasEntries: ["3.8.0-52f5cb6e", "current"] })[0]).toMatch(
      /3\.8\.0-52f5cb6e, not one release named 3\.14\.0-<hash>/,
    );
    expect(
      checkImageVersion({ ...ok, kasEntries: ["3.14.0-a", "3.14.0-b", "current"] })[0],
    ).toMatch(/3\.14\.0-a, 3\.14\.0-b/);
    expect(checkImageVersion({ ...ok, kasEntries: ["3.14.0-a"] })).toEqual([
      "/opt/kiro/kas/current is missing",
    ]);
  });
});
