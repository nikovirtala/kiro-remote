import { describe, expect, it } from "vitest";
import { disclosureChevron, stateView } from "./render-pulls.ts";

/** The part of a DOM element that the chevron's builders touch. */
interface FakeNode {
  tag: string;
  className: string;
  textContent: string;
  attrs: Record<string, string>;
  children: FakeNode[];
  setAttribute(name: string, value: string): void;
  append(...nodes: FakeNode[]): void;
}

function fakeDoc(): Document {
  const make = (tag: string): FakeNode => ({
    tag,
    className: "",
    textContent: "",
    attrs: {},
    children: [],
    setAttribute(name, value) {
      this.attrs[name] = value;
    },
    append(...nodes) {
      this.children.push(...nodes);
    },
  });
  return {
    createElement: make,
    createElementNS: (_ns: string, tag: string) => make(tag),
  } as unknown as Document;
}

describe("stateView", () => {
  it("gives open, merged and closed their glyph and word, and no middle dot", () => {
    expect(stateView({ prState: "open" })).toEqual({ word: "open", glyph: "branch" });
    expect(stateView({ prState: "merged" })).toEqual({ word: "merged", glyph: "check" });
    expect(stateView({ prState: "closed" })).toEqual({ word: "closed", glyph: "cross" });
    for (const s of ["open", "merged", "closed", "unknown", "", "x"]) {
      expect(stateView({ prState: s }).word).not.toContain("\u00b7");
    }
  });

  it("says nothing for unknown, and shows a word it does not know with no glyph", () => {
    expect(stateView({ prState: "unknown" })).toEqual({ word: "", glyph: null });
    expect(stateView({ prState: "" })).toEqual({ word: "", glyph: null });
    expect(stateView({ prState: "<i>open</i>" })).toEqual({ word: "<i>open</i>", glyph: null });
  });
});

describe("disclosureChevron", () => {
  it("is a span that a screen reader skips, with one icon and no words", () => {
    const node = disclosureChevron(fakeDoc()) as unknown as FakeNode;
    expect(node.tag).toBe("span");
    expect(node.className).toBe("disclosure-chevron");
    expect(node.attrs["aria-hidden"]).toBe("true");
    expect(node.textContent).toBe("");
    expect(node.children).toHaveLength(1);
    expect(node.children[0]?.tag).toBe("svg");
  });
});
