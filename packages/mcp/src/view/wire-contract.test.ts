/**
 * The page's own copy of the contract (view/wire.ts) held against the server's `ViewActivity`
 * (packages/core, `readActivity`), at compile time and exactly, optional fields included:
 * `pnpm build` runs `tsc` over this file, and a difference between the two stops it. A field
 * that one side renames or makes optional fails it, which assignability in both directions
 * would not. The page imports nothing
 * from the server's packages, so this is the one place where the two copies meet. Design
 * section 5.3 is the contract both are built to. The decoder is run over real answers in
 * test/view-activity.test.ts.
 */

import type {
  ViewActivity as ServerActivity,
  ViewQueued as ServerQueued,
  ViewSaid as ServerSaid,
  ViewStep as ServerStep,
  ViewTurn as ServerTurn,
} from "@nikovirtala/kiro-remote-core";
import { expect, it } from "vitest";
import type { ViewActivity as PageActivity, Queued, Said, Step, Turn } from "./wire.ts";

/**
 * `true` when the two types are the same, optional fields included. Assignability in both
 * directions would not be enough: it lets a field that is optional on one side only go unnoticed.
 */
type Same<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const agree = <T extends true>(_: T): void => undefined;

agree<Same<PageActivity, ServerActivity>>(true);
agree<Same<Step, ServerStep>>(true);
agree<Same<Said, ServerSaid>>(true);
agree<Same<Turn, ServerTurn>>(true);
agree<Same<Queued, ServerQueued>>(true);

// The comparison sees what assignability does not: a field that one side renamed or made optional.
type NotSame<A, B> = Same<A, B> extends true ? false : true;
type RenamedCut = Omit<ServerSaid, "cut"> & { cutOff?: true };
type RequiredCut = Omit<ServerSaid, "cut"> & { cut: true };
type OnlyOneOptional = Omit<ServerStep, "command"> & { command: string };
agree<NotSame<Said, RenamedCut>>(true);
agree<NotSame<Said, RequiredCut>>(true);
agree<NotSame<Step, OnlyOneOptional>>(true);
// Assignability alone passes the first of these, which is why it is not used.
agree<[RenamedCut] extends [Said] ? ([Said] extends [RenamedCut] ? true : false) : false>(true);

it("holds the page's copy of the contract against the server's, in both directions", () => {
  // The assertions above are types: tsc fails on a difference. This only says that the file ran.
  expect(true).toBe(true);
});
