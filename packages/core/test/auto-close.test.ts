import { describe, expect, it } from "vitest";
import {
  type AutoCloseOnMerge,
  closesOnMerge,
  type LinkState,
  openLinks,
  parseAutoCloseOnMerge,
  serverInfo,
} from "../src/index.ts";

const link = (prState: LinkState["prState"], n = 1): LinkState => ({
  pr: `octo/repo#${n}`,
  prState,
});

describe("closesOnMerge", () => {
  it("is false when the setting is off, whatever the links", () => {
    expect(closesOnMerge("off", [link("open")])).toBe(false);
    expect(closesOnMerge("off", [link("unknown")])).toBe(false);
  });

  it("is true with the setting on and an open PR", () => {
    expect(closesOnMerge("after_turn", [link("open")])).toBe(true);
    expect(closesOnMerge("after_turn", [link("merged", 1), link("open", 2)])).toBe(true);
  });

  it("is false with the setting on and only merged or closed PRs", () => {
    expect(closesOnMerge("after_turn", [link("merged"), link("closed", 2)])).toBe(false);
  });

  it("is true with the setting on and an unknown (manual) link", () => {
    expect(closesOnMerge("after_turn", [link("unknown")])).toBe(true);
  });

  it("is false with the setting on and no links", () => {
    expect(closesOnMerge("after_turn", [])).toBe(false);
  });
});

describe("openLinks", () => {
  it("keeps open and unknown links, in order", () => {
    const links = [link("merged", 1), link("open", 2), link("closed", 3), link("unknown", 4)];
    expect(openLinks(links).map((l) => l.pr)).toEqual(["octo/repo#2", "octo/repo#4"]);
  });
});

describe("parseAutoCloseOnMerge", () => {
  it("accepts after_turn and treats everything else as off", () => {
    expect(parseAutoCloseOnMerge("after_turn")).toBe("after_turn");
    for (const v of [undefined, "", "off", "on", "AFTER_TURN"]) {
      expect(parseAutoCloseOnMerge(v)).toBe("off");
    }
  });
});

describe("serverInfo", () => {
  it("reports the setting while the GitHub feature is deployed", () => {
    for (const setting of ["off", "after_turn"] as const satisfies AutoCloseOnMerge[]) {
      expect(serverInfo({ githubEnabled: true, autoCloseOnMerge: setting })).toEqual({
        github: { enabled: true, autoCloseOnMerge: setting },
      });
    }
    expect(serverInfo({ githubEnabled: true, autoCloseOnMerge: undefined })).toEqual({
      github: { enabled: true, autoCloseOnMerge: "off" },
    });
  });

  it("reports off when the feature is not deployed, even with the setting on", () => {
    expect(serverInfo({ githubEnabled: false, autoCloseOnMerge: "after_turn" })).toEqual({
      github: { enabled: false, autoCloseOnMerge: "off" },
    });
  });
});
