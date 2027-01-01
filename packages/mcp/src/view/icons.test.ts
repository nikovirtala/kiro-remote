import { describe, expect, it } from "vitest";
import {
  branchIcon,
  checkIcon,
  chevronIcon,
  collapseIcon,
  crossIcon,
  dotIcon,
  expandIcon,
  ICON_KINDS,
  shieldIcon,
  sparkIcon,
  spinnerIcon,
  statusIcon,
} from "./icons.ts";

/** The part of a DOM node that the icons use: a name, attributes and children. */
interface FakeNode {
  ns: string;
  tag: string;
  attrs: Map<string, string>;
  children: FakeNode[];
  setAttribute(name: string, value: string): void;
  append(...nodes: FakeNode[]): void;
}

function fakeDocument(): Document {
  return {
    createElementNS(ns: string, tag: string): FakeNode {
      const node: FakeNode = {
        ns,
        tag,
        attrs: new Map(),
        children: [],
        setAttribute: (name, value) => {
          node.attrs.set(name, value);
        },
        append: (...nodes) => {
          node.children.push(...nodes);
        },
      };
      return node;
    },
  } as unknown as Document;
}

/** Geometry and the two accessibility attributes: what spec section 6 lets an icon set. */
const ALLOWED = new Set([
  "viewBox",
  "d",
  "cx",
  "cy",
  "r",
  "width",
  "height",
  "fill",
  "stroke",
  "stroke-width",
  "stroke-linecap",
  "stroke-linejoin",
  "aria-hidden",
  "focusable",
]);

const ICONS = {
  check: checkIcon,
  chevron: chevronIcon,
  branch: branchIcon,
  expand: expandIcon,
  collapse: collapseIcon,
  spark: sparkIcon,
  shield: shieldIcon,
  cross: crossIcon,
  spinner: spinnerIcon,
  dot: dotIcon,
};

function all(node: FakeNode): FakeNode[] {
  return [node, ...node.children.flatMap(all)];
}

describe("the icons", () => {
  it.each(Object.entries(ICONS))(
    "%s is a 16 by 16 svg that says nothing to a screen reader",
    (_n, make) => {
      const svg = make(fakeDocument()) as unknown as FakeNode;
      expect(svg.ns).toBe("http://www.w3.org/2000/svg");
      expect(svg.tag).toBe("svg");
      expect(svg.attrs.get("viewBox")).toBe("0 0 16 16");
      expect(svg.attrs.get("width")).toBe("16");
      expect(svg.attrs.get("height")).toBe("16");
      expect(svg.attrs.get("aria-hidden")).toBe("true");
      expect(svg.attrs.get("focusable")).toBe("false");
      expect(svg.attrs.get("stroke")).toBe("currentColor");
      expect(svg.children.length).toBeGreaterThan(0);
    },
  );

  it.each(Object.entries(ICONS))(
    "%s sets geometry only, in the color of its parent",
    (_n, make) => {
      const svg = make(fakeDocument()) as unknown as FakeNode;
      for (const node of all(svg)) {
        expect(node.ns).toBe("http://www.w3.org/2000/svg");
        for (const [name, value] of node.attrs) {
          expect(ALLOWED.has(name), `${node.tag} sets ${name}`).toBe(true);
          // No color but the parent's, and plain ASCII with no address.
          expect(value === "currentColor" || !/^#|rgb|hsl|url\(|data:|https?:/.test(value)).toBe(
            true,
          );
          expect(/^[\x20-\x7e]*$/.test(value)).toBe(true);
        }
      }
    },
  );

  it("chevron points left, and the new icons are drawn by strokes and dots", () => {
    const chevron = chevronIcon(fakeDocument()) as unknown as FakeNode;
    const d = chevron.children[0]?.attrs.get("d") ?? "";
    const xs = [...d.matchAll(/[ML]([\d.]+) /g)].map((m) => Number(m[1]));
    // The tip is the middle point and is left of the ends.
    expect(xs[1]).toBeLessThan(xs[0] as number);
    expect(xs[1]).toBeLessThan(xs[2] as number);
    expect(all(checkIcon(fakeDocument()) as unknown as FakeNode).length).toBe(2);
    const branch = all(branchIcon(fakeDocument()) as unknown as FakeNode);
    expect(branch.filter((n) => n.tag === "circle").length).toBe(3);
  });

  it("expand and collapse are two diagonal arrows each, drawn by strokes that differ", () => {
    const expand = all(expandIcon(fakeDocument()) as unknown as FakeNode);
    const collapse = all(collapseIcon(fakeDocument()) as unknown as FakeNode);
    for (const icon of [expand, collapse]) {
      const paths = icon.filter((n) => n.tag === "path");
      expect(paths).toHaveLength(4);
      expect(icon.filter((n) => n.tag === "circle")).toHaveLength(0);
    }
    const drawn = (nodes: FakeNode[]) => nodes.map((n) => n.attrs.get("d")).join("|");
    expect(drawn(expand)).not.toBe(drawn(collapse));
    expect(expand[0]?.attrs.get("stroke-width")).toBe("1.5");
  });

  it("makes a new node at each call, so that two rows never share one", () => {
    const doc = fakeDocument();
    expect(sparkIcon(doc)).not.toBe(sparkIcon(doc));
  });

  it("has an icon for each kind that a status shows", () => {
    expect([...ICON_KINDS]).toEqual(["spark", "shield", "cross", "spinner", "dot"]);
    for (const kind of ICON_KINDS) {
      const svg = statusIcon(fakeDocument(), kind) as unknown as FakeNode;
      const same = ICONS[kind](fakeDocument()) as unknown as FakeNode;
      expect(JSON.stringify(all(svg).map((n) => [...n.attrs]))).toBe(
        JSON.stringify(all(same).map((n) => [...n.attrs])),
      );
    }
  });
});
