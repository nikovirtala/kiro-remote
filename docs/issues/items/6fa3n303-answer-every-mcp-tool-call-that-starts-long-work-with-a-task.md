# Answer every MCP tool call that starts long work with a task

## Goal
A client that declares the Tasks extension (`io.modelcontextprotocol/tasks`) gets the outcome of a launch, of every prompt, of a pull request wait and of a delete as the tool result, without driving `kiro_wait_for_events`, `kiro_get_transcript` or `kiro_list_events` itself.

## Notes
Today only `kiro_send_prompt` with `whenBusy: "queue"` answers with a task ([the Tasks decision](../adr/decisions/wacaw8qk-serve-the-mcp-tasks-extension-from-a-module-backed-by-the.md), `docs/mcp.md`, "Which calls return a task"). A probe on 2026-11-28 confirmed the whole round trip with Claude: a queued `kiro_send_prompt` came back as a task, Claude polled `tasks/get` in the background and received the turn's text as the result. The same client gets no task for `kiro_launch_session` or for the default `steer`, so "tell me when it is done" fails for the two most common calls.

Most of the gap is one design question, when a turn starts to exist, which the first child settles. The rest are per-tool changes on top of it and of a task id that can say what kind of work it follows.

The instant reads and writes (capabilities, models, list and get session, transcript, permissions, change feed, link, unlink, stop waiting) need no task. Neither do the calls that do nothing on a cloud session (`kiro_set_config`, `kiro_answer_permission`, `kiro_adopt_session`) or `kiro_cancel_turn` (`tasks/cancel` covers it, and a cloud session refuses a cancel while its turn runs). `kiro_link_pull_request` is an open-ended subscription, which a task cannot express. Clients without the extension (Kiro, Claude Desktop) keep the results they get today.

## Done when
Every child issue is closed, and `docs/mcp.md` lists each tool that answers with a task, with no tool described as returning "no task yet".
