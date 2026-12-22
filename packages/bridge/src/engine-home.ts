/**
 * A new, empty directory for one engine: its home, Kiro home, working and temporary files. It is
 * deleted when the engine has stopped, so nothing one login's engine wrote is there for the next.
 */

import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Logger } from "./logger.ts";

/** The directories of one engine, all inside `root`. */
export interface EngineHome {
  root: string;
  home: string;
  kiroHome: string;
  workspace: string;
  tmp: string;
}

/** The directory could not be made (a full or broken disk). No engine was started. */
export class EngineHomeError extends Error {
  constructor(cause: unknown) {
    super(`the engine's directory could not be made: ${String(cause)}`);
    this.name = "EngineHomeError";
  }
}

/**
 * Run `fn` with a new {@link EngineHome} under `workspaceRoot` and delete it afterwards. One engine
 * runs at a time in a container, so whatever is there already was left behind by a crash: it is
 * deleted first. A deletion that fails is logged and does not fail the command. Throws
 * {@link EngineHomeError}, before `fn` runs, when the directory cannot be made.
 */
export async function withEngineHome<T>(
  workspaceRoot: string,
  logger: Logger,
  fn: (home: EngineHome) => Promise<T>,
): Promise<T> {
  const engines = join(workspaceRoot, "engines");
  await remove(engines, logger);
  const home = await create(engines).catch((err: unknown) => {
    throw new EngineHomeError(err);
  });
  try {
    return await fn(home);
  } finally {
    await remove(home.root, logger);
  }
}

async function create(engines: string): Promise<EngineHome> {
  await mkdir(engines, { recursive: true });
  const root = await mkdtemp(join(engines, "engine-"));
  const home: EngineHome = {
    root,
    home: join(root, "home"),
    kiroHome: join(root, "home", ".kiro"),
    workspace: join(root, "workspace"),
    tmp: join(root, "tmp"),
  };
  for (const dir of [home.kiroHome, home.workspace, home.tmp]) {
    await mkdir(dir, { recursive: true });
  }
  return home;
}

async function remove(path: string, logger: Logger): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true, maxRetries: 3 });
  } catch (err) {
    logger.warn("engine_home_remove_failed", { path, error: String(err) });
  }
}
