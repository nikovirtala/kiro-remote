import { defineConfig, mergeConfig } from "vitest/config";
import baseConfig from "../../vitest.config.ts";

/**
 * Two projects, and each test file is in exactly one. The browser files run one after the other:
 * each starts the MCP Inspector and a Chromium (card-host.ts, on ports that the system picks), and
 * presses are timed in milliseconds, so they do not share the machine; every other file runs
 * beside the rest. `extends: true` adds the base config's `include` (src/**) to a project's own
 * and does not replace it, so the browser project excludes src/ again.
 */
export default mergeConfig(
  baseConfig,
  defineConfig({
    test: {
      projects: [
        {
          extends: true,
          test: {
            name: "unit",
            include: ["src/**/*.{test,spec}.ts", "test/**/*.{test,spec}.ts"],
            exclude: ["test/browser/**", "node_modules/**"],
          },
        },
        {
          extends: true,
          test: {
            name: "browser",
            include: ["test/browser/**/*.{test,spec}.ts"],
            // CI runs a file of its own on a runner of its own and leaves it out of the shards.
            exclude: [
              "src/**",
              "node_modules/**",
              ...(process.env.KIRO_REMOTE_BROWSER_EXCLUDE ?? "").split(",").filter((g) => g !== ""),
            ],
            fileParallelism: false,
          },
        },
      ],
    },
  }),
);
