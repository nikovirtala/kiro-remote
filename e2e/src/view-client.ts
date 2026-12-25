/**
 * A 2026-07-28 client of `<baseUrl>/mcp` for the session view: it lists the tools and the
 * resources, reads the page, and calls one tool, declaring MCP Apps or not as the caller asks.
 *
 * A 2026-07-28 request is self-contained, so each is one POST with the `_meta` envelope, the
 * protocol headers and the caller's bearer (read from the {@link TokenProvider} on every request,
 * never logged). The server lists the view's tools to a client that declares
 * `io.modelcontextprotocol/ui` with the page type, and to no other.
 */
import type { TokenProvider } from "@nikovirtala/kiro-remote-mcp";

const PROTOCOL = "2026-07-28";
const REQUEST_TIMEOUT_MS = 60_000;
const UI_EXTENSION = "io.modelcontextprotocol/ui";
const PAGE_TYPE = "text/html;profile=mcp-app";

type Json = Record<string, unknown>;

export interface ViewPage {
  uri: string;
  mimeType: string;
  text: string;
}

export interface ViewToolResult {
  isError: boolean;
  text: string;
}

export interface ViewSession {
  /** The names `tools/list` gives a client that declares MCP Apps, or one that does not. */
  toolNames(declaresMcpApps: boolean): Promise<string[]>;
  /** The addresses `resources/list` gives a client that declares MCP Apps. */
  resourceUris(): Promise<string[]>;
  /** `resources/read` of `uri`, as a client that declares MCP Apps. */
  readResource(uri: string): Promise<ViewPage>;
  /** `tools/call`, as a client that declares MCP Apps. */
  callTool(name: string, args: Json): Promise<ViewToolResult>;
}

function parseBody(body: string, contentType: string): Json {
  if (contentType.startsWith("text/event-stream")) {
    const data = body
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trimStart())
      .join("");
    return JSON.parse(data) as Json;
  }
  return JSON.parse(body) as Json;
}

/** Open a client on `<baseUrl>/mcp` with the caller's bearer token. */
export function connectView(
  baseUrl: string,
  tokens: TokenProvider,
  fetchImpl: typeof fetch = globalThis.fetch,
): ViewSession {
  let nextId = 0;
  async function request(method: string, params: Json, declares: boolean): Promise<Json> {
    const message = {
      jsonrpc: "2.0",
      id: ++nextId,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL,
          "io.modelcontextprotocol/clientInfo": { name: "kiro-remote-e2e", version: "0.0.0" },
          "io.modelcontextprotocol/clientCapabilities": declares
            ? { extensions: { [UI_EXTENSION]: { mimeTypes: [PAGE_TYPE] } } }
            : {},
        },
      },
    };
    const res = await fetchImpl(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${await tokens.accessToken()}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL,
        "mcp-method": method,
        ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
        ...(typeof params.uri === "string" ? { "mcp-name": params.uri } : {}),
      },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await res.text();
    let json: Json;
    try {
      json = parseBody(text, res.headers.get("content-type") ?? "");
    } catch {
      throw new Error(`POST /mcp ${method} returned HTTP ${res.status}, not JSON-RPC`);
    }
    if (json.error) {
      throw new Error(`POST /mcp ${method} failed: ${JSON.stringify(json.error).slice(0, 200)}`);
    }
    return (json.result ?? {}) as Json;
  }

  return {
    async toolNames(declares) {
      const result = await request("tools/list", {}, declares);
      return ((result.tools ?? []) as Array<{ name: string }>).map((t) => t.name);
    },
    async resourceUris() {
      const result = await request("resources/list", {}, true);
      return ((result.resources ?? []) as Array<{ uri: string }>).map((r) => r.uri);
    },
    async readResource(uri) {
      const result = await request("resources/read", { uri }, true);
      const [first] = (result.contents ?? []) as Array<Partial<ViewPage>>;
      return { uri: first?.uri ?? "", mimeType: first?.mimeType ?? "", text: first?.text ?? "" };
    },
    async callTool(name, args) {
      const result = await request("tools/call", { name, arguments: args }, true);
      const content = Array.isArray(result.content) ? (result.content as Json[]) : [];
      const text = content
        .filter((c) => c.type === "text")
        .map((c) => String(c.text))
        .join("\n");
      return { isError: result.isError === true, text };
    },
  };
}
