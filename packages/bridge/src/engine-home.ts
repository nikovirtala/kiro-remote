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

/**
 * Run `fn` with a new {@link EngineHome} under `workspaceRoot` and delete it afterwards. One engine
 * runs at a time in a container, so whatever is there already was left behind by a crash: it is
 * deleted first. A deletion that fails is logged and does not fail the command.
 */
export async function withEngineHome<T>(
  workspaceRoot: string,
  logger: Logger,
  fn: (home: EngineHome) => Promise<T>,
): Promise<T> {
  const engines = join(workspaceRoot, "engines");
  await remove(engines, logger);
  await mkdir(engines, { recursive: true });
  const root = await mkdtemp(join(engines, "engine-"));
  const home: EngineHome = {
    root,
    home: join(root, "home"),
    kiroHome: join(root, "home", ".kiro"),
    workspace: join(root, "workspace"),
    tmp: join(root, "tmp"),
  };
  try {
    for (const dir of [home.kiroHome, home.workspace, home.tmp]) {
      await mkdir(dir, { recursive: true });
    }
    return await fn(home);
  } finally {
    await remove(root, logger);
  }
}

async function remove(path: string, logger: Logger): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true, maxRetries: 3 });
  } catch (err) {
    logger.warn("engine_home_remove_failed", { path, error: String(err) });
  }
}
