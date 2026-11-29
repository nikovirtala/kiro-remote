import { HttpClientError } from "@nikovirtala/kiro-remote-mcp";
import { describe, expect, it } from "vitest";
import { Report } from "./report.ts";
import { REASON_NO_GITHUB, runSteps } from "./runner.ts";
import {
  checkWakePrompt,
  expectNoWake,
  GH_QUOTE_BEGIN,
  GITHUB_STEPS,
  githubWakes,
  STEPS,
  untrustedExpected,
} from "./steps.ts";

describe("githubWakes", () => {
  const wake = (seq: number, turnId: string, source: string, deliveryIds: unknown) => ({
    seq,
    turnId,
    type: "session.info",
    ts: "2026-02-01T10:00:00.000Z",
    payload: { payload: { trigger: { source, deliveryIds } } },
  });

  it("finds turns whose trigger source is github, with their delivery ids", () => {
    expect(
      githubWakes([
        wake(1, "t-user", "user", []),
        wake(2, "t-gh", "github", ["d1", "d2"]),
        { seq: 3, turnId: "t-x", type: "message.chunk", payload: {} },
        wake(4, "t-gh2", "github", "nope"),
      ]),
    ).toEqual([
      { seq: 2, turnId: "t-gh", deliveryIds: ["d1", "d2"], ts: "2026-02-01T10:00:00.000Z" },
      { seq: 4, turnId: "t-gh2", deliveryIds: [], ts: "2026-02-01T10:00:00.000Z" },
    ]);
  });
});

describe("expectNoWake", () => {
  const ghWake = {
    seq: 9,
    turnId: "t-self",
    type: "session.info",
    ts: "2026-02-01T10:00:00.000Z",
    payload: { payload: { trigger: { source: "github", deliveryIds: ["d-comment"] } } },
  };
  function ctxWith(pages: unknown[][]) {
    let clock = 0;
    let calls = 0;
    const ctx = {
      deps: {
        now: () => clock,
        sleep: async (ms: number) => {
          clock += ms;
        },
      },
      state: {
        created: new Set<string>(),
        rest: {
          getEvents: async () => ({ events: pages[Math.min(calls++, pages.length - 1)] }),
        },
      },
    };
    return { ctx: ctx as never, calls: () => calls };
  }

  it("passes when no GitHub wake starts within the quiet period, polling until it ends", async () => {
    const { ctx, calls } = ctxWith([[{ seq: 5, turnId: "t1", type: "message.chunk" }]]);
    await expect(expectNoWake(ctx, { id: "S", cursor: 4 }, 20_000, "x")).resolves.toBeUndefined();
    expect(calls()).toBe(5); // t = 0, 5, 10, 15, 20 s
  });

  it("names auto-close as the likely cause when the session is gone (404)", async () => {
    const ctx = {
      deps: { now: () => 0, sleep: async () => {} },
      state: {
        created: new Set<string>(),
        rest: {
          getEvents: async () => {
            throw new HttpClientError(404, "{}");
          },
        },
      },
    };
    await expect(
      expectNoWake(ctx as never, { id: "S", cursor: 4 }, 45_000, "the merge wake turn settled"),
    ).rejects.toThrow(
      /session was deleted after the merge wake turn settled; .*set KIRO_API_E2E_GITHUB_AUTOCLOSE=1/,
    );
  });

  it("fails on a GitHub wake the harness did not cause, naming the turn and delivery", async () => {
    const { ctx } = ctxWith([[], [ghWake]]);
    await expect(
      expectNoWake(ctx, { id: "S", cursor: 4 }, 45_000, "the review wake turn settled"),
    ).rejects.toThrow(
      /unexpected GitHub wake turn t-self \(deliveries: d-comment\) within 45 s after the review wake turn settled/,
    );
  });
});

describe("gh-chain-first-pr", () => {
  const step = GITHUB_STEPS.find((s) => s.id === "gh-chain-first-pr");
  const pull = (number: number, created: string) => ({
    number,
    state: "open",
    created_at: created,
    merged_at: null,
    head: { ref: `branch-${number}`, sha: "a".repeat(40) },
    base: { ref: "main" },
  });
  function ctxWith(pulls: unknown[]) {
    const launchedAt = Date.parse("2026-02-01T10:00:00Z");
    const ghCalls: string[][] = [];
    const ctx = {
      deps: {
        now: () => launchedAt,
        sleep: async () => {},
        gh: async (args: string[]) => {
          ghCalls.push(args);
          return JSON.stringify(pulls);
        },
      },
      state: {
        created: new Set<string>(),
        ghChain: { session: { id: "S", cursor: 3 }, launchedAt, prs: [] as unknown[] },
        rest: {
          getSession: async () => ({
            links: [{ pr: "o/r#5", repo: "o/r", linkedBy: "harvest", prState: "open" }],
          }),
        },
      },
    };
    return { ctx, ghCalls };
  }

  it("passes when only the linked PR was opened since launch, and records it", async () => {
    const { ctx } = ctxWith([
      pull(5, "2026-02-01T10:00:30Z"),
      pull(4, "2026-02-01T09:00:00Z"), // an older run's PR
    ]);
    await expect(step?.run(ctx as never)).resolves.toEqual({ firstPr: 5, linkedBy: "harvest" });
    expect(ctx.state.ghChain.prs).toEqual([{ repo: "o/r", number: 5, headRef: "branch-5" }]);
  });

  it("fails when the agent opened the second PR before the first was merged", async () => {
    const { ctx } = ctxWith([pull(6, "2026-02-01T10:01:00Z"), pull(5, "2026-02-01T10:00:30Z")]);
    await expect(step?.run(ctx as never)).rejects.toThrow(
      /expected only the linked PR #5 to exist after the first turn, found: #6, #5/,
    );
  });
});

describe("gh-conflict-prs", () => {
  const step = GITHUB_STEPS.find((s) => s.id === "gh-conflict-prs");
  const pull = (n: number, mergeable: boolean | null) =>
    JSON.stringify({
      number: n,
      state: "open",
      created_at: "2026-02-01T10:00:00Z",
      merged_at: null,
      mergeable,
      mergeable_state: mergeable ? "clean" : "dirty",
      head: { ref: `b${n}`, sha: String(n).repeat(40) },
      base: { ref: "main" },
    });
  function ctxWith(ghResponses: string[]) {
    return {
      deps: {
        now: () => 0,
        sleep: async () => {},
        gh: async () => ghResponses.shift() ?? "{}",
      },
      state: {
        created: new Set<string>(),
        ghConflict: { session: { id: "S", cursor: 0 }, launchedAt: 0, prs: [] as unknown[] },
        rest: {
          getSession: async () => ({
            links: [
              { pr: "o/r#5", repo: "o/r", linkedBy: "harvest", prState: "open" },
              { pr: "o/r#6", repo: "o/r", linkedBy: "harvest", prState: "open" },
            ],
          }),
        },
      },
    } as never;
  }

  it("records both PRs, lowest number first, when each merges cleanly", async () => {
    const ctx = ctxWith([
      JSON.stringify([JSON.parse(pull(6, true)), JSON.parse(pull(5, true))]),
      pull(5, true),
      pull(5, true),
      pull(6, true),
      pull(6, true),
    ]);
    const out = await step?.run(ctx);
    expect(out).toMatchObject({ first: 5, second: 6, base: "main" });
  });

  it("fails when a PR already conflicts before any merge (the scenario would prove nothing)", async () => {
    const ctx = ctxWith([
      JSON.stringify([JSON.parse(pull(6, true)), JSON.parse(pull(5, false))]),
      pull(5, false),
      pull(5, false),
    ]);
    await expect(step?.run(ctx)).rejects.toThrow(/must be open and mergeable/);
  });
});

describe("gh-conflict-wake", () => {
  const step = GITHUB_STEPS.find((s) => s.id === "gh-conflict-wake");
  const MERGE_SHA = "m".repeat(40);
  const NEW_HEAD = "n".repeat(40);
  const prompts: Record<string, string> = {
    "t-merge":
      "[GitHub webhook] This turn was started by GitHub, not by the user: pull_request.closed (merged) on o/r#5 (delivery d-merge).\nPR #5 was merged into `main`.",
    "t-conflict":
      "[GitHub webhook] This turn was started by GitHub, not by the user: mergeability check after the base branch moved on o/r#6 (delivery d-merge).\nPR #6 no longer merges into `main`: it conflicts with `main` at `abc` (after #5 was merged).",
  };
  /** The merge wake at 10 s, the conflict wake at 150 s; both carry the merge's delivery. */
  function ctxWith(conflictDeliveries: string[], seenBefore: string[] = []) {
    let clock = 0;
    const at = (s: number) => new Date(s * 1000).toISOString();
    const timeline = [
      { visibleAt: 10_000, seq: 11, turnId: "t-merge", deliveryIds: ["d-merge"], ts: at(10) },
      {
        visibleAt: 150_000,
        seq: 13,
        turnId: "t-conflict",
        deliveryIds: conflictDeliveries,
        ts: at(150),
      },
    ];
    const visible = () =>
      timeline
        .filter((w) => clock >= w.visibleAt)
        .flatMap((w) => [
          {
            seq: w.seq,
            turnId: w.turnId,
            type: "session.info",
            ts: w.ts,
            payload: { payload: { trigger: { source: "github", deliveryIds: w.deliveryIds } } },
          },
          { seq: w.seq + 1, turnId: w.turnId, type: "turn.completed", ts: w.ts, payload: {} },
        ]);
    const gh = async (args: string[]) => {
      const path = args.find((a) => a.startsWith("repos/")) ?? "";
      if (path.endsWith("/merge")) return JSON.stringify({ merged: true, sha: MERGE_SHA });
      if (path.includes("/compare/")) return JSON.stringify({ behind_by: 0 });
      return JSON.stringify({ mergeable: true, mergeable_state: "clean", head: { sha: NEW_HEAD } });
    };
    const ctx = {
      baseUrl: "https://kr.test",
      deps: {
        now: () => clock,
        sleep: async (ms: number) => {
          clock += ms;
        },
        turnTimeoutMs: 60_000,
        gh,
        fetch: async (url: string) => {
          const turnId = decodeURIComponent(url.split("/").pop() ?? "");
          return new Response(JSON.stringify({ prompt: prompts[turnId] }), { status: 200 });
        },
      },
      state: {
        created: new Set<string>(),
        tokens: { accessToken: async () => "tok" },
        ghWakeDeliveries: seenBefore,
        ghConflict: {
          session: { id: "S", cursor: 10 },
          launchedAt: 0,
          prs: [
            { repo: "o/r", number: 5, headRef: "b5", headSha: "5".repeat(40), base: "main" },
            { repo: "o/r", number: 6, headRef: "b6", headSha: "6".repeat(40), base: "main" },
          ],
        },
        rest: {
          getEvents: async (_p: unknown, _id: string, q: { after: number; types?: string[] }) => {
            const evs = visible().filter(
              (e) => e.seq > q.after && (!q.types || q.types.includes(e.type)),
            );
            return {
              events: evs,
              nextCursor: evs.length > 0 ? evs[evs.length - 1].seq : q.after,
              turnStatus: "idle",
            };
          },
        },
      },
    };
    return ctx as never;
  }

  it("accepts the conflict wake carrying the merge's delivery again (seen live)", async () => {
    await expect(step?.run(ctxWith(["d-merge"]))).resolves.toMatchObject({
      first: 5,
      second: 6,
      mergeWakeTurnId: "t-merge",
      conflictWakeTurnId: "t-conflict",
    });
  });

  it("still rejects a conflict wake that re-uses a delivery from an earlier step", async () => {
    await expect(step?.run(ctxWith(["d-merge", "d-old"], ["d-old"]))).rejects.toThrow(
      /wake turn t-conflict has no new GitHub delivery \(deliveries: d-merge, d-old\)/,
    );
  });
});

describe("gh-checks-wake", () => {
  const step = GITHUB_STEPS.find((s) => s.id === "gh-checks-wake");
  /** The GitHub Actions suite with this conclusion (null = still running), plus other apps' suites. */
  const suites = (actions: string | null, others: Array<[string, string | null]> = []) =>
    JSON.stringify({
      check_suites: [["github-actions", actions] as [string, string | null], ...others].map(
        ([slug, c]) => ({
          app: { slug },
          status: c === null ? "queued" : "completed",
          conclusion: c,
        }),
      ),
    });
  function ctxWith(ghResponses: string[]) {
    let clock = 0;
    const ctx = {
      deps: {
        now: () => clock,
        sleep: async (ms: number) => {
          clock += ms;
        },
        gh: async () => ghResponses.shift() ?? ghResponses[ghResponses.length - 1] ?? "{}",
      },
      state: {
        created: new Set<string>(),
        ghChecks: { session: { id: "S", cursor: 0 } },
        rest: {
          getSession: async () => ({
            links: [{ pr: "o/r#8", repo: "o/r", linkedBy: "harvest", prState: "open" }],
          }),
          getEvents: async () => ({ events: [] }),
        },
      },
    };
    return ctx as never;
  }
  const PULL = JSON.stringify({
    number: 8,
    state: "open",
    created_at: "2026-02-01T10:00:00Z",
    merged_at: null,
    head: { ref: "b", sha: "c".repeat(40) },
    base: { ref: "main" },
  });

  it("fails loudly when the PR's checks complete without failing", async () => {
    // The repo's workflow did not fail the marker PR: a wake would prove nothing.
    await expect(step?.run(ctxWith([PULL, suites("success")]))).rejects.toThrow(
      /checks completed without failing \(success\); the repo's "e2e check" workflow must fail a PR carrying the marker/,
    );
  });

  it("waits for the Actions suite before looking for the wake", async () => {
    // Checks still running, then a failure: the step gets past the check gate
    // and then times out waiting for the wake turn (no events in this fake).
    await expect(step?.run(ctxWith([PULL, suites(null), suites("failure")]))).rejects.toThrow(
      /the GitHub wake turn did not happen within \d+ s/,
    );
  });

  it("ignores other apps' suites, queued or successful (seen live: mergify, claude, kiro-agent)", async () => {
    const others: Array<[string, string | null]> = [
      ["mergify", null],
      ["claude", "success"],
      ["kiro-agent", null],
    ];
    // An unrelated success while Actions still runs is not a "passed without failing".
    await expect(
      step?.run(ctxWith([PULL, suites(null, others), suites("failure", others)])),
    ).rejects.toThrow(/the GitHub wake turn did not happen within \d+ s/);
    // And Actions passing is still caught, whatever the others do.
    await expect(step?.run(ctxWith([PULL, suites("success", others)]))).rejects.toThrow(
      /GitHub Actions checks completed without failing \(success\)/,
    );
  });
});

describe("checkWakePrompt", () => {
  const header =
    "[GitHub webhook] This turn was started by GitHub, not by the user: issue_comment.created on o/r#3 (delivery d1).";
  const fact = "@me commented on PR #3.";
  const text = "E2E X comment canary";
  const trustedPrompt = [
    header,
    fact,
    "Quoted below is text written by @me, a trusted login. ...",
    GH_QUOTE_BEGIN,
    "[comment]",
    text,
    "<<<END GITHUB QUOTE>>>",
  ].join("\n");
  const untrustedPrompt = [header, fact].join("\n");
  const args = { header: "issue_comment.created", fact, text };

  it("trusted: requires the text inside a quote block", () => {
    expect(checkWakePrompt(trustedPrompt, { ...args, untrusted: false })).toEqual({ quoted: true });
    expect(() => checkWakePrompt(untrustedPrompt, { ...args, untrusted: false })).toThrow(
      /trusted login's text was not quoted/,
    );
  });

  it("untrusted: requires the fact only, with no quote block and none of the text", () => {
    expect(checkWakePrompt(untrustedPrompt, { ...args, untrusted: true })).toEqual({
      quoted: false,
    });
    expect(() => checkWakePrompt(trustedPrompt, { ...args, untrusted: true })).toThrow(
      /untrusted login's text reached the wake prompt \(quote block: true, text: true\)/,
    );
    // Text leaking without the markers is caught too.
    expect(() =>
      checkWakePrompt(`${untrustedPrompt}\n${text}`, { ...args, untrusted: true }),
    ).toThrow(/quote block: false, text: true/);
  });

  it("rejects a prompt for another event, or without the fact", () => {
    expect(() =>
      checkWakePrompt(untrustedPrompt, { ...args, header: "pull_request_review", untrusted: true }),
    ).toThrow(/header is not for pull_request_review/);
    expect(() => checkWakePrompt(header, { ...args, untrusted: true })).toThrow(
      /does not state "@me commented on PR #3."/,
    );
  });

  it("the untrusted switch is KIRO_API_E2E_GITHUB_UNTRUSTED=1 only", () => {
    expect(untrustedExpected({ KIRO_API_E2E_GITHUB_UNTRUSTED: "1" })).toBe(true);
    expect(untrustedExpected({ KIRO_API_E2E_GITHUB_UNTRUSTED: "true" })).toBe(false);
    expect(untrustedExpected({})).toBe(false);
  });
});

describe("the GitHub scenario is opt-in", () => {
  it("is separate from the default steps and every step requires the github flag", () => {
    expect(STEPS.some((s) => GITHUB_STEPS.includes(s))).toBe(false);
    expect(GITHUB_STEPS.map((s) => s.id)).toEqual([
      "gh-launch",
      "gh-link",
      "gh-review-wake",
      "gh-comment-wake",
      "gh-merge-wake",
      "gh-wait-task",
      "gh-cleanup",
      "gh-chain-launch",
      "gh-chain-first-pr",
      "gh-chain-merge-first",
      "gh-chain-merge-second",
      "gh-chain-cleanup",
      "gh-checks-launch",
      "gh-checks-wake",
      "gh-close-wake",
      "gh-checks-cleanup",
      "gh-conflict-launch",
      "gh-conflict-prs",
      "gh-conflict-wake",
      "gh-conflict-cleanup",
    ]);
    expect(GITHUB_STEPS.every((s) => s.requires.includes("github"))).toBe(true);
  });

  it("is skipped with a reason when KIRO_API_E2E_GITHUB is not set", async () => {
    const report = new Report(
      { kiroRemoteUrl: "https://x", e2eRepoPresent: true },
      { literalSecrets: [] },
    );
    await runSteps(GITHUB_STEPS, {} as never, report, {
      hasBaseUrl: true,
      hasRepo: true,
      now: () => 0,
      progress: () => {},
    });
    const out = report.build();
    expect(out.steps.map((s) => s.status)).toEqual(GITHUB_STEPS.map(() => "skipped"));
    expect(out.steps[0].reason).toBe(REASON_NO_GITHUB);
  });
});

describe("gh-wait-task", () => {
  const PR = { repo: "Octo/Repo", number: 7, headRef: "agent/x", linkedBy: "trailer" };
  function ctxWith(
    settle: () => Promise<unknown>,
    opts: { kind?: "task" | "immediate"; text?: string } = {},
  ) {
    const calls: string[] = [];
    const ctx = {
      baseUrl: "https://kiro.example.com",
      signal: undefined,
      deps: {
        now: () => 0,
        turnTimeoutMs: 1000,
        connectTasks: () => ({
          callTool: async (name: string, args: Record<string, unknown>) => {
            calls.push(`${name} ${String(args.pr)}`);
            return { kind: opts.kind ?? "task", taskId: "t", settle };
          },
          close: async () => {},
        }),
      },
      state: {
        created: new Set<string>(),
        tokens: { accessToken: async () => "tok" },
        ghSession: { id: "S1", cursor: 10 },
        ghPr: PR,
        mcp: {
          callTool: async () => ({
            isError: false,
            structured: { turns: [{ turnId: "wake-1", text: opts.text ?? "Rebased." }] },
            text: "",
          }),
        },
      },
    };
    return { ctx: ctx as never, calls };
  }
  const step = GITHUB_STEPS.find((s) => s.id === "gh-wait-task");
  const done = {
    status: "completed",
    text: "Rebased.",
    structured: {
      sessionId: "S1",
      pr: "octo/repo#7",
      outcome: "merged",
      turnId: "wake-1",
      text: "Rebased.",
    },
  };

  it("runs after gh-merge-wake and before gh-cleanup", () => {
    expect(step?.needs).toEqual(["gh-merge-wake"]);
    const ids = GITHUB_STEPS.map((s) => s.id);
    expect(ids.indexOf("gh-wait-task")).toBe(ids.indexOf("gh-merge-wake") + 1);
  });

  it("passes when the wait task completes with outcome merged and the wake turn's text", async () => {
    const { ctx, calls } = ctxWith(async () => done);
    await expect(step?.run(ctx)).resolves.toMatchObject({ checked: true, wakeTurnId: "wake-1" });
    expect(calls).toEqual(["kiro_wait_for_pull_request Octo/Repo#7"]);
  });

  it("fails when the server returns no task", async () => {
    const { ctx } = ctxWith(async () => done, { kind: "immediate" });
    await expect(step?.run(ctx)).rejects.toThrow("did not return a task");
  });

  it("fails when the wait task fails", async () => {
    const { ctx } = ctxWith(async () => ({
      status: "failed",
      text: "",
      error: "the wake was dropped",
    }));
    await expect(step?.run(ctx)).rejects.toThrow(
      "the wait task ended failed: the wake was dropped",
    );
  });

  it("fails when the outcome is not merged, or the text is not the transcript's", async () => {
    const closed = ctxWith(async () => ({
      ...done,
      structured: { ...done.structured, outcome: "closed" },
    }));
    await expect(step?.run(closed.ctx)).rejects.toThrow("not merged");
    const other = ctxWith(async () => done, { text: "something else" });
    await expect(step?.run(other.ctx)).rejects.toThrow("kiro_get_transcript");
  });
});
