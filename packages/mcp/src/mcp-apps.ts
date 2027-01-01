/**
 * MCP Apps (the extension `io.modelcontextprotocol/ui`): how a server sees that
 * a client can show a page, and what it adds for such a client.
 *
 * This module knows nothing of sessions or of this server's tools. It holds the
 * constants of the extension, the detection, the metadata a tool carries to
 * name its page, and an extension ({@link McpAppsPage}) that serves one page
 * from memory without listing it. The metadata keys and the mime type are the
 * ones of the specification (https://github.com/modelcontextprotocol/ext-apps),
 * written here so the server needs no dependency on the package that implements
 * the page's side.
 */

import {
  CLIENT_CAPABILITIES_META_KEY,
  type McpServer,
  PROTOCOL_VERSION_META_KEY,
  type ServerContext,
} from "@modelcontextprotocol/server";
import type { McpExtension } from "./extensions.ts";

/** The extension's id, in the client's and the server's `capabilities.extensions`. */
export const MCP_APPS_EXTENSION_ID = "io.modelcontextprotocol/ui";

/** The type of a page a host shows, and the type a client lists in `mimeTypes`. */
export const MCP_APPS_MIME_TYPE = "text/html;profile=mcp-app";

/** The key under which a tool's `_meta` names its page. The flat form is the older one. */
export const MCP_APPS_RESOURCE_URI_KEY = "ui/resourceUri";

/** The first protocol revision whose requests carry the client's capabilities. */
const FIRST_ENVELOPE_REVISION = "2026-07-28";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Whether client capabilities declare MCP Apps: the extension with the page type
 * among its `mimeTypes`. A declaration with other types does not count.
 */
export function declaresMcpApps(capabilities: unknown): boolean {
  if (!isRecord(capabilities) || !isRecord(capabilities.extensions)) {
    return false;
  }
  const declared = capabilities.extensions[MCP_APPS_EXTENSION_ID];
  return (
    isRecord(declared) &&
    Array.isArray(declared.mimeTypes) &&
    declared.mimeTypes.includes(MCP_APPS_MIME_TYPE)
  );
}

/**
 * The client capabilities this request can be answered for, or `undefined` when
 * the server cannot see them.
 *
 * - 2026-07-28: every request carries them in its `_meta` envelope, which the
 *   SDK lifts onto `ctx.mcpReq.envelope`. The SDK lifts the `_meta` of a 2025
 *   request too, whatever it holds, so the envelope's protocol version decides.
 * - 2025 era: only `initialize` carries them, and the server keeps what it
 *   received. Over stdio one server lives as long as the connection, so it has
 *   them. Over `/mcp` each request gets a fresh server that never saw
 *   `initialize`, so there is nothing to read.
 */
export function clientCapabilitiesOf(
  server: Pick<McpServer["server"], "getClientCapabilities">,
  ctx: ServerContext,
): unknown {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const version = envelope?.[PROTOCOL_VERSION_META_KEY];
  if (
    typeof version === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(version) &&
    version >= FIRST_ENVELOPE_REVISION
  ) {
    return envelope?.[CLIENT_CAPABILITIES_META_KEY];
  }
  return server.getClientCapabilities();
}

/** Whether the client of this request declared MCP Apps and the server can see it. */
export function clientDeclaresMcpApps(
  server: Pick<McpServer["server"], "getClientCapabilities">,
  ctx: ServerContext,
): boolean {
  return declaresMcpApps(clientCapabilitiesOf(server, ctx));
}

/** The key under which a tool's `_meta` names the places Antigravity may show its page. A host that does not know it ignores it. */
export const ANTIGRAVITY_UI_KEY = "com.google.antigravity/ui";

/** A place Antigravity shows a tool's page: its side pane (`aux_pane`) or a full-height sidebar view (`global`). */
export interface AntigravityEntrypoint {
  type: "aux_pane" | "global";
  title: string;
  /** For `aux_pane`: the host's floating composer is hidden while the pane shows. */
  hideFloatingComposer?: boolean;
}

/**
 * The `_meta` of a tool that opens the page at `resourceUri`, with the
 * visibility the model and the page get of it. Both the current and the older
 * key name the page, as the specification's own helper writes them.
 */
export function appToolMeta(
  resourceUri: string,
  visibility: readonly ("model" | "app")[] = ["model", "app"],
  entrypoints?: readonly AntigravityEntrypoint[],
): Record<string, unknown> {
  return {
    ui: { resourceUri, visibility: [...visibility] },
    [MCP_APPS_RESOURCE_URI_KEY]: resourceUri,
    ...(entrypoints && entrypoints.length > 0
      ? { [ANTIGRAVITY_UI_KEY]: { entrypoints: entrypoints.map((e) => ({ ...e })) } }
      : {}),
  };
}

/**
 * The `_meta` of a tool that only the page calls: it is hidden from the model and
 * names no page, since the page is named by the tool that opens it and by no other.
 */
export function appOnlyToolMeta(): Record<string, unknown> {
  return { ui: { visibility: ["app"] } };
}

/** What {@link McpAppsPage} serves. */
export interface McpAppsPageOptions {
  /** The page's address, `ui://...`. */
  uri: string;
  /** The page: one HTML document, or what gives it when it is read (not before). */
  html: string | (() => string);
  /** How long a client may reuse a read, and who may share it. */
  cacheHint?: { ttlMs: number; cacheScope: "public" | "private" };
  /**
   * `_meta.ui.prefersBorder` of the page's content item: whether the page asks the host for a
   * visible border and background (`true`), for none (`false`), or leaves it to the host (omitted).
   * It is on the resource only: `McpUiHostContext` of ext-apps 2.2.0 has no such field.
   */
  prefersBorder?: boolean;
}

/**
 * Declares the extension on the server and serves one page at its address.
 *
 * The page is served by `resources/read`, and left out of `resources/list`: the
 * SDK lists everything registered with it, so a handler in front of the list
 * removes the page's entry. The extension is declared in the answers to `initialize`
 * and `server/discover` of a client that declared it, and in no other. Attach it only
 * on a server that offers the view.
 */
export class McpAppsPage implements McpExtension {
  readonly #options: McpAppsPageOptions;

  constructor(options: McpAppsPageOptions) {
    this.#options = options;
  }

  attach(mcp: McpServer): void {
    const { uri, html, cacheHint, prefersBorder } = this.#options;
    mcp.registerResource(
      "mcp-apps-page",
      uri,
      { mimeType: MCP_APPS_MIME_TYPE, ...(cacheHint ? { cacheHint } : {}) },
      async () => ({
        contents: [
          {
            uri,
            mimeType: MCP_APPS_MIME_TYPE,
            text: typeof html === "function" ? html() : html,
            ...(prefersBorder === undefined ? {} : { _meta: { ui: { prefersBorder } } }),
          },
        ],
      }),
    );
    // In front of the SDK's list: it names every registered resource.
    mcp.server.use("resources/list", async (request, ctx, next) => {
      const result = (await next(request, ctx)) as { resources?: Array<{ uri?: unknown }> };
      return Array.isArray(result.resources)
        ? { ...result, resources: result.resources.filter((r) => r.uri !== uri) }
        : result;
    });
    // The extension is declared to a client that declared it, and to no other: what a client
    // that does not use MCP Apps is answered stays what it was (SV-2).
    const declare = <T extends { capabilities?: unknown }>(result: T): T => {
      const capabilities = (isRecord(result.capabilities) ? result.capabilities : {}) as Record<
        string,
        unknown
      >;
      const extensions = isRecord(capabilities.extensions) ? capabilities.extensions : {};
      return {
        ...result,
        capabilities: {
          ...capabilities,
          extensions: { ...extensions, [MCP_APPS_EXTENSION_ID]: {} },
        },
      };
    };
    // `initialize` carries the client's capabilities in its parameters (2025 era), and the
    // server has not recorded them yet while it answers.
    mcp.server.use("initialize", async (request, ctx, next) => {
      const result = (await next(request, ctx)) as { capabilities?: unknown };
      const asked = (request.params as { capabilities?: unknown } | undefined)?.capabilities;
      return declaresMcpApps(asked) ? declare(result) : result;
    });
    // `server/discover` (2026-07-28) carries them in the request's envelope.
    mcp.server.use("server/discover", async (request, ctx, next) => {
      const result = (await next(request, ctx)) as { capabilities?: unknown };
      return clientDeclaresMcpApps(mcp.server, ctx) ? declare(result) : result;
    });
  }
}
