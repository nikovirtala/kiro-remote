/**
 * The built page, read as a file: the one thing a host gets. What it must not do
 * (load, connect, set markup from data) is checked here, and in a browser by
 * test/browser/session-page.test.ts, which counts the requests that really leave.
 */

import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { buildSessionsPage, inlineSafe } from "./build.ts";
import { sessionsPage } from "./page-file.ts";

/** What matches, with a little around it, or null. A failure then shows that and not the whole page. */
function found(text: string, what: RegExp | string): string | null {
  const at = typeof what === "string" ? text.indexOf(what) : text.search(what);
  return at < 0 ? null : text.slice(Math.max(0, at - 40), at + 80);
}

const dir = fileURLToPath(new URL(".", import.meta.url));
const page = buildSessionsPage();

/** The sources of the page: everything in this folder that is not a test or a test's helper. */
function sources(): Array<{ name: string; text: string }> {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(
      (e) => e.isFile() && !/\.test\.ts$|^(fake-clock|fixtures|design-rules)\.ts$/.test(e.name),
    )
    .map((e) => {
      const name = `${e.parentPath}/${e.name}`;
      return { name: name.slice(dir.length).replace(/^\//, ""), text: readFileSync(name, "utf8") };
    });
}

/** The HTML around the script and the style: what the template itself holds. */
const markup = page
  .replace(/<script>[\s\S]*<\/script>/, "<script></script>")
  .replace(/<style>[\s\S]*<\/style>/, "<style></style>");

describe("the built page", () => {
  it("is one HTML file with its script and style inside", () => {
    expect(page.startsWith("<!doctype html>")).toBe(true);
    expect(page.match(/<script/g)).toHaveLength(1);
    expect(page.match(/<style>/g)).toHaveLength(1);
    expect(found(page, /<script[^>]*\ssrc=/i)).toBeNull();
    expect(found(page, "/*STYLE*/")).toBeNull();
    expect(found(page, "/*SCRIPT*/")).toBeNull();
  });

  it("is the same for the same sources", () => {
    expect(buildSessionsPage()).toBe(page);
    expect(sessionsPage()).toBe(page);
    expect(sessionsPage()).toBe(sessionsPage());
  });

  it("holds no path, date or user name of the machine that built it", () => {
    expect(found(page, dir)).toBeNull();
    expect(found(page, /\/(home|Users|projects|root)\//)).toBeNull();
  });

  it("is plain ASCII, so that a host's encoding cannot change it", () => {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to find any byte outside ASCII
    expect(/^[\x00-\x7f]*$/.test(page)).toBe(true);
  });

  it("references nothing outside itself (SV-26)", () => {
    // The template loads nothing: no script, style sheet, image, frame, font or import.
    expect(found(markup, /<(link|img|iframe|object|embed|video|audio|source|base)\b/i)).toBeNull();
    expect(found(markup, /\s(src|href|srcset|action|poster|data)\s*=/i)).toBeNull();
    const style = /<style>([\s\S]*)<\/style>/.exec(page)?.[1] ?? "";
    expect(found(style, /@import|url\(|@font-face/i)).toBeNull();
    // The script makes no request of its own: no fetch, XHR, socket, beacon, worker or import.
    const script = /<script>([\s\S]*)<\/script>/.exec(page)?.[1] ?? "";
    for (const api of [
      /\bfetch\s*\(/,
      /\bXMLHttpRequest\b/,
      /\bnew\s+WebSocket\b/,
      /\bEventSource\b/,
      /\bsendBeacon\b/,
      /\bimportScripts\b/,
      /\bnew\s+(Shared)?Worker\b/,
      /\bimport\s*\(/,
      /\bnew\s+Function\b/,
      /\beval\s*\(/,
    ]) {
      expect(found(script, api)).toBeNull();
    }
  });

  it("names no address but the ones that are not requests", () => {
    // Everything with a scheme in the file, and why it is there:
    // json-schema.org: identifiers in the schemas of the host library, never fetched.
    // github.com/: where a pull request's address starts, passed to the host to open. The rules of
    // an action (actions/pr.ts) also hold the pattern that a typed address is read with, which has
    // the dot escaped and so is found as exactly `https://github`: it is matched against text, not requested.
    // example.com and `http://[`: text in the library's descriptions and in an address check.
    // www.w3.org/2000/svg: the name of the SVG namespace that icons.ts gives createElementNS. It
    // names the kind of element and is never requested (spec section 6).
    const allowed = [
      "https://json-schema.org/",
      "http://json-schema.org/",
      "https://github.com/",
      "https://*.example.com",
      "http://[",
      "http://www.w3.org/2000/svg",
    ];
    const found = [...page.matchAll(/https?:\/\/[^\s"'`<>\\]*/g)].map((m) => m[0]);
    expect(found.length).toBeGreaterThan(0);
    for (const url of found) {
      expect(url === "https://github" || allowed.some((a) => url.startsWith(a)), url).toBe(true);
    }
  });

  it("does not set ui.domain", () => {
    // `domain` is a field of the resource's `_meta.ui` that the server sets when it serves the page.
    // The page never writes it, in the template, in the sources or in what it sends.
    expect(found(markup.toLowerCase(), "domain")).toBeNull();
    for (const { name, text } of sources()) {
      expect(text.toLowerCase().includes("domain"), name).toBe(false);
    }
    expect(found(page, /ui\.domain|["']ui["']\s*:\s*\{[^}]*domain/)).toBeNull();
    expect(found(markup, /<meta[^>]*\b(domain|csp|content-security-policy)\b/i)).toBeNull();
  });

  it("uses the host's package only for the connection, in one file", () => {
    const users = sources().filter((s) => s.text.includes("@modelcontextprotocol/ext-apps"));
    expect(users.map((u) => u.name)).toEqual(["main.ts"]);
  });

  it("is a size that is written down", () => {
    const raw = Buffer.byteLength(page);
    const compressed = gzipSync(page).length;
    // The design counted 225 KB (60 KB compressed) for the connection alone.
    expect(raw).toBeLessThan(400_000);
    expect(compressed).toBeLessThan(110_000);
  });

  it("cannot end its own script or open a comment inside it", () => {
    expect(inlineSafe("a</script>b</SCRIPT >")).toBe("a<\\/script>b<\\/SCRIPT >");
    expect(inlineSafe("x<!--y")).toBe("x<\\!--y");
    const script = /<script>([\s\S]*)<\/script>/.exec(page)?.[1] ?? "";
    expect(found(script, /<\/script/i)).toBeNull();
    expect(found(script, "<!--")).toBeNull();
  });
});

describe("text from a session is only ever set as text (SV-25)", () => {
  const forbidden: Array<[string, RegExp]> = [
    ["innerHTML", /\binnerHTML\b/],
    ["outerHTML", /\bouterHTML\b/],
    ["insertAdjacentHTML", /\binsertAdjacentHTML\b/],
    ["document.write", /\bdocument\s*\.\s*write(ln)?\b/],
    ["DOMParser", /\bDOMParser\b/],
    ["createContextualFragment", /\bcreateContextualFragment\b/],
    ["srcdoc", /\bsrcdoc\b/],
    ["setHTML", /\bsetHTML(Unsafe)?\b/],
    ["setAttribute with href or src", /setAttribute\(\s*["'](href|src|srcdoc|on\w+|style)["']/],
    ["eval", /\beval\s*\(/],
    ["new Function", /\bnew\s+Function\b/],
    ["a string given to a timer", /\bset(Timeout|Interval)\(\s*["'`]/],
  ];

  it.each(forbidden)("no source uses %s", (_name, pattern) => {
    for (const { name, text } of sources()) {
      // A comment may name what is not done.
      const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
      expect(pattern.test(code), `${name} matches ${pattern}`).toBe(false);
    }
  });

  it("the built script has no innerHTML either", () => {
    expect(found(page, /\.(innerHTML|outerHTML)\s*=/)).toBeNull();
    expect(found(page, /insertAdjacentHTML|document\.write/)).toBeNull();
  });
});

describe("the two TypeScript projects of this package", () => {
  const tsc = fileURLToPath(new URL("../../../../node_modules/.bin/tsc", import.meta.url));
  const files = (project: string[]): string[] => {
    const out = spawnSync(tsc, ["--noEmit", "--listFilesOnly", ...project], {
      cwd: fileURLToPath(new URL("../..", import.meta.url)),
      encoding: "utf8",
    });
    expect(out.status, out.stdout + out.stderr).toBe(0);
    return out.stdout.split("\n").filter((f) => f.includes("/packages/mcp/src/"));
  };

  it("the package's own does not take in the page's files, which need the DOM", () => {
    const main = files([]);
    // The server asks for the built page (page-file.ts, build.ts): Node only, no DOM.
    const forServer = ["/src/view/page-file.ts", "/src/view/build.ts"];
    expect(
      main.some(
        (f) =>
          f.includes("/src/view/") &&
          !f.includes("/src/view/actions/") &&
          !forServer.some((s) => f.endsWith(s)),
      ),
    ).toBe(false);
    expect(main.some((f) => f.endsWith("/src/server.ts"))).toBe(true);
  });

  it("the page's takes in the whole folder, the actions too", () => {
    const view = files(["-p", "src/view/tsconfig.json"]);
    for (const f of ["main.ts", "render.ts", "schedule.ts", "wire.ts", "build.ts"]) {
      expect(
        view.some((v) => v.endsWith(`/src/view/${f}`)),
        f,
      ).toBe(true);
    }
  });

  it("the package's own takes in src/view/actions without the DOM types", () => {
    const config = readFileSync(new URL("../../tsconfig.json", import.meta.url), "utf8");
    expect(JSON.parse(config)).toMatchObject({
      include: ["src/**/*.ts"],
      exclude: ["src/view/*.ts"],
    });
    const lib = readFileSync(new URL("../../../../tsconfig.base.json", import.meta.url), "utf8");
    expect(lib).not.toMatch(/"dom"/i);
  });
});
