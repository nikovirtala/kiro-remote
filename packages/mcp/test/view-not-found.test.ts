/**
 * The page names the session from the server's "not found" when a host hands it the result of the
 * call that opened it and not the arguments (view/wire.ts, `openingOf`). The texts here are the
 * real service's, in process and over REST, for each case its owner or a stranger is told.
 */

import { describe, expect, it } from "vitest";
import { openingOf } from "../src/view/wire.ts";
import { buildWorld, login, restClientFor } from "./view-world.ts";

describe("the page takes the session's id from every 'not found' that the server makes", () => {
  it("deleted outside kiro-remote, a delete Kiro never confirmed, deleted, another login's and missing", async () => {
    const w = buildWorld();
    w.session("S7", { status: "deleted", deletedReason: "external" });
    w.session("S8", { status: "deleted", deletedReason: "unconfirmed" });
    w.session("S9", { status: "deleted" });
    w.session("S10", { createdBy: "user-2" });
    const who = login();
    const texts: Array<[string, string]> = [];
    for (const client of [w.client, restClientFor(w, who)]) {
      for (const id of ["S7", "S8", "S9", "S10", "nobody"]) {
        texts.push([
          id,
          await client.getSession(who, id).then(
            () => "",
            (err: Error) => err.message,
          ),
        ]);
      }
    }
    // The reasons that only the owner is told are among them, in process and over REST.
    expect(texts.map(([, t]) => t)).toEqual(
      expect.arrayContaining([
        "session not found: S7 (deleted outside kiro-remote)",
        expect.stringMatching(
          /^REST API error 404: session not found: S8 \(its delete was not confirmed/,
        ),
      ]),
    );
    for (const [id, text] of texts) {
      expect(
        openingOf(undefined, { isError: true, content: [{ type: "text", text }] }),
        text,
      ).toEqual({ sessionId: id });
    }
  });
});
