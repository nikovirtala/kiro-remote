// Patches basic-host's source (src/implementation.ts) for the browser tests of the session view,
// called by prepare-basic-host.sh. basic-host declares `updateModelContext` and not `message`,
// and keeps no record that a test can read, so the copy built here:
//
//  - declares `message` too, so that the card offers Discuss in chat (task 2.1);
//  - writes every message and every model context that the card sends to `window.__messages` and
//    `window.__contexts`, as the host received them;
//  - does what a test says before the page loads, with `page.addInitScript`:
//      `window.__hostWithout = ["message", "updateModelContext"]` declares no such capability, and
//      `window.__refuse = ["message", "updateModelContext"]` answers such a request with an error,
//      as a host that asks the person and is told no, and
//      `window.__hold = ["message"]` never answers a message, as a host whose person never decides.
//
// Nothing else changes: a page that sets none of this runs in the host as it was published.
import { readFileSync, writeFileSync } from "node:fs";

const file = process.argv[2];
let src = readFileSync(file, "utf8");

function replace(from, to) {
  if (!src.includes(from)) {
    throw new Error(`basic-host's source has no \`${from}\`: the patch needs updating`);
  }
  src = src.replace(from, to);
}

const w = "(window as any)";
replace(
  "    updateModelContext: { text: {} },\n",
  `    ...(!${w}.__hostWithout?.includes("updateModelContext") && { updateModelContext: { text: {} } }),
    ...(!${w}.__hostWithout?.includes("message") && { message: { text: {} } }),
`,
);
replace(
  '    log.info("Message from MCP App:", params);\n',
  `    log.info("Message from MCP App:", params);
    (${w}.__messages ||= []).push(params);
    if (${w}.__refuse?.includes("message")) throw new Error("refused");
    if (${w}.__hold?.includes("message")) await new Promise(() => undefined);
`,
);
replace(
  '    log.info("Model context update from MCP App:", params);\n',
  `    log.info("Model context update from MCP App:", params);
    (${w}.__contexts ||= []).push(params);
    if (${w}.__refuse?.includes("updateModelContext")) throw new Error("refused");
`,
);
writeFileSync(file, src);
