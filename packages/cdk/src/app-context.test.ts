/**
 * What `bin/app.ts` refuses to synthesize without. No setting about Kiro keys is among it: each
 * login enters its own on the connect page (docs/design/kiro-accounts.md, KA-16).
 */

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

test("the app requires these context keys and no other (the kiro-cli version is a file, not a key)", () => {
  const app = fileURLToPath(new URL("../bin/app.ts", import.meta.url));
  const { status, stderr } = spawnSync(process.execPath, [app], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "" },
  });
  expect(status).not.toBe(0);
  expect(/missing required context: ([^.]*)\./.exec(stderr)?.[1]?.split(", ")).toEqual([
    "publicBaseUrl",
    "cognitoDomainPrefix",
    "allowedRepos",
  ]);
}, 30_000);
