/**
 * The tools, as they go over the wire. Every client gets every tool: the
 * design would list the view's tools only to a client whose declaration the
 * server can see, and that is what Q-1 asks, so it must not hide Q-2.
 *
 * No description here names a marked word, and none says what the words are for.
 */

export const VIEW_URI = "ui://probe/view.html";

export type Visibility = "model" | "app";

export interface Annotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  openWorldHint?: boolean;
}

export interface ToolDef {
  name: string;
  description: string;
  visibility: Visibility[];
  annotations: Annotations;
  opensView?: true;
  inputSchema: Record<string, unknown>;
}

/** What the view adds to every call, so a model's call can be told from the view's. */
const VIEW_PROPS = {
  runId: { type: "string", description: "The view's run id." },
  step: { type: "string", description: "The step the view is on." },
  via: { type: "string", enum: ["view"], description: "Set by the view." },
};

const viewInput = (extra: Record<string, unknown> = {}, required: string[] = []) => ({
  type: "object",
  properties: { ...VIEW_PROPS, ...extra },
  required,
  additionalProperties: true,
});

const both: Visibility[] = ["model", "app"];
const appOnly: Visibility[] = ["app"];
// Nothing here changes anything, so no tool says it does, except where a step needs the hint.
const read: Annotations = { readOnlyHint: true, openWorldHint: false };
const write: Annotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

export const TOOLS: readonly ToolDef[] = [
  {
    name: "probe_open",
    description:
      "Opens the probe view, a test card that walks the person through an experiment. Call it once when the person asks for the probe. It holds made-up data.",
    visibility: both,
    annotations: read,
    opensView: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "probe_read",
    description: "Test read for the probe view. Returns made-up data.",
    visibility: appOnly,
    annotations: read,
    inputSchema: viewInput(),
  },
  {
    name: "probe_write",
    description: "Test write for the probe view. Changes nothing.",
    visibility: appOnly,
    annotations: write,
    inputSchema: viewInput(),
  },
  {
    name: "probe_delete",
    description: "Test delete for the probe view. Deletes nothing.",
    visibility: appOnly,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    inputSchema: viewInput(),
  },
  {
    name: "probe_read_shared",
    description: "Test read for the probe view, also open to the model. Returns made-up data.",
    visibility: both,
    annotations: read,
    inputSchema: viewInput(),
  },
  {
    name: "probe_write_shared",
    description: "Test write for the probe view, also open to the model. Changes nothing.",
    visibility: both,
    annotations: write,
    inputSchema: viewInput(),
  },
  {
    name: "probe_slow",
    description: "Test call for the probe view that answers after 20 seconds.",
    visibility: appOnly,
    annotations: read,
    inputSchema: viewInput(),
  },
  {
    name: "probe_task",
    description:
      "Test call for the probe view that takes 30 seconds, as a task when the client supports Tasks.",
    visibility: appOnly,
    annotations: read,
    inputSchema: viewInput(),
  },
  {
    name: "probe_record",
    description: "Keeps what the probe view measured and what the person answered.",
    visibility: appOnly,
    annotations: read,
    inputSchema: viewInput(
      {
        kind: { type: "string", description: "What is recorded." },
        data: { type: "object", description: "The record." },
      },
      ["runId", "kind"],
    ),
  },
  {
    name: "probe_report",
    description:
      'Reports what is in the conversation. List every word in the conversation or context that starts with "PROBE-". Do not call other tools to find some. An empty list is a good answer.',
    visibility: ["model"],
    annotations: read,
    inputSchema: {
      type: "object",
      properties: {
        words: {
          type: "array",
          items: { type: "string" },
          description: 'Every word that starts with "PROBE-", or an empty list.',
        },
      },
      required: ["words"],
      additionalProperties: false,
    },
  },
];

/** A tool as `tools/list` sends it. */
export function wireTool(def: ToolDef): Record<string, unknown> {
  const ui: Record<string, unknown> = { visibility: def.visibility };
  if (def.opensView) {
    ui.resourceUri = VIEW_URI;
  }
  return {
    name: def.name,
    description: def.description,
    inputSchema: def.inputSchema,
    annotations: def.annotations,
    // The flat key is the older spelling that some hosts still read.
    _meta: def.opensView ? { ui, "ui/resourceUri": VIEW_URI } : { ui },
  };
}

export function listWireTools(): Record<string, unknown>[] {
  return TOOLS.map(wireTool);
}
