import { defineConfig, mergeConfig } from "vitest/config";
import baseConfig from "../../vitest.config.ts";

/**
 * Two projects, and each test file is in exactly one. The tests in a browser share basic-host's
 * ports (18080 and its sandbox's), so their files run one after the other; every other file runs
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
            exclude: ["src/**", "node_modules/**"],
            fileParallelism: false,
          },
        },
      ],
    },
  }),
);
