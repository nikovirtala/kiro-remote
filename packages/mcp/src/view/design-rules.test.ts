/**
 * The guardrails of docs/design/session-view-design-spec.md section 9. Each rule is tested twice:
 * on the real files, which must pass, and on a snippet that breaks it, which must fail with the
 * offending line (so that a rule that goes quiet is a failing test, not a silent pass).
 */

import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  auditContrast,
  checkContrast,
  checkFocusRing,
  checkGpuProperties,
  checkHoverGated,
  checkHoverKeepsFills,
  checkIcons,
  checkInlineStyles,
  checkRawColorsInCss,
  checkRawColorsInText,
  checkReducedMotion,
  checkStyleSize,
  checkTokenOnlyColors,
  checkTypeRules,
  contrast,
  EXPECTED_TOKENS,
  over,
  PAIRS,
  parseColor,
  parseCss,
  parseTokens,
  STYLE_BUDGET_BYTES,
  TEXT_TOKENS,
  type Violation,
} from "./design-rules.ts";

const dir = fileURLToPath(new URL(".", import.meta.url));
const css = readFileSync(`${dir}style.css`, "utf8");
const template = readFileSync(`${dir}template.html`, "utf8");

/** The sources of the page: what page.test.ts reads, and the checkers themselves are not among them. */
const sources = readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter(
    (e) =>
      e.isFile() &&
      e.name.endsWith(".ts") &&
      !/\.test\.ts$|^(fake-clock|fixtures|design-rules)\.ts$/.test(e.name),
  )
  .map((e) => {
    const path = `${e.parentPath}/${e.name}`;
    return { name: path.slice(dir.length).replace(/^\//, ""), text: readFileSync(path, "utf8") };
  });

/** Show the violations as lines, so that a failure says which line of which file. */
const say = (v: Violation[]) => v.map((x) => `${x.rule} line ${x.line}: ${x.why} | ${x.text}`);

/** A snippet's only violation is at `line` and shows `text`. */
function failsAt(found: Violation[], line: number, text: string, rule?: string): void {
  expect(found.length, say(found).join("\n")).toBeGreaterThan(0);
  const first = found[0] as Violation;
  expect(first.line).toBe(line);
  expect(`${first.text} ${first.why}`).toContain(text);
  if (rule) {
    expect(first.rule).toBe(rule);
  }
}

describe("the style sheet follows the guardrails", () => {
  it("has no color literal outside the one :root rule", () => {
    expect(say(checkRawColorsInCss(css))).toEqual([]);
  });

  it("has no color literal in the template or in any source of the page", () => {
    expect(say(checkRawColorsInText(template, "template.html"))).toEqual([]);
    for (const s of sources) {
      expect(say(checkRawColorsInText(s.text, s.name)), s.name).toEqual([]);
    }
  });

  it("sets every color, background, border, outline, fill and stroke from a token", () => {
    expect(say(checkTokenOnlyColors(css))).toEqual([]);
  });

  it("draws the focus ring as 2px solid --wl-accent and never removes it", () => {
    expect(say(checkFocusRing(css))).toEqual([]);
  });

  it("has no inline style but the four that the spec lists", () => {
    expect(say(checkInlineStyles(template, "template.html"))).toEqual([]);
    for (const s of sources) {
      expect(say(checkInlineStyles(s.text, s.name)), s.name).toEqual([]);
    }
  });

  it("has exactly one reduced-motion block, and it switches off animation and transition", () => {
    expect(say(checkReducedMotion(css))).toEqual([]);
  });

  it("moves only transform and opacity", () => {
    expect(say(checkGpuProperties(css))).toEqual([]);
  });

  it("shows hover only where a pointer can hover", () => {
    expect(say(checkHoverGated(css))).toEqual([]);
    expect(css).toContain(":hover");
  });

  it("keeps the fill of a filled button when the base button hovers", () => {
    expect(say(checkHoverKeepsFills(css))).toEqual([]);
  });

  it("keeps Delete now readable on hover: its own fill, at 0.9 opacity, over the paper", () => {
    const hover = parseCss(css)
      .flatMap((r) => r.children)
      .find((r) => r.selector === ".btn.danger:hover");
    expect(hover?.within).toEqual(["@media (hover: hover) and (pointer: fine)"]);
    expect(hover?.decls).toContainEqual(
      expect.objectContaining({ prop: "background", value: "var(--wl-bad)" }),
    );
    const opacity = Number(hover?.decls.find((d) => d.prop === "opacity")?.value ?? "1");
    const tokens = parseTokens(css);
    for (const mode of ["day", "night"] as const) {
      const page = parseColor(tokens[mode]["--wl-bg"] as string);
      const fade = (name: string) =>
        over({ ...parseColor(tokens[mode][name] as string), alpha: opacity }, page);
      const ratio = contrast(fade("--wl-bad-ink"), fade("--wl-bad"));
      expect(ratio, `Delete now hovered (${mode})`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("has no text-transform and no letter-spacing above 0", () => {
    expect(say(checkTypeRules(css))).toEqual([]);
  });

  it("builds icons only through the shared module, and draws no SVG in markup", () => {
    expect(say(checkIcons(template, "template.html"))).toEqual([]);
    for (const s of sources) {
      expect(say(checkIcons(s.text, s.name)), s.name).toEqual([]);
    }
  });

  it("keeps style.css under 40 KB", () => {
    expect(say(checkStyleSize(css))).toEqual([]);
    expect(Buffer.byteLength(css)).toBeLessThan(STYLE_BUDGET_BYTES);
  });

  it("declares every token of the spec, and the type scale", () => {
    const tokens = parseTokens(css);
    for (const mode of ["day", "night"] as const) {
      expect(Object.keys(tokens[mode]).sort()).toEqual(
        EXPECTED_TOKENS[mode].map((r) => r.token).sort(),
      );
    }
    for (const name of [
      "--text-title",
      "--text-prose",
      "--text-trace",
      "--text-mono",
      "--text-meta",
    ]) {
      expect(css, name).toContain(`${name}:`);
    }
    expect(css).toMatch(/--text-title: 16px/);
    expect(css).toMatch(/--text-prose: 14px/);
    expect(css).toMatch(/--text-trace: 13px/);
    expect(css).toMatch(/--text-mono: 12px/);
  });

  it("says light, dark, and the system's choice, for light-dark() to follow", () => {
    expect(css).toMatch(/:root \{\s*color-scheme: light dark;/);
    expect(css).toMatch(/:root\[data-theme="light"\] \{\s*color-scheme: light;/);
    expect(css).toMatch(/:root\[data-theme="dark"\] \{\s*color-scheme: dark;/);
  });
});

describe("the contrast audit", () => {
  const tokens = parseTokens(css);
  // The locked copy of the spec's section 4.1 (design-rules.ts): no test reads docs/.
  const table = EXPECTED_TOKENS;

  it("finds every token of the spec with the hex or rgba value that the spec gives", () => {
    for (const [mode, key] of [
      ["day", "day"],
      ["night", "night"],
    ] as const) {
      expect(table[key].length).toBe(17);
      for (const row of table[key]) {
        expect(tokens[mode][row.token], `${row.token} (${mode})`).toBe(row.value);
      }
    }
  });

  it("gives the ratios of the spec, to two places", () => {
    const measured = auditContrast(tokens);
    for (const mode of ["day", "night"] as const) {
      for (const row of table[mode]) {
        const at = (bg: string) =>
          measured.find((m) => m.mode === mode && m.fg === row.token && m.bg === bg)?.ratio;
        if (row.onBg !== undefined) {
          expect(at("--wl-bg"), `${row.token} on bg (${mode})`).toBeCloseTo(row.onBg, 1);
          expect(Math.abs((at("--wl-bg") as number) - row.onBg)).toBeLessThan(0.0101);
        }
        if (row.onSurface !== undefined) {
          expect(
            Math.abs((at("--wl-surface") as number) - row.onSurface),
            `${row.token} on surface (${mode})`,
          ).toBeLessThan(0.0101);
        }
      }
      const fill = (fg: string, bg: string) =>
        measured.find((m) => m.mode === mode && m.fg === fg && m.bg === bg)?.ratio as number;
      for (const [fg, bg] of [
        ["--wl-accent-ink", "--wl-accent"],
        ["--wl-bad-ink", "--wl-bad"],
      ] as const) {
        const row = table[mode].find((r) => r.token === fg);
        expect(
          Math.abs(fill(fg, bg) - (row?.onFill as number)),
          `${fg} on ${bg} (${mode})`,
        ).toBeLessThan(0.0101);
      }
    }
  });

  it("is at least 4.5:1 for every text token on --wl-bg and --wl-surface, in both modes, and for both fills", () => {
    const measured = auditContrast(tokens);
    // 9 text tokens x 2 surfaces + 2 fills, in 2 modes, and the pairs that the card also draws.
    expect(measured.filter((m) => m.spec)).toHaveLength((TEXT_TOKENS.length * 2 + 2) * 2);
    expect(measured.length).toBe(PAIRS.length * 2);
    expect(say(checkContrast(tokens))).toEqual([]);
    for (const m of measured) {
      expect(m.ratio, `${m.fg} on ${m.bg} (${m.mode})`).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe("each rule fails on a snippet that breaks it", () => {
  it("raw color: a hex, a function and a name outside :root", () => {
    const base = ":root { --wl-bg: light-dark(#fef8ec, #06242a); }\n";
    expect(checkRawColorsInCss(`${base}.a { color: var(--wl-ink); }`)).toEqual([]);
    failsAt(checkRawColorsInCss(`${base}.a {\n  color: #fff;\n}`), 3, "color: #fff", "raw-color");
    failsAt(checkRawColorsInCss(`${base}.a {\n  background: rgb(1, 2, 3);\n}`), 3, "rgb(1, 2, 3)");
    failsAt(
      checkRawColorsInCss(`${base}.a {\n  border: 1px solid ButtonBorder;\n}`),
      3,
      "ButtonBorder",
    );
    failsAt(
      checkRawColorsInCss(`${base}.a {\n  color: light-dark(red, blue);\n}`),
      3,
      "light-dark(",
    );
    failsAt(checkRawColorsInCss(`${base}.a {\n  --wl-extra: 1;\n}`), 3, "--wl-extra");
    failsAt(checkRawColorsInCss(`${base}:root {\n  --x: 1;\n}`), 1, ":root", "raw-color");
    // A color inside a media query or a @keyframes is outside :root too.
    failsAt(
      checkRawColorsInCss(`${base}@media (pointer: coarse) {\n  .a {\n    color: tomato;\n  }\n}`),
      4,
      "tomato",
    );
    // transparent and currentColor are not colors of their own.
    expect(
      checkRawColorsInCss(`${base}.a { color: currentColor; background: transparent; }`),
    ).toEqual([]);
  });

  it("raw color: in the template and in a source", () => {
    failsAt(checkRawColorsInText('<p>\n<b style="color: #abc">x</b>', "template.html"), 2, "#abc");
    failsAt(
      checkRawColorsInText('const a = 1;\nconst c = "rgba(0, 0, 0, 0.5)";', "x.ts"),
      2,
      "rgba(",
    );
    failsAt(checkRawColorsInText('const a = 1;\nconst c = "color: tomato";', "x.ts"), 2, "tomato");
    expect(checkRawColorsInText('// color: #fff\nq("#compose-send");', "x.ts")).toEqual([]);
    expect(checkRawColorsInText("<!-- #fff -->", "x.html")).toEqual([]);
  });

  it("token-only color: a host variable, a system color, a fallback, a mix of a literal", () => {
    const base = ":root { --wl-bg: light-dark(#fef8ec, #06242a); --bg: var(--wl-bg); }\n";
    expect(
      checkTokenOnlyColors(
        `${base}.a { color: var(--bg); background: color-mix(in oklab, var(--wl-bg) 8%, transparent); border: 1px solid currentColor; outline: 2px solid var(--wl-bg); fill: transparent; }`,
      ),
    ).toEqual([]);
    failsAt(
      checkTokenOnlyColors(`${base}.a {\n  color: var(--color-text-primary);\n}`),
      3,
      "color: var(--color-text-primary)",
      "token-only-color",
    );
    failsAt(
      checkTokenOnlyColors(`${base}.a {\n  color: var(--color-text, var(--wl-bg));\n}`),
      3,
      "var(--color-text,",
    );
    failsAt(checkTokenOnlyColors(`${base}.a {\n  background: Canvas;\n}`), 3, "Canvas");
    failsAt(checkTokenOnlyColors(`${base}.a {\n  border-color: var(--bad);\n}`), 3, "border-color");
    failsAt(checkTokenOnlyColors(`${base}.a {\n  stroke: #123;\n}`), 3, "stroke");
    for (const prop of [
      "border-inline-start",
      "border-inline-end-color",
      "border-block-start",
      "border-block",
    ]) {
      failsAt(checkTokenOnlyColors(`${base}.a {\n  ${prop}: 3px solid #123;\n}`), 3, prop);
    }
    expect(
      checkTokenOnlyColors(`${base}.a {\n  border-inline-start: 3px solid var(--wl-bg);\n}`),
    ).toEqual([]);
    failsAt(
      checkTokenOnlyColors(`${base}.a {\n  fill: color-mix(in srgb, var(--wl-bg) 8%, white);\n}`),
      3,
      "fill",
    );
    failsAt(
      checkTokenOnlyColors(
        `${base}.a {\n  outline-color: color-mix(in oklab, var(--wl-bg) 8%, red);\n}`,
      ),
      3,
      "outline-color",
    );
  });

  it("focus ring: removed, thinner or in another color", () => {
    expect(
      checkFocusRing(
        ".a:focus-visible { outline: 2px solid var(--wl-accent); outline-offset: 2px; }",
      ),
    ).toEqual([]);
    failsAt(checkFocusRing(".a {\n  outline: none;\n}"), 2, "outline: none", "focus-ring");
    failsAt(
      checkFocusRing(".a:focus-visible {\n  outline: 1px solid var(--wl-accent);\n}"),
      2,
      "1px",
    );
    failsAt(
      checkFocusRing(".a:focus-visible {\n  outline: 2px solid var(--wl-ink);\n}"),
      2,
      "--wl-ink",
    );
    failsAt(checkFocusRing(".a:focus-visible {\n  outline-offset: 6px;\n}"), 2, "6px");
    failsAt(checkFocusRing(".a:focus-visible {\n  outline-offset: -2px;\n}"), 2, "-2px");
    expect(
      checkFocusRing(
        ".srow:focus-visible { outline: 2px solid var(--wl-accent); outline-offset: -2px; }",
      ),
    ).toEqual([]);
    failsAt(checkFocusRing(".a:focus {\n  color: inherit;\n}"), 1, ".a:focus");
  });

  it("focus ring: the composer's box may draw none only while its pill draws the ring", () => {
    const pill =
      ".compose-pill:has(.compose-text:focus-visible) { outline: 2px solid var(--wl-accent); outline-offset: 2px; }";
    const inner = ".compose-text:focus-visible {\n  outline: none;\n}";
    expect(checkFocusRing(`${pill}\n${inner}`)).toEqual([]);
    // Without the pill's ring, or with a thinner or offset one, the box's none is a removed ring.
    failsAt(checkFocusRing(inner), 2, "outline: none", "focus-ring");
    failsAt(
      checkFocusRing(
        `.compose-pill:has(.compose-text:focus-visible) { outline: 1px solid var(--wl-accent); outline-offset: 2px; }\n${inner}`,
      ),
      1,
      "1px",
    );
    failsAt(
      checkFocusRing(
        `.compose-pill:has(.compose-text:focus-visible) { outline: 2px solid var(--wl-accent); }\n${inner}`,
      ),
      3,
      "outline: none",
    );
    // A pill rule inside an at-rule does not unlock it, and neither does a box rule inside one.
    failsAt(
      checkFocusRing(`@media (min-width: 1px) {\n  ${pill}\n}\n${inner}`),
      5,
      "outline: none",
    );
    failsAt(
      checkFocusRing(
        `${pill}\n@media (min-width: 1px) {\n  .compose-text:focus-visible {\n    outline: none;\n  }\n}`,
      ),
      4,
      "outline: none",
    );
    // Any other element, and :focus-within, are not on the list.
    failsAt(
      checkFocusRing(`${pill}\n.other:focus-visible {\n  outline: none;\n}`),
      3,
      "outline: none",
    );
    failsAt(
      checkFocusRing(`${pill}\n.compose-pill:focus-within {\n  outline: none;\n}`),
      3,
      "outline: none",
    );
  });

  it("inline style: an attribute, setAttribute, a color, a write that is not listed", () => {
    expect(checkInlineStyles('<p class="a">x</p>', "template.html")).toEqual([]);
    failsAt(
      checkInlineStyles('<p>\n<b style="x">x</b>', "template.html"),
      2,
      'style="x"',
      "inline-style",
    );
    failsAt(checkInlineStyles('a();\nel.setAttribute("style", "x");', "x.ts"), 2, "setAttribute");
    failsAt(checkInlineStyles("a();\nel.style.color = v;", "x.ts"), 2, "el.style.color");
    failsAt(checkInlineStyles("a();\nel.style.cssText = v;", "x.ts"), 2, "cssText");
    failsAt(checkInlineStyles('a();\nel.style.setProperty("--wl-bg", v);', "x.ts"), 2, "--wl-bg");
    failsAt(checkInlineStyles('a();\nel.style.setProperty("color", v);', "x.ts"), 2, '"color"');
    failsAt(checkInlineStyles("a();\nel.style.setProperty(name, v);", "x.ts"), 2, "not a literal");
    // The two writes of render.ts are allowed there and nowhere else, and the custom properties are listed.
    expect(
      checkInlineStyles("log.style.paddingBottom = x;\nbox.style.height = y;", "render.ts"),
    ).toEqual([]);
    failsAt(checkInlineStyles("a();\nbox.style.height = y;", "main.ts"), 2, "box.style.height");
    failsAt(checkInlineStyles("a();\nbox.style.width = y;", "render.ts"), 2, "box.style.width");
    expect(
      checkInlineStyles(
        'root.setProperty("--safe-top", a);\nx.style.setProperty("--send-longest", b);',
        "x.ts",
      ),
    ).toEqual([]);
  });

  it("reduced motion: none, two, or a block that moves", () => {
    const block =
      "@media (prefers-reduced-motion: reduce) {\n  * {\n    animation: none;\n    transition: none;\n  }\n}\n";
    expect(checkReducedMotion(block)).toEqual([]);
    failsAt(checkReducedMotion(".a { color: inherit; }"), 1, "", "reduced-motion");
    failsAt(
      checkReducedMotion(`${block}${block}`),
      7,
      "@media (prefers-reduced-motion: reduce)",
      "reduced-motion",
    );
    failsAt(
      checkReducedMotion(
        "@media (prefers-reduced-motion: reduce) {\n  .a {\n    animation: none;\n  }\n}",
      ),
      1,
      "@media",
      "reduced-motion",
    );
    // A no-preference block is not a reduce block.
    expect(
      checkReducedMotion(
        `${block}@media (prefers-reduced-motion: no-preference) { .a { animation: x 1s; } }`,
      ),
    ).toEqual([]);
  });

  it("GPU properties: a transition of width, a keyframe that moves layout", () => {
    expect(
      checkGpuProperties(
        ".a { transition-property: transform, opacity; transition: opacity 90ms ease-out; }\n@keyframes p { 50% { opacity: 0.4; transform: scale(1.2); } }",
      ),
    ).toEqual([]);
    failsAt(
      checkGpuProperties(".a {\n  transition-property: opacity, width;\n}"),
      2,
      "width",
      "gpu-only",
    );
    failsAt(
      checkGpuProperties(".a {\n  transition: background 90ms;\n}"),
      2,
      "transition: background",
    );
    failsAt(checkGpuProperties(".a {\n  transition: all 90ms;\n}"), 2, "all");
    failsAt(checkGpuProperties("@keyframes p {\n  50% {\n    height: 3px;\n  }\n}"), 3, "height");
    failsAt(
      checkGpuProperties("@media (x) {\n@keyframes p {\n  50% {\n    margin: 0;\n  }\n}\n}"),
      4,
      "margin",
    );
  });

  it("hover: outside the media query, or inside another one", () => {
    const ok = "@media (hover: hover) and (pointer: fine) {\n  .a:hover { color: inherit; }\n}";
    expect(checkHoverGated(ok)).toEqual([]);
    failsAt(
      checkHoverGated(".a {\n}\n.b:hover {\n  color: inherit;\n}"),
      3,
      ".b:hover",
      "hover-gated",
    );
    failsAt(
      checkHoverGated("@media (hover: hover) {\n  .a:hover {\n    color: inherit;\n  }\n}"),
      2,
      ".a:hover",
    );
    failsAt(
      checkHoverGated("@media (pointer: fine) {\n  .a:hover {\n    color: inherit;\n  }\n}"),
      2,
      ".a:hover",
    );
  });

  it("type: text-transform, letter-spacing above 0, a weight above 600", () => {
    expect(
      checkTypeRules(
        ".a { letter-spacing: 0; font-weight: 600; text-transform: none; } .b { letter-spacing: normal; }",
      ),
    ).toEqual([]);
    failsAt(
      checkTypeRules(".a {\n  text-transform: uppercase;\n}"),
      2,
      "uppercase",
      "no-text-transform",
    );
    failsAt(checkTypeRules(".a {\n  letter-spacing: 0.05em;\n}"), 2, "letter-spacing");
    failsAt(checkTypeRules(".a {\n  letter-spacing: 1px;\n}"), 2, "1px");
    failsAt(checkTypeRules(".a {\n  font-weight: 700;\n}"), 2, "700");
    failsAt(checkTypeRules(".a {\n  font-weight: bold;\n}"), 2, "bold");
    failsAt(checkTypeRules(".a {\n  font-weight: bolder;\n}"), 2, "bolder");
  });

  it("icons: SVG markup in the template or a string, and an icon without aria-hidden", () => {
    expect(checkIcons("<p>x</p>\n<!-- <svg> -->", "template.html")).toEqual([]);
    failsAt(
      checkIcons('<p>\n<svg viewBox="0 0 16 16"></svg>', "template.html"),
      2,
      "<svg",
      "icons",
    );
    failsAt(checkIcons('const a = 1;\nconst s = `<svg width="1"></svg>`;', "x.ts"), 2, "<svg");
    failsAt(checkIcons("a();\nconst s = '<path d=\"M0 0\"/>';", "x.ts"), 2, "<path");
    failsAt(
      checkIcons('a();\nconst u = "data:image/svg+xml;utf8,x";', "x.ts"),
      2,
      "data:image/svg",
    );
    // createElementNS is for the icon module alone, and it must name the SVG namespace.
    const ns = 'doc.createElementNS("http://www.w3.org/2000/svg", "svg")';
    failsAt(checkIcons(`const e = ${ns};`, "render.ts"), 1, "createElementNS", "icons");
    failsAt(checkIcons(`a();\nconst e = ${ns};`, "actions/x.ts"), 2, "createElementNS");
    expect(
      checkIcons('const e = doc.createElementNS("urn:x", "svg");', "icons.ts")[0]?.why,
    ).toContain("namespace");
  });

  it("icons: the module's box sets aria-hidden and focusable, and every icon uses the box", () => {
    const good = [
      'const NS = "http://www.w3.org/2000/svg";',
      "function svg(doc: Document, ...shapes: SVGElement[]): SVGSVGElement {",
      '  const root = doc.createElementNS(NS, "svg");',
      '  const attrs = { viewBox: "0 0 16 16", "aria-hidden": "true", focusable: "false" };',
      "  return root;",
      "}",
      "export function dotIcon(doc: Document): SVGSVGElement {",
      "  return svg(doc);",
      "}",
    ].join("\n");
    expect(say(checkIcons(good, "icons.ts"))).toEqual([]);
    const noHidden = good.replace('"aria-hidden": "true", ', "");
    expect(checkIcons(noHidden, "icons.ts")[0]?.why).toContain('aria-hidden="true"');
    const noFocusable = good.replace(', focusable: "false"', "");
    expect(checkIcons(noFocusable, "icons.ts")[0]?.why).toContain('focusable="false"');
    // A call that names another address, in a file that also names the SVG one.
    const stray = `${good}\nconst other = doc.createElementNS("urn:x", "g");`;
    failsAt(checkIcons(stray, "icons.ts"), 10, "createElementNS", "icons");
    // An arrow function that is exported is checked as an exported function is.
    const arrow = `${good}\nexport const crossIcon = (doc: Document): SVGSVGElement =>\n  doc.createElementNS(NS, "svg");`;
    expect(checkIcons(arrow, "icons.ts")[0]?.why).toContain("crossIcon");
    const arrowOk = `${good}\nexport const crossIcon = (doc: Document): SVGSVGElement => svg(doc);`;
    expect(say(checkIcons(arrowOk, "icons.ts"))).toEqual([]);
    const bare = good.replace("  return svg(doc);", '  return doc.createElementNS(NS, "svg");');
    failsAt(checkIcons(bare, "icons.ts"), 7, "dotIcon", "icons");
    expect(checkIcons(bare, "icons.ts")[0]?.why).toContain("dotIcon");
  });

  it("hover keeps fills: a base hover that washes a filled variant", () => {
    const fills =
      ".btn {\n  background: var(--wl-surface);\n}\n.btn.danger {\n  background: var(--wl-bad);\n}\n";
    const bug = `${fills}@media (hover: hover) and (pointer: fine) {\n  .btn:hover {\n    background: var(--wl-hover);\n  }\n  .btn.danger:hover {\n    opacity: 0.9;\n  }\n}`;
    failsAt(checkHoverKeepsFills(bug), 8, ".btn:hover", "hover-keeps-fills");
    expect(checkHoverKeepsFills(bug)[0]?.why).toContain(".btn.danger:hover");
    const fixed = bug.replace("opacity: 0.9;", "background: var(--wl-bad);\n    opacity: 0.9;");
    expect(checkHoverKeepsFills(fixed)).toEqual([]);
    // A variant with no fill of its own is not washed out.
    expect(
      checkHoverKeepsFills(".btn.back { margin: 0; }\n.btn:hover { background: var(--wl-hover); }"),
    ).toEqual([]);
  });

  it("size: 40 KB of style sheet", () => {
    expect(checkStyleSize("a".repeat(STYLE_BUDGET_BYTES - 1))).toEqual([]);
    failsAt(checkStyleSize("a".repeat(STYLE_BUDGET_BYTES)), 1, "", "size");
  });

  it("contrast: a pair under 4.5:1, a token that is not light-dark, a value that is not a color", () => {
    const bad = parseTokens(
      ":root {\n  --wl-bg: light-dark(#ffffff, #000000);\n  --wl-surface: light-dark(#ffffff, #000000);\n  --wl-ink: light-dark(#cccccc, #333333);\n  --wl-accent: light-dark(#8436f0, #c7a6ff);\n  --wl-accent-ink: light-dark(#fef8ec, #1d0b3a);\n}",
    );
    const found = checkContrast(bad, [
      { fg: "--wl-ink", bg: "--wl-bg", spec: true },
      { fg: "--wl-accent-ink", bg: "--wl-accent", spec: true },
    ]);
    expect(say(found)).toEqual([
      expect.stringContaining("--wl-ink on --wl-bg (day)"),
      expect.stringContaining("--wl-ink on --wl-bg (night)"),
    ]);
    expect(() => parseTokens(":root { --wl-bg: #fff; }")).toThrow(/light-dark/);
    expect(() => parseColor("tomato")).toThrow(/Not a color/);
    expect(() => auditContrast(bad, [{ fg: "--wl-missing", bg: "--wl-bg", spec: true }])).toThrow(
      /not a token/,
    );
  });

  it("contrast: the formula gives the WCAG values", () => {
    const c = (x: string) => parseColor(x);
    expect(contrast(c("#000000"), c("#ffffff"))).toBeCloseTo(21, 5);
    expect(contrast(c("#777777"), c("#ffffff"))).toBeCloseTo(4.48, 2);
    expect(contrast(c("#ffffff"), c("#ffffff"))).toBeCloseTo(1, 5);
  });
});

describe("the parser behind the rules", () => {
  it("reads nested rules, strings that hold braces, and keeps the line of each declaration", () => {
    const rules = parseCss(
      '/* a */\n.a {\n  content: "}{;";\n  color: red;\n}\n@media (x) {\n  .b:hover {\n    top: 0;\n  }\n}',
    );
    expect(rules.map((r) => r.selector)).toEqual([".a", "@media (x)"]);
    expect(rules[0]?.decls).toEqual([
      { prop: "content", value: '"}{;"', line: 3 },
      { prop: "color", value: "red", line: 4 },
    ]);
    expect(rules[1]?.children[0]?.within).toEqual(["@media (x)"]);
    expect(rules[1]?.children[0]?.line).toBe(7);
  });
});
