/**
 * The kiro-cli version the bridge image is built from. It is one line in
 * `packages/bridge/kiro-cli.version`, next to the Dockerfile that installs it, and nothing else in
 * the repository repeats it as a value that must be moved along: this app, `scripts/deploy.sh`
 * (through `scripts/kiro-cli-version.sh`), the engine smoke and CI read that file, and a script can
 * rewrite it with `echo`.
 *
 * Neither the environment (`KIRO_CLI_VERSION`) nor the CDK context (`-c kiroCliVersion`, which the
 * pipeline still passes from a leftover SSM setting) decides the version. See
 * {@link ignoredVersionNotice}.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/** The file that holds the version, from the repository root. */
export const KIRO_CLI_VERSION_PATH = "packages/bridge/kiro-cli.version";

/** The file, resolved from this module (packages/cdk/src). */
export const KIRO_CLI_VERSION_FILE = resolve(
  import.meta.dirname,
  "..",
  "..",
  "..",
  KIRO_CLI_VERSION_PATH,
);

/**
 * A strict semantic version of three numbers, as kiro-cli's install script takes it. The pattern is
 * the one of `scripts/kiro-cli-version.sh`, and a test makes both answer the same for the same
 * contents.
 */
export const KIRO_CLI_VERSION_PATTERN = /^\d+\.\d+\.\d+$/;

/**
 * The version in `text`: one line, with or without a trailing newline. Throws an Error that says
 * what is wrong and where, for an empty file or one that holds anything but a version.
 */
export function parseKiroCliVersion(text: string, source: string = KIRO_CLI_VERSION_PATH): string {
  const version = text.trim();
  if (version === "") {
    throw new Error(
      `${source} is empty: it must hold the kiro-cli version the bridge image is built from, ` +
        "one line like 3.14.0.",
    );
  }
  if (!KIRO_CLI_VERSION_PATTERN.test(version)) {
    throw new Error(
      `${source} does not hold a kiro-cli version: ${JSON.stringify(version.slice(0, 80))}. ` +
        "It must be one line of three numbers, like 3.14.0.",
    );
  }
  return version;
}

/** Reads the version from `file`. Throws an Error that names the file when it cannot be read. */
export function readKiroCliVersion(file: string = KIRO_CLI_VERSION_FILE): string {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    throw new Error(
      `${KIRO_CLI_VERSION_PATH} cannot be read (${(err as NodeJS.ErrnoException).code ?? String(err)}): ` +
        "it must hold the kiro-cli version the bridge image is built from, one line like 3.14.0.",
    );
  }
  return parseKiroCliVersion(text, KIRO_CLI_VERSION_PATH);
}

/**
 * What to tell whoever deploys when a leftover setting names a version: the `-c kiroCliVersion`
 * context (the pipeline passes the old KIRO_CLI_VERSION setting from SSM while a rollback may still
 * need it) or a KIRO_CLI_VERSION variable. Neither is used. Undefined when none is set.
 */
export function ignoredVersionNotice(
  version: string,
  leftovers: { context?: unknown; env?: string | undefined },
): string | undefined {
  const named: string[] = [];
  if (typeof leftovers.context === "string" && leftovers.context.trim() !== "") {
    named.push(`-c kiroCliVersion=${leftovers.context.trim()}`);
  }
  if (typeof leftovers.env === "string" && leftovers.env.trim() !== "") {
    named.push(`KIRO_CLI_VERSION=${leftovers.env.trim()}`);
  }
  if (named.length === 0) return undefined;
  return (
    `ignoring ${named.join(" and ")}: the bridge image is built from kiro-cli ${version}, ` +
    `the version in ${KIRO_CLI_VERSION_PATH}.`
  );
}
