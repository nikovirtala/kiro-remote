import { describe, expect, it } from "vitest";
import { type SurfaceContext, surfaceOf } from "./surface.ts";

const ctx = (c: SurfaceContext): SurfaceContext => c;

describe("the surface of a host context", () => {
  it("is an inline frame with no toggle when the host says nothing", () => {
    expect(surfaceOf(undefined)).toEqual({ fullHeight: false, fullscreen: false, toggle: null });
    expect(surfaceOf({})).toEqual({ fullHeight: false, fullscreen: false, toggle: null });
  });

  it("stays inline when the container only has a limit (a frame that grows with the card)", () => {
    const s = surfaceOf(
      ctx({ displayMode: "inline", containerDimensions: { maxHeight: 600, maxWidth: 680 } }),
    );
    expect(s.fullHeight).toBe(false);
  });

  it("is full height in a container of a fixed height, and not fullscreen (the side pane, the sidebar view)", () => {
    const s = surfaceOf(
      ctx({ displayMode: "inline", containerDimensions: { height: 800, width: 460 } }),
    );
    expect(s).toEqual({ fullHeight: true, fullscreen: false, toggle: null });
  });

  it("is full height and fullscreen when the host shows the card full screen", () => {
    expect(surfaceOf(ctx({ displayMode: "fullscreen" }))).toMatchObject({
      fullHeight: true,
      fullscreen: true,
    });
  });

  it("offers full screen only when the host lists it", () => {
    expect(
      surfaceOf(ctx({ displayMode: "inline", availableDisplayModes: ["inline"] })).toggle,
    ).toBe(null);
    expect(
      surfaceOf(ctx({ displayMode: "inline", availableDisplayModes: ["inline", "fullscreen"] }))
        .toggle,
    ).toBe("fullscreen");
    expect(surfaceOf(ctx({ availableDisplayModes: ["fullscreen"] })).toggle).toBe("fullscreen");
    // Leaving full screen needs the inline mode to go to.
    expect(
      surfaceOf(ctx({ displayMode: "fullscreen", availableDisplayModes: ["inline", "pip"] }))
        .toggle,
    ).toBe("inline");
    expect(
      surfaceOf(ctx({ displayMode: "fullscreen", availableDisplayModes: ["inline", "fullscreen"] }))
        .toggle,
    ).toBe("inline");
  });
});
