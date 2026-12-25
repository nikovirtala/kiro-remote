/**
 * The page, `sessions.html`, as one string.
 *
 * A process run from source (stdio, tests) has no build step, so the page is built
 * here the first time it is asked for, with esbuild, and kept in memory. The API
 * Lambda is one bundled file with neither the sources nor esbuild beside it:
 * packages/cdk/src/embed-skills.ts replaces the skills' disk reader the same way, and
 * packages/cdk/src/embed-page.ts replaces this module with one that holds the string
 * built at bundle time, through {@link buildSessionsPage}, and imports nothing. Both give
 * the same string for the same sources, so the two ways cannot show different pages
 * (packages/cdk/src/api-bundle.test.ts). Keep the export's name and type the same in both.
 * The stdio server asks for the page when `resources/read` does, and not at start.
 */

import { buildSessionsPage } from "./build.ts";

let page: string | undefined;

/** The page, built on first use. */
export function sessionsPage(): string {
  page ??= buildSessionsPage();
  return page;
}
