/**
 * The page, `sessions.html`, as one string.
 *
 * A process run from source (stdio, tests) has no build step, so the page is built
 * here the first time it is asked for, with esbuild, and kept in memory. The API
 * Lambda is one bundled file with neither the sources nor esbuild beside it:
 * packages/cdk/src/embed-skills.ts replaces the skills' disk reader the same way, and
 * the plugin that serves the page (task 1.4) replaces this module with one that holds
 * the string built at bundle time, through {@link buildSessionsPage}. Both give the
 * same string for the same sources, so the two ways cannot show different pages.
 */

import { buildSessionsPage } from "./build.ts";

let page: string | undefined;

/** The page, built on first use. */
export function sessionsPage(): string {
  page ??= buildSessionsPage();
  return page;
}
