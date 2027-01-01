/**
 * The icons of the card, drawn with the DOM and nothing else (docs/design/session-view-design-spec.md
 * section 6). This is the one module in this folder that makes SVG nodes: design-rules.ts fails on
 * `createElementNS` anywhere else, and on any SVG markup in a string.
 *
 * Every icon is a 16 by 16 box, drawn at 16px, in `currentColor`, so that a CSS `color` on the
 * parent colors it in both themes. It says nothing to a screen reader (`aria-hidden`, not
 * focusable): the word beside it carries the meaning. Only geometry is set, never `style`.
 *
 * A new icon is one function that calls `svg(doc, ...)` with its shapes.
 */

const SVG_NS = "http://www.w3.org/2000/svg";

/** One shape of an icon: a `path` or a `circle`, with the attributes that draw it. */
function shape(doc: Document, tag: "path" | "circle", attrs: Record<string, string>): SVGElement {
  const node = doc.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) {
    node.setAttribute(name, value);
  }
  return node;
}

/** A stroked line or curve, in the icon's own stroke. */
const line = (doc: Document, d: string): SVGElement => shape(doc, "path", { d });

/** A solid shape, in `currentColor`. */
const solid = (doc: Document, tag: "path" | "circle", attrs: Record<string, string>): SVGElement =>
  shape(doc, tag, { ...attrs, fill: "currentColor", stroke: "none" });

/** The box of an icon, with what every icon has: the size, the stroke, and no meaning of its own. */
function svg(doc: Document, ...shapes: SVGElement[]): SVGSVGElement {
  const root = doc.createElementNS(SVG_NS, "svg");
  const attrs: Record<string, string> = {
    viewBox: "0 0 16 16",
    width: "16",
    height: "16",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "1.5",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
    focusable: "false",
  };
  for (const [name, value] of Object.entries(attrs)) {
    root.setAttribute(name, value);
  }
  root.append(...shapes);
  return root;
}

/** A four-pointed spark: a session that is running. */
export function sparkIcon(doc: Document): SVGSVGElement {
  return svg(
    doc,
    solid(doc, "path", {
      d: "M8 1.5C8.6 5.2 10.8 7.4 14.5 8C10.8 8.6 8.6 10.8 8 14.5C7.4 10.8 5.2 8.6 1.5 8C5.2 7.4 7.4 5.2 8 1.5Z",
    }),
  );
}

/** A shield with a mark: a session that waits for a permission. */
export function shieldIcon(doc: Document): SVGSVGElement {
  return svg(
    doc,
    line(doc, "M8 1.75L13 3.5V7.6C13 10.7 10.9 13.1 8 14.25C5.1 13.1 3 10.7 3 7.6V3.5Z"),
    line(doc, "M8 5.5V8.25"),
    solid(doc, "circle", { cx: "8", cy: "10.5", r: "0.9" }),
  );
}

/** A cross: a session that failed. */
export function crossIcon(doc: Document): SVGSVGElement {
  return svg(doc, line(doc, "M4.5 4.5L11.5 11.5"), line(doc, "M11.5 4.5L4.5 11.5"));
}

/** An open ring: a session that is starting. It does not turn. */
export function spinnerIcon(doc: Document): SVGSVGElement {
  return svg(doc, line(doc, "M8 2.5A5.5 5.5 0 1 1 2.5 8"));
}

/** A small dot: a session at rest, and a status that the page does not know. */
export function dotIcon(doc: Document): SVGSVGElement {
  return svg(doc, solid(doc, "circle", { cx: "8", cy: "8", r: "2.5" }));
}

/** A tick: a step that completed. */
export function checkIcon(doc: Document): SVGSVGElement {
  return svg(doc, line(doc, "M3.5 8.5L6.75 11.75L12.5 4.75"));
}

/** A chevron that points left: the way back to the list. */
export function chevronIcon(doc: Document): SVGSVGElement {
  return svg(doc, line(doc, "M10 3.5L5.5 8L10 12.5"));
}

/** A branch: a turn that GitHub started. */
export function branchIcon(doc: Document): SVGSVGElement {
  return svg(
    doc,
    line(doc, "M5 4.5V11.5"),
    line(doc, "M11 6.5C11 8.7 8.5 9 5 9.75"),
    solid(doc, "circle", { cx: "5", cy: "3.75", r: "1.5" }),
    solid(doc, "circle", { cx: "5", cy: "12.25", r: "1.5" }),
    solid(doc, "circle", { cx: "11", cy: "5.25", r: "1.5" }),
  );
}

/** Two diagonal arrows that point out to opposite corners: show the card full screen. */
export function expandIcon(doc: Document): SVGSVGElement {
  return svg(
    doc,
    line(doc, "M9.75 2.5H13.5V6.25"),
    line(doc, "M13.5 2.5L9 7"),
    line(doc, "M6.25 13.5H2.5V9.75"),
    line(doc, "M2.5 13.5L7 9"),
  );
}

/** Two diagonal arrows that point in to the middle: leave full screen. */
export function collapseIcon(doc: Document): SVGSVGElement {
  return svg(
    doc,
    line(doc, "M9.5 2.5V6.5H13.5"),
    line(doc, "M13.5 2.5L9.5 6.5"),
    line(doc, "M6.5 13.5V9.5H2.5"),
    line(doc, "M2.5 13.5L6.5 9.5"),
  );
}

/** The icons that a status can show. */
export const ICON_KINDS = ["spark", "shield", "cross", "spinner", "dot"] as const;
export type IconKind = (typeof ICON_KINDS)[number];

/** The icon of that kind. */
export function statusIcon(doc: Document, kind: IconKind): SVGSVGElement {
  switch (kind) {
    case "spark":
      return sparkIcon(doc);
    case "shield":
      return shieldIcon(doc);
    case "cross":
      return crossIcon(doc);
    case "spinner":
      return spinnerIcon(doc);
    default:
      return dotIcon(doc);
  }
}
