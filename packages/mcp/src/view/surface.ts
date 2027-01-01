/**
 * Where the card is shown, from what the host says (docs/design/session-view-design-spec.md section
 * 7.3): inline in the conversation, full screen, or in a container of a fixed height such as the
 * side pane and the sidebar view of Antigravity. The card has one layout for all of them; this says
 * only whether it must fill the height it is given, and whether the header offers full screen.
 *
 * It reads `displayMode`, `availableDisplayModes` and `containerDimensions` of the host context
 * of ext-apps 2.2.0 and nothing else. `prefersBorder` is not a field of the
 * host context: it is `_meta.ui.prefersBorder` of the page's resource, which the server sets.
 */

export type Mode = "inline" | "fullscreen" | "pip";

/** The fields of the host's context that decide the surface. The host's own type (main.ts) fits it. */
export interface SurfaceContext {
  displayMode?: Mode | undefined;
  availableDisplayModes?: Mode[] | undefined;
  containerDimensions?:
    | {
        height?: number | undefined;
        maxHeight?: number | undefined;
        width?: number | undefined;
        maxWidth?: number | undefined;
      }
    | undefined;
}

export interface Surface {
  /** The container has a height of its own (full screen, a pane, a sidebar): the log fills it. Inline frames grow with the card. */
  fullHeight: boolean;
  /** The host shows the card full screen now. */
  fullscreen: boolean;
  /** The mode the header's toggle asks for, or null when the host offers no such change and the toggle stays hidden. */
  toggle: Mode | null;
}

/** The surface of a host context. An absent context (a host that sends none) is an inline frame. */
export function surfaceOf(ctx: SurfaceContext | undefined): Surface {
  const fullscreen = ctx?.displayMode === "fullscreen";
  // A fixed `height` is a container that is as high as it is; `maxHeight` is a limit on a frame that grows.
  const fixed = typeof ctx?.containerDimensions?.height === "number";
  const modes = ctx?.availableDisplayModes ?? [];
  const offered = modes.includes("fullscreen") || (fullscreen && modes.includes("inline"));
  return {
    fullHeight: fullscreen || fixed,
    fullscreen,
    toggle: offered ? (fullscreen ? "inline" : "fullscreen") : null,
  };
}
