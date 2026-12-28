/**
 * The engine smoke: does the engine in the bridge image start, and does it answer the way the
 * bridge needs? It runs the bridge's own client ({@link KasEngine}, with the launch command and
 * environment of {@link kasSpawnSpec}) against the engine, with a dummy key and no secret, and
 * judges three answers:
 *
 * 1. `initialize` answers a result that offers `session/load` and `session/delete`.
 * 2. `session/prompt` for a session the engine does not hold answers SessionNotFoundError, which
 *    {@link isKiroSessionNotFound} recognises. The engine answers it without the network.
 * 3. `session/new` for a cloud sandbox fails with `Identity provider is required`: the dummy key
 *    is rejected by Kiro, which proves the engine got as far as Kiro with the arguments the bridge
 *    sends.
 *
 * It ends as soon as it has the answers, not after a fixed time, and fails when one is missing
 * (the engine did not start, died, or did not answer within the bound) or different. Run it on the
 * image with `scripts/engine-smoke.sh`; CI runs the same script (job `engine`, docs/testing.md).
 */

import type { EngineHome } from "./engine-home.ts";
import { isKiroSessionNotFound, KasEngine, kasSpawnSpec } from "./kas-engine.ts";
import type { Logger } from "./logger.ts";
import type { SpawnFn, SpawnSpec } from "./transport.ts";
import { JsonRpcResponseError } from "./transport.ts";

/** What Kiro answers `session/new` with when it gets the dummy key. */
export const IDENTITY_REQUIRED = "Identity provider is required";

/** The key the smoke gives the engine. It is never valid, and never a real one. */
export const DUMMY_KEY = "dummy";

/** The id of a session no engine holds. */
export const UNKNOWN_SESSION_ID = "sess_engine_smoke_unknown";

/** The directories the engine uses in the image: `/tmp` is the one place every user may write. */
export const SMOKE_HOME: EngineHome = {
  root: "/tmp",
  home: "/tmp",
  kiroHome: "/tmp/.kiro",
  workspace: "/tmp",
  tmp: "/tmp",
};

/** One answer the smoke judges. */
export interface SmokeAnswer {
  /** What was asked, e.g. `initialize`. */
  name: string;
  ok: boolean;
  /** What came back, or what is wrong with it. */
  detail: string;
}

export interface SmokeResult {
  ok: boolean;
  answers: SmokeAnswer[];
  elapsedMs: number;
}

export interface SmokeOptions {
  /** Starts the engine: the one in the image, or a fake in a test. */
  spawnFn: SpawnFn;
  /** The most the whole smoke may take, from the start of the engine. */
  timeoutMs: number;
  /** The engine's launch command, paths and environment; defaults to the bridge's own. */
  spec?: SpawnSpec;
  logger?: Logger;
}

const quiet: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => quiet,
};

/** A logger that writes the transport's errors (an engine that exits badly) to stderr and nothing else. */
export function stderrLogger(): Logger {
  const logger: Logger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: (msg, fields) =>
      process.stderr.write(`  engine: ${msg} ${JSON.stringify(fields ?? {})}\n`),
    child: () => logger,
  };
  return logger;
}

/** The bridge's launch spec for the smoke: its command and environment, the dummy key, `/tmp`. */
export function smokeSpec(env: NodeJS.ProcessEnv = {}): SpawnSpec {
  return kasSpawnSpec({ env, apiKey: DUMMY_KEY, home: SMOKE_HOME });
}

/** The answer to `initialize`, judged for what the bridge calls afterwards. */
export function judgeInitialize(result: unknown): SmokeAnswer {
  const name = "initialize";
  const r = result as {
    protocolVersion?: unknown;
    agentCapabilities?: { loadSession?: unknown; sessionCapabilities?: { delete?: unknown } };
  } | null;
  if (r === null || typeof r !== "object") {
    return { name, ok: false, detail: `no result object: ${JSON.stringify(result)}` };
  }
  const missing: string[] = [];
  if (r.protocolVersion !== 1) missing.push(`protocolVersion 1 (got ${String(r.protocolVersion)})`);
  if (r.agentCapabilities?.loadSession !== true) missing.push("agentCapabilities.loadSession");
  if (typeof r.agentCapabilities?.sessionCapabilities?.delete !== "object") {
    missing.push("agentCapabilities.sessionCapabilities.delete");
  }
  return missing.length === 0
    ? { name, ok: true, detail: "protocolVersion 1, session/load and session/delete offered" }
    : { name, ok: false, detail: `the result lacks ${missing.join(", ")}` };
}

/** What `session/prompt` for an unknown session answered. `err` is undefined if it did not fail. */
export function judgeUnknownSession(err: unknown): SmokeAnswer {
  const name = "session/prompt for an unknown session";
  if (err === undefined) {
    return { name, ok: false, detail: "it succeeded: the engine took a session it does not hold" };
  }
  if (isKiroSessionNotFound(err, UNKNOWN_SESSION_ID)) {
    return { name, ok: true, detail: `SessionNotFoundError: ${(err as Error).message}` };
  }
  return {
    name,
    ok: false,
    detail: `not SessionNotFoundError (code -32000, message "Session '<id>' not found"): ${describe(err)}`,
  };
}

/** What `session/new` with the dummy key answered. `err` is undefined if it did not fail. */
export function judgeNewSession(err: unknown, sessionId?: string): SmokeAnswer {
  const name = "session/new";
  if (err === undefined) {
    return {
      name,
      ok: false,
      detail: `it succeeded with the dummy key${sessionId ? ` (session ${sessionId})` : ""}`,
    };
  }
  if (err instanceof JsonRpcResponseError && err.message.includes(IDENTITY_REQUIRED)) {
    return { name, ok: true, detail: `rejected by Kiro: ${err.message}` };
  }
  return { name, ok: false, detail: `expected "${IDENTITY_REQUIRED}", got: ${describe(err)}` };
}

function describe(err: unknown): string {
  if (err instanceof JsonRpcResponseError) return `error ${err.code} "${err.message}"`;
  return err instanceof Error ? err.message : String(err);
}

/**
 * Starts the engine, asks the three questions one after the other, and stops it. A question that
 * is not answered before `timeoutMs` is over (or an engine that exits) fails the smoke and names
 * the answers still missing.
 */
export async function runEngineSmoke(opts: SmokeOptions): Promise<SmokeResult> {
  const started = Date.now();
  const logger = opts.logger ?? quiet;
  const answers: SmokeAnswer[] = [];
  const engine = new KasEngine({
    spec: opts.spec ?? smokeSpec(),
    spawnFn: opts.spawnFn,
    logger,
    rpcTimeoutMs: opts.timeoutMs,
  });

  const questions: Array<() => Promise<SmokeAnswer>> = [
    async () => judgeInitialize(await engine.initialize()),
    async () => {
      try {
        await engine.prompt(UNKNOWN_SESSION_ID, "engine smoke");
        return judgeUnknownSession(undefined);
      } catch (err) {
        return judgeUnknownSession(err);
      }
    },
    async () => {
      try {
        const sessionId = await engine.newCloudSession({ cwd: "/tmp", repos: ["octo/repo"] });
        return judgeNewSession(undefined, sessionId);
      } catch (err) {
        return judgeNewSession(err);
      }
    },
  ];
  const names = ["initialize", "session/prompt for an unknown session", "session/new"];

  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), opts.timeoutMs);
  });
  try {
    engine.start();
    const asked = (async () => {
      for (const ask of questions) {
        answers.push(await ask());
        // The first wrong answer ends it: the later ones depend on an engine that answers.
        if (!answers[answers.length - 1]?.ok) return;
      }
    })().then(
      () => "done" as const,
      // `initialize` rejects when the engine does not start or exits; a question's own error is
      // judged inside it. Kept as a value so a rejection after the bound is not unhandled.
      (err: unknown) => ({ failed: err }),
    );
    const outcome = await Promise.race([asked, bound]);
    if (outcome === "timeout") {
      answers.push({
        name: names[answers.length] ?? "(none)",
        ok: false,
        detail: `no answer within ${opts.timeoutMs} ms`,
      });
    } else if (outcome !== "done") {
      answers.push({
        name: names[answers.length] ?? "(none)",
        ok: false,
        detail: describe(outcome.failed),
      });
    }
  } finally {
    if (timer) clearTimeout(timer);
    await engine.stop().catch(() => {});
  }

  const missing = names.slice(answers.length);
  const ok = answers.length === names.length && answers.every((a) => a.ok);
  if (!ok && missing.length > 0) {
    answers.push({ name: "not asked", ok: false, detail: missing.join(", ") });
  }
  return { ok, answers, elapsedMs: Date.now() - started };
}

/** The arguments of `docker run` that start the engine of `spec` in `image`. */
export function dockerRunArgs(
  spec: SpawnSpec,
  image: { name: string; ref: string; platform?: string; user?: string },
): string[] {
  return [
    "run",
    "--rm",
    "-i",
    "--name",
    image.name,
    ...(image.platform ? ["--platform", image.platform] : []),
    ...(image.user ? ["--user", image.user] : []),
    ...(spec.cwd ? ["-w", spec.cwd] : []),
    ...Object.entries(spec.env).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
    "--entrypoint",
    spec.command,
    image.ref,
    ...spec.args,
  ];
}

/**
 * What the image says about itself: the version in its environment (the one the functions
 * report) and the engine release it holds, each against the version of
 * `packages/bridge/kiro-cli.version`. Returns the problems; none means the image is that version.
 */
export function checkImageVersion(facts: {
  expected: string;
  envVersion: string | undefined;
  kasEntries: string[];
}): string[] {
  const problems: string[] = [];
  const { expected, envVersion, kasEntries } = facts;
  if (envVersion !== expected) {
    problems.push(
      `the image's KIRO_CLI_VERSION is ${envVersion === undefined ? "not set" : envVersion}, not ${expected}`,
    );
  }
  const releases = kasEntries.filter((e) => e !== "current");
  if (releases.length !== 1 || !releases[0]?.startsWith(`${expected}-`)) {
    problems.push(
      `/opt/kiro/kas holds ${releases.length === 0 ? "no release" : releases.join(", ")}, not one release named ${expected}-<hash>`,
    );
  }
  if (!kasEntries.includes("current")) problems.push("/opt/kiro/kas/current is missing");
  return problems;
}
