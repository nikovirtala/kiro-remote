/**
 * The allow-list rules of docs/design/session-view-design-spec.md section 9, as functions that
 * read text and return the violations they find, each with its line. Nothing here runs in the
 * page and nothing imports the DOM: `design-rules.test.ts` runs every checker on the real files
 * (which must pass) and on a snippet that breaks the rule (which must fail), so a rule that stops
 * working shows up as a failing test.
 *
 * The checkers are exported so that a later change of the card (the list, the thread, the chips)
 * can call them on a new file or a new snippet.
 */

export interface Violation {
  rule: string;
  /** One-based line in the text that was checked. */
  line: number;
  /** The offending line, trimmed. */
  text: string;
  why: string;
}

/** A CSS declaration: `prop: value`. */
export interface Decl {
  prop: string;
  value: string;
  line: number;
}

/** A CSS rule or at-rule with its declarations and its nested rules. */
export interface Rule {
  selector: string;
  line: number;
  decls: Decl[];
  children: Rule[];
  /** The at-rules around it, outermost first, as written (`@media (hover: hover)`). */
  within: string[];
}

const lines = (text: string): string[] => text.split("\n");

function violation(rule: string, text: string, line: number, why: string): Violation {
  return { rule, line, text: (lines(text)[line - 1] ?? "").trim(), why };
}

/** Comments replaced by spaces, so that every line number stays where it was. */
export function blankComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " "));
}

/** Read CSS into rules. It knows strings, comments, nested rules and at-rules, and nothing else. */
export function parseCss(css: string): Rule[] {
  const src = blankComments(css);
  const top: Rule = { selector: "", line: 0, decls: [], children: [], within: [] };
  const stack: Rule[] = [top];
  let buf = "";
  let line = 1;
  let start = 0;
  const here = () => stack[stack.length - 1] as Rule;
  const flush = () => {
    const text = buf.trim();
    if (text !== "") {
      const at = text.indexOf(":");
      if (at > 0) {
        here().decls.push({
          prop: text.slice(0, at).trim().toLowerCase(),
          value: text.slice(at + 1).trim(),
          line: start,
        });
      }
    }
    buf = "";
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i] as string;
    if (c === "\n") {
      line++;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) {
        j += src[j] === "\\" ? 2 : 1;
      }
      if (buf.trim() === "") {
        start = line;
      }
      buf += src.slice(i, j + 1);
      line += (src.slice(i, j + 1).match(/\n/g) ?? []).length;
      i = j;
      continue;
    }
    if (c === "{") {
      const parent = here();
      const rule: Rule = {
        selector: buf.trim().replace(/\s+/g, " "),
        line: buf.trim() === "" ? line : start,
        decls: [],
        children: [],
        within: [...parent.within, ...(parent.selector.startsWith("@") ? [parent.selector] : [])],
      };
      parent.children.push(rule);
      stack.push(rule);
      buf = "";
    } else if (c === ";") {
      flush();
    } else if (c === "}") {
      flush();
      if (stack.length > 1) {
        stack.pop();
      }
    } else {
      if (buf.trim() === "" && !/\s/.test(c)) {
        start = line;
      }
      buf += c;
    }
  }
  flush();
  return top.children;
}

/** Every rule, nested ones too, outermost first. */
export function allRules(rules: Rule[]): Rule[] {
  return rules.flatMap((r) => [r, ...allRules(r.children)]);
}

const MEDIA_HOVER = "@media (hover: hover) and (pointer: fine)";
const MEDIA_REDUCED = "@media (prefers-reduced-motion: reduce)";
const norm = (s: string) => s.replace(/\s+/g, " ").trim();

/** The `:root` rule that holds the tokens: the one rule whose selector is exactly `:root`. */
export function tokenRule(rules: Rule[]): Rule | undefined {
  return allRules(rules).find((r) => r.selector === ":root" && r.within.length === 0);
}

const NAMED = new Set(
  (
    "aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown " +
    "burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan " +
    "darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid " +
    "darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet " +
    "deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro " +
    "ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki " +
    "lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow " +
    "lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray " +
    "lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine " +
    "mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise " +
    "mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab " +
    "orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru " +
    "pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown " +
    "seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan " +
    "teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen " +
    // System colors: the words `style.css` used as fallbacks before the tokens.
    "canvas canvastext linktext visitedtext activetext buttonface buttontext buttonborder field " +
    "fieldtext highlight highlighttext selecteditem selecteditemtext mark marktext graytext accentcolor " +
    "accentcolortext"
  ).split(" "),
);

const COLOR_FUNCTION = /(?<![\w$.-])(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|light-dark)\s*\(/i;
const HEX = /(?<![\w&-])#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})(?![\w-])/i;

/** The first color literal in a CSS value (a string is not read), or undefined. */
export function colorLiteral(value: string): string | undefined {
  const bare = value.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""');
  const hex = HEX.exec(bare);
  if (hex) {
    return hex[0];
  }
  const fn = COLOR_FUNCTION.exec(bare);
  if (fn) {
    return `${fn[1]}(`;
  }
  for (const word of bare.matchAll(/(?<![\w-])[a-z]+(?![\w(-])/gi)) {
    if (NAMED.has(word[0].toLowerCase())) {
      return word[0];
    }
  }
  return undefined;
}

/**
 * Rule "raw-color": no color literal in a style sheet outside the single `:root` rule, no `light-dark()`
 * outside it, and no `--wl-*` declared outside it.
 */
export function checkRawColorsInCss(css: string): Violation[] {
  const rules = parseCss(css);
  const tokens = tokenRule(rules);
  const found: Violation[] = [];
  for (const rule of allRules(rules)) {
    if (rule === tokens) {
      continue;
    }
    for (const d of rule.decls) {
      const literal = colorLiteral(d.value);
      if (literal !== undefined) {
        found.push(
          violation(
            "raw-color",
            css,
            d.line,
            `${literal} outside the :root rule (use a --wl-* token)`,
          ),
        );
      }
      if (d.prop.startsWith("--wl-")) {
        found.push(
          violation("raw-color", css, d.line, `${d.prop} declared outside the :root rule`),
        );
      }
    }
  }
  if (allRules(rules).filter((r) => r.selector === ":root" && r.within.length === 0).length > 1) {
    found.push(violation("raw-color", css, 1, "more than one :root rule"));
  }
  return found;
}

/**
 * Rule "raw-color" for the template and the sources: a hex color, a color function, or a named
 * color after a color property, in text that is not a style sheet. Comments are not read.
 */
export function checkRawColorsInText(text: string, name: string): Violation[] {
  const code = name.endsWith(".html")
    ? text.replace(/<!--[\s\S]*?-->/g, (c) => c.replace(/[^\n]/g, " "))
    : blankComments(text).replace(/(^|[^:\\])\/\/.*$/gm, (_m, a: string) => a);
  const found: Violation[] = [];
  const property =
    /(?:^|[\s;"'`{])(?:color|background(?:-color)?|border(?:-\w+)?-color|outline(?:-color)?|fill|stroke)\s*:\s*([a-z]+)\b/i;
  lines(code).forEach((l, i) => {
    const hex = HEX.exec(l);
    const fn = COLOR_FUNCTION.exec(l);
    const named = property.exec(l);
    if (hex) {
      found.push(violation("raw-color", text, i + 1, `${name}: ${hex[0]} is a color literal`));
    } else if (fn) {
      found.push(violation("raw-color", text, i + 1, `${name}: ${fn[1]}( is a color function`));
    } else if (named && NAMED.has((named[1] as string).toLowerCase())) {
      found.push(violation("raw-color", text, i + 1, `${name}: ${named[1]} is a named color`));
    }
  });
  return found;
}

/** Properties whose value is, or holds, a color. */
const COLOR_PROPS = new Set([
  "color",
  "background",
  "background-color",
  "border",
  "border-color",
  "border-top",
  "border-right",
  "border-bottom",
  "border-left",
  "border-inline",
  "border-inline-start",
  "border-inline-end",
  "border-block",
  "border-block-start",
  "border-block-end",
  "border-inline-color",
  "border-inline-start-color",
  "border-inline-end-color",
  "border-block-color",
  "border-block-start-color",
  "border-block-end-color",
  "border-top-color",
  "border-right-color",
  "border-bottom-color",
  "border-left-color",
  "outline",
  "outline-color",
  "fill",
  "stroke",
  "caret-color",
  "accent-color",
  "text-decoration-color",
]);

/** Words of a color value that carry no color: keywords, border styles and sizes. */
const NEUTRAL_WORDS = new Set([
  "inherit",
  "initial",
  "unset",
  "currentcolor",
  "transparent",
  "none",
  "solid",
  "dashed",
  "dotted",
  "double",
  "hidden",
  "auto",
]);

/** The names of the custom properties that `:root` declares as `var(--wl-*)` and nothing else. */
function aliasesOf(rules: Rule[]): Set<string> {
  const names = new Set<string>();
  for (const d of tokenRule(rules)?.decls ?? []) {
    if (/^var\(\s*--wl-[a-z-]+\s*\)$/.test(d.value) && !d.prop.startsWith("--wl-")) {
      names.add(d.prop);
    }
  }
  return names;
}

/**
 * Rule "token-only color": every color, background, border, outline, fill and stroke value is a
 * `var(--wl-*)` that `:root` declares, an alias of one, `currentColor`, `transparent`, or a
 * `color-mix(in oklab, ...)` of those.
 */
export function checkTokenOnlyColors(css: string): Violation[] {
  const rules = parseCss(css);
  const root = tokenRule(rules);
  const declared = new Set(
    (root?.decls ?? []).filter((d) => d.prop.startsWith("--wl-")).map((d) => d.prop),
  );
  const aliases = aliasesOf(rules);
  const isToken = (name: string) => declared.has(name) || aliases.has(name);
  const found: Violation[] = [];
  for (const rule of allRules(rules)) {
    if (rule === root) {
      continue;
    }
    for (const d of rule.decls) {
      if (!COLOR_PROPS.has(d.prop)) {
        continue;
      }
      // Name the tokens first, then read what is left: a mix of two tokens is a token.
      let value = d.value
        .replace(/\s*!important$/, "")
        .replace(/var\(\s*(--[a-z-]+)\s*\)/g, (_m, n: string) =>
          isToken(n) ? "TOKEN" : `BAD:${n}`,
        );
      const part = /^(TOKEN|transparent|currentcolor)(\s+\d+(\.\d+)?%)?$/i;
      let before = "";
      while (before !== value) {
        before = value;
        value = value.replace(
          /color-mix\(\s*in oklab\s*,\s*([^(),]+?)\s*,\s*([^(),]+?)\s*\)/g,
          (all, x: string, y: string) =>
            part.test(x) && part.test(y) ? "TOKEN" : all.replace("color-mix", "BAD-MIX"),
        );
      }
      for (const word of value.matchAll(/#[0-9a-f]+|[a-z][a-z0-9:-]*/gi)) {
        const w = word[0];
        if (w === "TOKEN" || w === "px" || NEUTRAL_WORDS.has(w.toLowerCase())) {
          continue;
        }
        found.push(
          violation(
            "token-only-color",
            css,
            d.line,
            `${d.prop}: ${w} is not a token, an alias, currentColor, transparent or a color-mix of tokens`,
          ),
        );
        break;
      }
    }
  }
  return found;
}

/** The rows inside a scrolling list (`.list`), whose ring is drawn inside them. */
const INSET_RING = /^\.srow:focus-visible$/;

/** The composer pill draws the ring for the box inside it: the box's own ring is then redundant. */
const PILL_RING = ".compose-pill:has(.compose-text:focus-visible)";
const PILL_INNER = ".compose-text:focus-visible";

/**
 * Whether the style sheet has a rule for the focused composer pill that draws the ring (2px solid
 * --wl-accent, offset 2px), which is the one condition under which the box inside may draw none.
 */
function pillDrawsRing(rules: Rule[]): boolean {
  return allRules(rules).some((r) => {
    // At the top level only: inside an at-rule the ring is drawn for some hosts and not for others.
    if (r.selector !== PILL_RING || r.within.length > 0) {
      return false;
    }
    const get = (prop: string) => r.decls.find((d) => d.prop === prop)?.value;
    return get("outline") === "2px solid var(--wl-accent)" && get("outline-offset") === "2px";
  });
}

/** Rule "focus ring": every focus rule draws 2px solid --wl-accent, 2px outside, and none removes it. */
export function checkFocusRing(css: string): Violation[] {
  const found: Violation[] = [];
  const parsed = parseCss(css);
  const pill = pillDrawsRing(parsed);
  for (const rule of allRules(parsed)) {
    // `:focus:not(:focus-visible)` is the one place where no ring is drawn: the ring is in `:focus-visible`.
    const selector = rule.selector.replace(/:not\(:focus-visible\)/g, ":not(VISIBLE)");
    const focus = /:focus-visible/.test(selector);
    const noRing = /:focus(?!-visible)/.test(selector) && !/:not\(VISIBLE\)/.test(selector);
    for (const d of rule.decls) {
      // The one box that may draw none: the composer's, while its pill draws the ring.
      const innerOfPill =
        rule.selector === PILL_INNER && rule.within.length === 0 && d.value === "none" && pill;
      if (
        d.prop === "outline" &&
        /^(none|0)\b/.test(d.value) &&
        !/:not\(VISIBLE\)/.test(selector) &&
        !innerOfPill
      ) {
        found.push(violation("focus-ring", css, d.line, "the focus ring is removed"));
      }
      if (
        focus &&
        d.prop === "outline" &&
        d.value !== "2px solid var(--wl-accent)" &&
        !innerOfPill
      ) {
        found.push(
          violation(
            "focus-ring",
            css,
            d.line,
            "a focus ring is outline: 2px solid var(--wl-accent)",
          ),
        );
      }
      // A row of a list that scrolls draws its ring inside: one outside would be cut by the list's overflow.
      const inset = INSET_RING.test(rule.selector) && d.value === "-2px";
      if (focus && d.prop === "outline-offset" && d.value !== "2px" && !inset) {
        found.push(
          violation(
            "focus-ring",
            css,
            d.line,
            "outline-offset is 2px (-2px only on a row of a scrolling list)",
          ),
        );
      }
    }
    if (noRing) {
      found.push(violation("focus-ring", css, rule.line, "a :focus rule without :focus-visible"));
    }
  }
  return found;
}

/** Rule "one reduced-motion block": exactly one, and it switches off animation and transition. */
export function checkReducedMotion(css: string): Violation[] {
  const blocks = allRules(parseCss(css)).filter((r) => norm(r.selector) === MEDIA_REDUCED);
  const found: Violation[] = [];
  if (blocks.length !== 1) {
    const second = blocks[1] ?? blocks[0];
    found.push(
      violation(
        "reduced-motion",
        css,
        second?.line ?? 1,
        `${blocks.length} blocks of ${MEDIA_REDUCED}, exactly one is allowed`,
      ),
    );
    return found;
  }
  const inside = allRules(blocks[0]?.children ?? []);
  const sets = (prop: string) =>
    inside.some((r) => r.decls.some((d) => d.prop === prop && d.value === "none"));
  for (const prop of ["animation", "transition"]) {
    if (!sets(prop)) {
      found.push(
        violation(
          "reduced-motion",
          css,
          blocks[0]?.line ?? 1,
          `the block does not set ${prop}: none`,
        ),
      );
    }
  }
  return found;
}

const GPU = new Set(["transform", "opacity"]);

/** Rule "only GPU properties move": `transition-property`, `transition` and `@keyframes` use transform and opacity only. */
export function checkGpuProperties(css: string): Violation[] {
  const found: Violation[] = [];
  for (const rule of allRules(parseCss(css))) {
    const keyframe = rule.within.some((w) => w.startsWith("@keyframes"));
    for (const d of rule.decls) {
      if (keyframe && !GPU.has(d.prop)) {
        found.push(
          violation(
            "gpu-only",
            css,
            d.line,
            `${d.prop} in @keyframes, only transform and opacity may move`,
          ),
        );
      }
      if (d.prop === "transition-property") {
        for (const p of d.value.split(",").map((x) => x.trim())) {
          if (!GPU.has(p)) {
            found.push(violation("gpu-only", css, d.line, `transition-property ${p}`));
          }
        }
      }
      if (d.prop === "transition" && d.value !== "none") {
        for (const part of d.value.split(",")) {
          const p = part.trim().split(/\s+/)[0] ?? "";
          if (!GPU.has(p)) {
            found.push(violation("gpu-only", css, d.line, `transition of ${p}`));
          }
        }
      }
    }
  }
  return found;
}

/** Rule "hover gated": every `:hover` selector sits inside `@media (hover: hover) and (pointer: fine)`. */
export function checkHoverGated(css: string): Violation[] {
  return allRules(parseCss(css))
    .filter((r) => /:hover/.test(r.selector) && !r.selector.startsWith("@"))
    .filter((r) => !r.within.some((w) => norm(w) === MEDIA_HOVER))
    .map((r) => violation("hover-gated", css, r.line, `${r.selector} is outside ${MEDIA_HOVER}`));
}

/** The class chain of a simple selector, `.btn.danger` -> [".btn", ".danger"], or undefined. */
function classes(selector: string): string[] | undefined {
  return /^(\.[\w-]+)+$/.test(selector) ? (selector.match(/\.[\w-]+/g) ?? undefined) : undefined;
}

/**
 * Rule "hover keeps fills": where `.a:hover` sets a background, every variant `.a.b` that has a
 * fill of its own (a background) has a `.a.b:hover` that sets its background too. Otherwise the
 * base hover, of the same specificity and later in the sheet, paints the variant's label on the
 * base wash (a "Delete now" in cream on lavender).
 */
export function checkHoverKeepsFills(css: string): Violation[] {
  const rules = allRules(parseCss(css)).filter((r) => !r.selector.startsWith("@"));
  const sets = (r: Rule, prop: string) =>
    r.decls.some((d) => d.prop === prop || d.prop === `${prop}-color`);
  const hovers = new Map<string, Rule>();
  for (const r of rules) {
    for (const sel of r.selector.split(",").map((x) => x.trim())) {
      const m = /^(.*):hover$/.exec(sel);
      if (m && sets(r, "background")) {
        hovers.set(m[1] as string, r);
      }
    }
  }
  const found: Violation[] = [];
  for (const r of rules) {
    if (!sets(r, "background")) {
      continue;
    }
    for (const sel of r.selector.split(",").map((x) => x.trim())) {
      const chain = classes(sel);
      if (!chain || chain.length < 2) {
        continue;
      }
      const base = chain.slice(0, -1).join("");
      const baseHover = hovers.get(base);
      if (baseHover && !hovers.has(sel)) {
        found.push(
          violation(
            "hover-keeps-fills",
            css,
            baseHover.line,
            `${base}:hover sets a background and ${sel}:hover does not keep the fill of ${sel} (line ${r.line})`,
          ),
        );
      }
    }
  }
  return found;
}

/** Rule "no text transform": no `text-transform`, no `letter-spacing` above 0. */
export function checkTypeRules(css: string): Violation[] {
  const found: Violation[] = [];
  for (const rule of allRules(parseCss(css))) {
    for (const d of rule.decls) {
      if (d.prop === "text-transform" && d.value !== "none") {
        found.push(
          violation(
            "no-text-transform",
            css,
            d.line,
            "text-transform: write the words as they read",
          ),
        );
      }
      if (d.prop === "letter-spacing") {
        const n = Number.parseFloat(d.value);
        if (d.value !== "normal" && !(n <= 0)) {
          found.push(violation("no-text-transform", css, d.line, "letter-spacing above 0"));
        }
      }
      const heavy =
        /^(bold|bolder)$/i.test(d.value) || (/^\d+$/.test(d.value) && Number(d.value) > 600);
      if (d.prop === "font-weight" && heavy) {
        found.push(violation("no-text-transform", css, d.line, "no weight above semibold (600)"));
      }
    }
  }
  return found;
}

/** Rule "size": the style sheet is under 40 KB raw. */
export const STYLE_BUDGET_BYTES = 40_000;
export function checkStyleSize(css: string): Violation[] {
  const size = Buffer.byteLength(css);
  return size < STYLE_BUDGET_BYTES
    ? []
    : [
        violation(
          "size",
          css,
          1,
          `style.css is ${size} bytes, the budget is under ${STYLE_BUDGET_BYTES}`,
        ),
      ];
}

/** What a source may write to `element.style`, by file: the two layout measurements of `render.ts`. */
const STYLE_WRITES: Record<string, RegExp[]> = {
  "render.ts": [/\blog\.style\.paddingBottom\b/, /\bbox\.style\.height\b/],
};
/** The custom properties that `setProperty` may write: not a color, and named. */
const CUSTOM_PROPERTIES = /^--(safe-(top|right|bottom|left)|send-longest|fill-(log|list))$/;

/**
 * Rule "no inline style": no `style=` in the template, no `setAttribute("style", ...)`, no
 * `cssText`, and on `.style` only the writes that the spec lists (the two measurements of
 * `render.ts`, `setProperty` of `--safe-*`, `--send-longest` and `--fill-log` / `--fill-list`).
 */
export function checkInlineStyles(text: string, name: string): Violation[] {
  const found: Violation[] = [];
  const base = name.split("/").pop() as string;
  if (name.endsWith(".html")) {
    lines(text).forEach((l, i) => {
      if (/\sstyle\s*=/i.test(l)) {
        found.push(violation("inline-style", text, i + 1, `${name}: a style attribute`));
      }
    });
    return found;
  }
  const code = blankComments(text).replace(/(^|[^:\\])\/\/.*$/gm, (_m, a: string) => a);
  lines(code).forEach((l, i) => {
    const at = i + 1;
    if (/setAttribute\(\s*["'`]style["'`]/.test(l)) {
      found.push(violation("inline-style", text, at, `${name}: setAttribute("style", ...)`));
    }
    if (
      /\.style\.cssText|\.style\s*=(?!=)|Object\.assign\([^)]*\.style\b|\.style\.removeProperty|\bsetAttributeNS\(/.test(
        l,
      )
    ) {
      found.push(violation("inline-style", text, at, `${name}: a write to the whole style`));
    }
    for (const m of l.matchAll(/\.setProperty\(\s*(["'`])([^"'`]*)\1/g)) {
      if (!CUSTOM_PROPERTIES.test(m[2] as string)) {
        found.push(
          violation("inline-style", text, at, `${name}: setProperty("${m[2]}") is not on the list`),
        );
      }
    }
    if (/\.setProperty\(\s*[^"'`\s]/.test(l)) {
      found.push(
        violation(
          "inline-style",
          text,
          at,
          `${name}: setProperty with a name that is not a literal`,
        ),
      );
    }
    if (/\.style\.[a-zA-Z]+\s*=(?!=)/.test(l)) {
      const allowed = (STYLE_WRITES[base] ?? []).some((re) => re.test(l));
      if (!allowed) {
        found.push(
          violation(
            "inline-style",
            text,
            at,
            `${name}: an inline style write that is not on the list`,
          ),
        );
      }
    }
  });
  return found;
}

/** The one file that may make SVG nodes. */
export const ICON_MODULE = "icons.ts";

/** The address that the SVG standard defines for its elements: a name, never a request. */
export const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

/**
 * Rule "icons": no `<svg` in the template, no SVG markup or data URI in a source, and
 * `createElementNS` only in the icon module (`icons.ts`), with the SVG namespace. In the module,
 * every exported icon (a function whose name ends in `Icon`) is built through the shared `svg(`
 * box (or picks another icon, as the dispatcher `statusIcon` does), and that box sets `aria-hidden="true"` and `focusable="false"`.
 */
export function checkIcons(text: string, name: string): Violation[] {
  const found: Violation[] = [];
  const isHtml = name.endsWith(".html");
  const code = isHtml
    ? text.replace(/<!--[\s\S]*?-->/g, (c) => c.replace(/[^\n]/g, " "))
    : blankComments(text);
  const rows = lines(code);
  rows.forEach((l, i) => {
    if (
      /<svg\b/i.test(l) ||
      /<(path|circle|rect|polygon|polyline|line|use|symbol|g)\s[^>]*\b(d|points|viewBox|cx|href)=/i.test(
        l,
      )
    ) {
      found.push(
        violation("icons", text, i + 1, `${name}: SVG markup, build icons with createElementNS`),
      );
    }
    if (/data:image\/svg/i.test(l)) {
      found.push(violation("icons", text, i + 1, `${name}: an SVG data URI`));
    }
  });
  if (isHtml) {
    return found;
  }
  const isModule = name === ICON_MODULE;
  rows.forEach((l, i) => {
    if (/\bcreateElementNS\s*\(/.test(l) && !isModule) {
      found.push(
        violation(
          "icons",
          text,
          i + 1,
          `${name}: createElementNS outside ${ICON_MODULE}, import an icon from it`,
        ),
      );
    }
  });
  if (!isModule) {
    return found;
  }
  // Every call names the SVG namespace: as the literal, or as a constant that holds it.
  const holds = new Set(
    [...code.matchAll(/\bconst\s+(\w+)\s*(?::[^=]+)?=\s*["']([^"']*)["']/g)]
      .filter((m) => m[2] === SVG_NAMESPACE)
      .map((m) => m[1] as string),
  );
  rows.forEach((l, i) => {
    for (const call of l.matchAll(/\bcreateElementNS\s*\(\s*([^,)]*)/g)) {
      const arg = (call[1] ?? "").trim();
      if (arg !== `"${SVG_NAMESPACE}"` && !holds.has(arg)) {
        found.push(
          violation("icons", text, i + 1, `${name}: createElementNS without the SVG namespace`),
        );
      }
    }
  });
  const box = /function svg\s*\([\s\S]*?\n}/.exec(code)?.[0] ?? "";
  for (const [attr, value] of [
    ["aria-hidden", "true"],
    ["focusable", "false"],
  ] as const) {
    if (!new RegExp(`["']?${attr}["']?\\s*:\\s*"${value}"`).test(box)) {
      found.push(
        violation(
          "icons",
          text,
          1,
          `${name}: the shared svg() box does not set ${attr}="${value}"`,
        ),
      );
    }
  }
  const parts = code.split(/\bexport (?=function |const )/);
  let at = (parts[0] ?? "").split("\n").length;
  for (const part of parts.slice(1)) {
    const fn = /^(?:function|const)\s+(\w+)/.exec(part)?.[1] ?? "";
    const block = /^[^\n]*\{\s*\n/.test(part);
    const body = block
      ? (/^[^\n]*\n([\s\S]*?)\n}/.exec(part)?.[1] ?? part)
      : (/^[^;]*;/.exec(part)?.[0] ?? part);
    if (/Icon$/.test(fn) && !/\bsvg\(|\b\w+Icon\(doc\)/.test(body)) {
      found.push(
        violation(
          "icons",
          text,
          at,
          `${name}: ${fn} is not built through the shared svg() box or another icon`,
        ),
      );
    }
    at += part.split("\n").length - 1;
  }
  return found;
}

// --- Contrast -----------------------------------------------------------------------------------

export type Rgb = [number, number, number];
export interface Color {
  rgb: Rgb;
  alpha: number;
}

/** `#rrggbb`, `#rgb` or `rgba(r, g, b, a)`. */
export function parseColor(text: string): Color {
  const t = text.trim();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(t);
  if (hex) {
    const h =
      (hex[1] as string).length === 3
        ? [...(hex[1] as string)].map((c) => c + c).join("")
        : (hex[1] as string);
    return {
      rgb: [0, 2, 4].map((i) => Number.parseInt(h.slice(i, i + 2), 16)) as Rgb,
      alpha: 1,
    };
  }
  const fn = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/i.exec(t);
  if (fn) {
    return {
      rgb: [Number(fn[1]), Number(fn[2]), Number(fn[3])],
      alpha: fn[4] === undefined ? 1 : Number(fn[4]),
    };
  }
  throw new Error(`Not a color the audit can read: ${text}`);
}

/** `top` laid over the opaque `under`. */
export function over(top: Color, under: Color): Color {
  return {
    rgb: top.rgb.map((c, i) => c * top.alpha + (under.rgb[i] as number) * (1 - top.alpha)) as Rgb,
    alpha: 1,
  };
}

/** WCAG 2.1 relative luminance of an sRGB color. */
export function luminance({ rgb }: Color): number {
  const [r, g, b] = rgb.map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2.1 contrast ratio of two opaque colors. */
export function contrast(a: Color, b: Color): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

export type Mode = "day" | "night";
export type Tokens = Record<Mode, Record<string, string>>;

/** The `--wl-*` tokens of the `:root` rule, as written in each half of `light-dark(day, night)`. */
export function parseTokens(css: string): Tokens {
  const out: Tokens = { day: {}, night: {} };
  for (const d of tokenRule(parseCss(css))?.decls ?? []) {
    if (!d.prop.startsWith("--wl-")) {
      continue;
    }
    const m = /^light-dark\(\s*(.+?)\s*,\s*((?:rgba?\([^)]*\))|#[0-9a-f]+)\s*\)$/i.exec(d.value);
    if (!m) {
      throw new Error(`${d.prop} is not light-dark(day, night): ${d.value}`);
    }
    out.day[d.prop] = m[1] as string;
    out.night[d.prop] = m[2] as string;
  }
  return out;
}

export interface Pair {
  fg: string;
  bg: string;
  /** From the spec's tables: what the pair has to be. */
  spec: boolean;
}

/** The text pairs of the spec (section 9) and the pairs the card also draws. */
export const TEXT_TOKENS = [
  "--wl-ink-strong",
  "--wl-ink",
  "--wl-ink-soft",
  "--wl-ink-faint",
  "--wl-accent",
  "--wl-ok",
  "--wl-warn",
  "--wl-bad",
  "--wl-info",
];
export const PAIRS: Pair[] = [
  ...TEXT_TOKENS.flatMap((fg) => [
    { fg, bg: "--wl-bg", spec: true },
    { fg, bg: "--wl-surface", spec: true },
  ]),
  { fg: "--wl-accent-ink", bg: "--wl-accent", spec: true },
  { fg: "--wl-bad-ink", bg: "--wl-bad", spec: true },
  // What the card draws beyond the spec's table: a secondary button's label on its hover wash, and the hovered primary.
  { fg: "--wl-ink-strong", bg: "--wl-hover", spec: false },
  { fg: "--wl-accent-ink", bg: "--wl-accent-hover", spec: false },
];

export interface Measured extends Pair {
  mode: Mode;
  ratio: number;
}

/** The ratio of every pair in both modes, from the tokens. A translucent background is laid over `--wl-bg`. */
export function auditContrast(tokens: Tokens, pairs: Pair[] = PAIRS): Measured[] {
  return (["day", "night"] as const).flatMap((mode) =>
    pairs.map((p) => {
      const get = (name: string): Color => {
        const value = tokens[mode][name];
        if (value === undefined) {
          throw new Error(`${name} is not a token of ${mode}`);
        }
        return parseColor(value);
      };
      const page = get("--wl-bg");
      const bg = over(get(p.bg), page);
      const fg = over(get(p.fg), bg);
      return { ...p, mode, ratio: contrast(fg, bg) };
    }),
  );
}

/** Rule "contrast": no pair under 4.5:1. */
export function checkContrast(tokens: Tokens, pairs: Pair[] = PAIRS): Violation[] {
  return auditContrast(tokens, pairs)
    .filter((m) => m.ratio < 4.5)
    .map((m) => ({
      rule: "contrast",
      line: 1,
      text: `${m.fg} on ${m.bg} (${m.mode})`,
      why: `${m.ratio.toFixed(2)}:1, at least 4.5:1 is needed`,
    }));
}

export interface ExpectedToken {
  token: string;
  value: string;
  /** WCAG ratio as text on --wl-bg of the same mode. */
  onBg?: number;
  /** WCAG ratio as text on --wl-surface of the same mode. */
  onSurface?: number;
  /** WCAG ratio as text on the fill it is the ink of (--wl-accent or --wl-bad). */
  onFill?: number;
}

/**
 * The locked copy of the two token tables of docs/design/session-view-design-spec.md, section
 * 4.1: each token's value and its ratios. A change of a token changes the spec, this table and
 * style.css in the same pull request. The tests read this table and never the spec itself: a file
 * in docs/ is a document (scripts/suites-needed.sh), and a pull request that changes only
 * documents skips the tests.
 */
export const EXPECTED_TOKENS: Record<Mode, ExpectedToken[]> = {
  day: [
    { token: "--wl-bg", value: "#fef8ec" },
    { token: "--wl-surface", value: "#f9f1e1" },
    { token: "--wl-surface-hi", value: "#f2e7d2" },
    { token: "--wl-hover", value: "#ede1ff" },
    { token: "--wl-ink-strong", value: "#00444d", onBg: 10.26, onSurface: 9.67 },
    { token: "--wl-ink", value: "#005661", onBg: 7.93, onSurface: 7.47 },
    { token: "--wl-ink-soft", value: "#3d7279", onBg: 5.11, onSurface: 4.82 },
    { token: "--wl-ink-faint", value: "#5e6c6b", onBg: 5.18, onSurface: 4.88 },
    { token: "--wl-accent", value: "#8436f0", onBg: 5.27, onSurface: 4.96 },
    { token: "--wl-accent-hover", value: "#6f27d4" },
    { token: "--wl-accent-ink", value: "#fef8ec", onFill: 5.27 },
    { token: "--wl-ok", value: "#007d49", onBg: 4.93, onSurface: 4.64 },
    { token: "--wl-warn", value: "#9d5f13", onBg: 4.87, onSurface: 4.58 },
    { token: "--wl-bad", value: "#bb1f05", onBg: 6.0, onSurface: 5.65 },
    { token: "--wl-bad-ink", value: "#fef8ec", onFill: 6.0 },
    { token: "--wl-info", value: "#0071b8", onBg: 4.9, onSurface: 4.61 },
    { token: "--wl-border", value: "#e6dac0" },
  ],
  night: [
    { token: "--wl-bg", value: "#06242a" },
    { token: "--wl-surface", value: "#0c3138" },
    { token: "--wl-surface-hi", value: "#123e47" },
    { token: "--wl-hover", value: "rgba(199, 166, 255, 0.13)" },
    { token: "--wl-ink-strong", value: "#fffdf7", onBg: 15.96, onSurface: 13.65 },
    { token: "--wl-ink", value: "#fef8ec", onBg: 15.35, onSurface: 13.13 },
    { token: "--wl-ink-soft", value: "#a8c5c8", onBg: 8.88, onSurface: 7.6 },
    { token: "--wl-ink-faint", value: "#7ea0a4", onBg: 5.76, onSurface: 4.93 },
    { token: "--wl-accent", value: "#c7a6ff", onBg: 7.98, onSurface: 6.83 },
    { token: "--wl-accent-hover", value: "#d6beff" },
    { token: "--wl-accent-ink", value: "#1d0b3a", onFill: 8.89 },
    { token: "--wl-ok", value: "#4ee39c", onBg: 9.89, onSurface: 8.46 },
    { token: "--wl-warn", value: "#f5b942", onBg: 9.2, onSurface: 7.87 },
    { token: "--wl-bad", value: "#ff7b61", onBg: 6.38, onSurface: 5.46 },
    { token: "--wl-bad-ink", value: "#1a0d0a", onFill: 7.47 },
    { token: "--wl-info", value: "#7cc4fa", onBg: 8.61, onSurface: 7.36 },
    { token: "--wl-border", value: "rgba(254, 248, 236, 0.14)" },
  ],
};
