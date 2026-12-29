/**
 * Where the suites that need something besides Node decide whether they run (docs/testing.md,
 * "What runs where").
 *
 * Locally a suite whose needs are missing is skipped. In CI the workflow sets
 * `KIRO_REMOTE_REQUIRE_SUITES` to the kinds that job must run, and a suite of such a kind that
 * cannot run fails instead of passing silently. The kinds are `browser` (the MCP Inspector and a
 * Chromium) and `emulator` (the AWS Emulator, switched on with `KIRO_REMOTE_EMULATOR_TEST=1`).
 */

export type SuiteKind = "browser" | "emulator";

/** Whether the environment requires this kind of suite to run: `KIRO_REMOTE_REQUIRE_SUITES=browser,emulator`. */
export function suiteRequired(
  kind: SuiteKind,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return (env.KIRO_REMOTE_REQUIRE_SUITES ?? "")
    .split(",")
    .map((word) => word.trim())
    .includes(kind);
}

/**
 * Whether the emulator suites run: `KIRO_REMOTE_EMULATOR_TEST=1`. Where they are required and
 * not switched on, this throws, so the file fails to load and is not skipped.
 */
export function emulatorEnabled(env: Record<string, string | undefined> = process.env): boolean {
  if (env.KIRO_REMOTE_EMULATOR_TEST === "1") {
    return true;
  }
  if (suiteRequired("emulator", env)) {
    throw new Error(
      "The emulator suites are required (KIRO_REMOTE_REQUIRE_SUITES) and KIRO_REMOTE_EMULATOR_TEST is not 1",
    );
  }
  return false;
}

/**
 * The reason a browser suite cannot run, as `whyNot` found it, or undefined when it can. Where
 * browser suites are required, a reason throws instead of being returned.
 */
export function browserReason(
  whyNot: string | undefined,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  if (whyNot !== undefined && suiteRequired("browser", env)) {
    throw new Error(
      `The browser suites are required (KIRO_REMOTE_REQUIRE_SUITES) and cannot run: ${whyNot}`,
    );
  }
  return whyNot;
}
