# Notice when a session's Kiro sandbox is gone

## Goal
A session whose Kiro cloud sandbox no longer exists stops reporting itself as `idle`, and a prompt to it fails at once with a reason that says the sandbox is gone, instead of failing a turn while loading the remote session.

## Notes
Seen on the deployed stack on 2026-11-29. A session launched the day before (`01M8GQN35P7T…`, its sandbox `aa38d16f…`) still read `idle` in `kiro_get_session` and `kiro_list_sessions`. A `steer` to it was accepted and got a task. Its turn then failed in the bridge with `JsonRpcResponseError: Session 'aa38d16f-…' not found` from `engine.loadRemote` (`prompt` in `packages/bridge/src/lambda-consumer.ts`). `failTurn` ends the session `idle` again, so the next prompt fails the same way.

How long Kiro keeps a cloud sandbox, and whether it says so in advance, is not known here; find out before choosing a fix. Possible directions: a terminal session status (for example `expired`) when `loadRemote` answers not found, set by the bridge, with the queue failing what waits (a new prompt failure reason); or a check that marks such sessions before a prompt is accepted.

Whatever the session reads, the cloud-session cap (`MAX_CLOUD_SESSIONS`) should not count a session whose sandbox is gone.

## Done when
- A prompt to a session whose sandbox is gone ends with a reason that names it, covered by a bridge test with the fake agent answering `session/load` with not found.
- The session no longer reads `idle` after that, and it does not count toward `MAX_CLOUD_SESSIONS` (a core test).
- What waits on its queue fails with a visible reason.
- `docs/mcp.md` and `docs/rest-api.md` say what such a session reads.
