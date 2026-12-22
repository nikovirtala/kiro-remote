# Wait for a slot when Kiro refuses a launch for its session limit

## Goal
A launch that Kiro refuses because the account is at its session limit waits and starts when a slot frees up, and the caller can see that it is waiting. Today it ends as a `failed` session, with the reason only in the bridge log, and has to be launched again by hand.

## Notes
**Seen on the deployed stack on 2026-12-06.** Two launches (`01M96BHWCJYWXFPKMMD0QX1C73`, `01M96BJS1JK2JTEJG7TQDTWHQR`) went from `provisioning` to `failed` in about 10 seconds, with no `kiroSessionId`. Kiro showed the cause: "Maximum number of active sessions. You have reached the maximum number of active sessions. Existing sessions are released automatically when idle. You can try again shortly." The launch went through once a slot had been freed.

**kiro-remote cannot count the slots itself.** It listed 6 open sessions at the time, 5 of them idle, so `MAX_CLOUD_SESSIONS` (10) let the launches through. Sessions started in Kiro Web, the IDE or the CLI may take slots too, and Kiro releases idle ones on its own schedule. Kiro's answer is the only reliable signal, so the guard in `launchSession` stays a first check and does not replace this.

**Where it happens.** `launch` in `packages/bridge/src/lambda-consumer.ts` catches every error of `initialize` and `session/new` the same way: `provision_failed`, `CloudLaunchFailed`, and a settle with `session_failed`, which fails the queued first prompt.

**To find out first:** what the engine answers over ACP at the limit (code, message, data). The text above is not proof of the JSON-RPC error. `cloud_launch_failed` in the bridge log of 2026-12-06 around 18:58 UTC should hold it. Match it as narrowly as `isKiroSessionNotFound` does, so no other failure is retried as a full account.

**Directions:**
- Keep the session `provisioning` with a visible reason (`session_limit`), and put the launch back with a delay. The first prompt already has a `QPROMPT#` row (ADR j1mv4n4a), so nothing is lost while it waits. A claim older than `QUEUED_PROMPT_CLAIM_STALE_MS` (30 minutes) is taken back today, so a waiting launch must not look stale.
- A FIFO queue has no per-message delay, so the retry needs another way to wait: a drain when a session is deleted or settles, plus a slow scheduled retry for slots freed outside kiro-remote.
- Decide how long a launch may wait before it fails, and in what order waiting launches start.
- The same answer may come when a prompt resumes an idle session that Kiro has released. Check whether `session/prompt` can fail this way, and treat it the same.

## Done when
- A bridge test with the fake agent refusing `session/new` with the recorded limit error: the session stays `provisioning`, says it waits for a slot, and starts when a later try succeeds, with the same session id and first turn id.
- Any other `session/new` error still fails the session at once.
- A launch that waits longer than the chosen limit fails with a reason that names the session limit, on the session, on the `turn.failed` event and in the task a Tasks client follows.
- Deleting a waiting session cancels its launch.
- `kiro_get_session` and `GET /v1/sessions/{id}` show the waiting reason, and `docs/mcp.md`, `docs/rest-api.md` and the `kiro-remote-sessions` skill say what it means.
