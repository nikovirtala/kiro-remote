import { App } from "@modelcontextprotocol/ext-apps";
import { type HostApp, startView, type ToolResult } from "./view.ts";

const app = new App({ name: "session-views-probe", version: "0.0.0" }, {});
const result = new Promise<ToolResult>((resolve) => {
  app.ontoolresult = (r) => resolve(r as unknown as ToolResult);
});
await app.connect();
await startView(app as unknown as HostApp, document, result);
