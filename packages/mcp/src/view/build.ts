/**
 * Builds the page: the script of main.ts and its imports, bundled, and the style,
 * both inside the one HTML file of template.html. The page loads nothing from outside.
 *
 * The result depends on the sources and on the installed packages and on nothing else:
 * no date, no path and no random value goes into it, so the same sources give the same
 * string. Node only: esbuild runs here, never in the page.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const here = (name: string): URL => new URL(name, import.meta.url);

/** The page's entry, relative to this folder. */
export const ENTRY = "main.ts";

/** Make a script safe to put between `<script>` tags: nothing in it may end the tag or open a comment. */
export function inlineSafe(js: string): string {
  return js.replaceAll(/<\/(script)/gi, "<\\/$1").replaceAll("<!--", "<\\!--");
}

/** Put `text` where the template has `marker`. A function, so that `$` in the text means itself. */
function fill(template: string, marker: string, text: string): string {
  if (!template.includes(marker)) {
    throw new Error(`template.html has no ${marker}`);
  }
  return template.replace(marker, () => text);
}

/** Build the page and return it as one HTML string. */
export function buildSessionsPage(): string {
  const bundle = buildSync({
    entryPoints: [fileURLToPath(here(ENTRY))],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: "es2022",
    minify: true,
    charset: "ascii",
    legalComments: "none",
    define: { "process.env.NODE_ENV": '"production"' },
    tsconfigRaw: "{}",
    logLevel: "silent",
  });
  const js = bundle.outputFiles[0]?.text;
  if (js === undefined) {
    throw new Error("esbuild gave no output for the page");
  }
  const css = readFileSync(here("style.css"), "utf8").trim();
  const html = readFileSync(here("template.html"), "utf8");
  return fill(fill(html, "/*STYLE*/", css), "/*SCRIPT*/", inlineSafe(js.trim()));
}
