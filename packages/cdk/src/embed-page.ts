/**
 * An esbuild plugin that embeds the sessions page in a bundle.
 *
 * The API Lambda is one bundled file with neither the page's sources nor esbuild beside it
 * at run time, so packages/mcp/src/view/page-file.ts (which builds the page with esbuild on
 * first use) cannot work there, and esbuild must not end up in the bundle. This plugin
 * replaces that one module with a module that holds the finished page as a string, built
 * with the same function when the bundle is built (`buildSessionsPage`). It imports nothing.
 */

import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Plugin } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));

/** The page's sources: `<mcp>/src/view`. */
export const VIEW_DIR = join(here, "..", "..", "mcp", "src", "view");

/** The module to replace: the lazy builder of the MCP package. */
const PAGE_FILE = /packages[\\/]mcp[\\/]src[\\/]view[\\/]page-file\.ts$/;

/** Build the page from the sources, as stdio does on first use. */
export async function buildPage(viewDir: string = VIEW_DIR): Promise<string> {
  const built = (await import(pathToFileURL(join(viewDir, "build.ts")).href)) as {
    buildSessionsPage(): string;
  };
  return built.buildSessionsPage();
}

/** Replace the MCP package's page-file.ts with the page, built now and embedded. */
export function embedPagePlugin(viewDir: string = VIEW_DIR): Plugin {
  return {
    name: "embed-page",
    setup(build) {
      let page: Promise<string> | undefined;
      build.onLoad({ filter: PAGE_FILE }, async (args) => {
        page ??= buildPage(viewDir);
        return {
          resolveDir: dirname(args.path),
          loader: "ts",
          contents: `
            const PAGE: string = ${JSON.stringify(await page)};
            export function sessionsPage(): string {
              return PAGE;
            }
          `,
        };
      });
    },
  };
}
