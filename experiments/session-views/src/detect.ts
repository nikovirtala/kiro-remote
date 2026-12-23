/**
 * What one JSON-RPC message says about the client, read from the request body
 * before the SDK sees it. Q-1 asks where a client declares MCP Apps, so this
 * keeps apart the two places the declaration can be: the `_meta` envelope of a
 * 2026-07-28 request, and `initialize` of the 2025 era.
 */

export const UI_EXTENSION = "io.modelcontextprotocol/ui";
export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
export const APP_MIME = "text/html;profile=mcp-app";

// The same keys as CLIENT_CAPABILITIES_META_KEY and the rest in @modelcontextprotocol/server.
const PROTOCOL_VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";
const CLIENT_INFO_KEY = "io.modelcontextprotocol/clientInfo";

export type Era = "2026-07-28" | "2025" | "unknown";
export type ExtensionsFrom = "envelope" | "initialize" | "none";
export type Caller = "view" | "model";

export interface Inspected {
  method: string | undefined;
  tool: string | undefined;
  era: Era;
  clientName: string | undefined;
  clientVersion: string | undefined;
  /** Names of the extensions the client declared in this message. */
  extensions: string[];
  extensionsFrom: ExtensionsFrom;
  /** The client declared MCP Apps with the mime type of a view, in this message. */
  declaresApps: boolean;
  declaresTasks: boolean;
  runId: string | undefined;
  step: string | undefined;
  /** Only for tools/call: the view says so in its arguments, anything else is the model. */
  caller: Caller | undefined;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/** Revisions are dates, so they compare as strings (as packages/mcp does). */
function isModern(version: unknown): boolean {
  return (
    typeof version === "string" && /^\d{4}-\d{2}-\d{2}$/.test(version) && version >= "2026-07-28"
  );
}

function declaresAppsIn(extensions: Record<string, unknown>): boolean {
  const ui = extensions[UI_EXTENSION];
  const mimes = isRecord(ui) ? ui.mimeTypes : undefined;
  return (
    Array.isArray(mimes) && mimes.some((m) => typeof m === "string" && m.toLowerCase() === APP_MIME)
  );
}

/** Inspect one message. A body that is not a request gives `undefined`. */
export function inspectMessage(message: unknown): Inspected | undefined {
  if (!isRecord(message) || typeof message.method !== "string") {
    return undefined;
  }
  const method = message.method;
  const params = isRecord(message.params) ? message.params : {};
  const meta = isRecord(params._meta) ? params._meta : {};

  const modern = isModern(meta[PROTOCOL_VERSION_KEY]);
  const era: Era = modern ? "2026-07-28" : method === "server/discover" ? "unknown" : "2025";

  let capabilities: Record<string, unknown> = {};
  let extensionsFrom: ExtensionsFrom = "none";
  let info: unknown;
  if (modern) {
    if (isRecord(meta[CAPABILITIES_KEY])) {
      capabilities = meta[CAPABILITIES_KEY] as Record<string, unknown>;
      extensionsFrom = "envelope";
    }
    info = meta[CLIENT_INFO_KEY];
  } else if (method === "initialize") {
    if (isRecord(params.capabilities)) {
      capabilities = params.capabilities;
      extensionsFrom = "initialize";
    }
    info = params.clientInfo;
  }
  const extensions = isRecord(capabilities.extensions) ? capabilities.extensions : {};
  const names = Object.keys(extensions);

  const args = method === "tools/call" && isRecord(params.arguments) ? params.arguments : {};
  const runId = str(args.runId);
  const caller: Caller | undefined =
    method === "tools/call"
      ? args.via === "view" && runId !== undefined
        ? "view"
        : "model"
      : undefined;

  return {
    method,
    tool: method === "tools/call" ? str(params.name) : undefined,
    era,
    clientName: isRecord(info) ? str(info.name) : undefined,
    clientVersion: isRecord(info) ? str(info.version) : undefined,
    extensions: names,
    extensionsFrom,
    declaresApps: declaresAppsIn(extensions),
    declaresTasks: Object.hasOwn(extensions, TASKS_EXTENSION),
    runId,
    step: str(args.step),
    caller,
  };
}

/** Every request message in a parsed body (one object, or a batch). */
export function inspectBody(body: unknown): Inspected[] {
  const messages = Array.isArray(body) ? body : [body];
  return messages.flatMap((m) => {
    const inspected = inspectMessage(m);
    return inspected ? [inspected] : [];
  });
}
