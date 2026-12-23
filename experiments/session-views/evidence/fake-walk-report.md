
=== wide (1100x800) ===

# Claude app probe report

Started 2026-12-23T19:34:09.360Z. One column per run.

- **Not measured**: the step was skipped or not reached. It is not a guess.
- **seen**: the model reported the word. **not reported**: it did not. The list is the model's own account, so "not reported" does not prove that the host did not send it.

## Q-1: does Claude declare MCP Apps where tools/list can see it?

| | Run 1: web |
| --- | --- |
| Protocol era (of the opening call) | 2026-07-28 |
| Client | fake-host 0 |
| Extensions on initialize | not seen |
| Extensions on server/discover | not seen |
| Extensions on tools/list | not seen |
| The host showed the view | yes |
| The design's rule (list the view's tools only when the server sees the declaration) would have shown the view | Unknown: no tools/list seen from this client |

## Q-2: what does Claude do with the view's calls?

| | Run 1: web |
| --- | --- |
| Host (ui/initialize) | fake-host 0 |
| Platform | web |
| User agent (ui/initialize) | fake-host/0 |
| User agent (the server's request) | Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/151.0.7922.10 Safari/537.36 |
| Display modes | inline, fullscreen |
| Host capabilities | serverTools, updateModelContext, message, persistedState |
| Host offers saved state for views | yes |
| **Approvals** |  |
| probe_read, probe_read_shared: did Claude ask? | no |
| probe_write: did Claude ask first? | once, and it offered to remember |
| probe_delete: did Claude ask first? | every time |
| probe_write_shared: did Claude ask first? | no |
| Calls the host refused | none |
| Longest approval that still worked | 0 s (the call still worked) |
| **What reaches the model** (the model's own account) |  |
| Calls by the model to probe_report | 1 |
| probe_open: structuredContent | not reported |
| probe_open: text content | seen |
| probe_open: _meta | not reported |
| probe_read result | seen |
| probe_read_shared result | not reported |
| probe_write result | not reported |
| ui/update-model-context note | seen |
| Ways the model reported | probe_open: text content; probe_read result; ui/update-model-context note |
| **Tasks** |  |
| probe_task: how the server answered | as a task (the request declared Tasks) |
| probe_task: when the answer reached the view | At once (0.8 s) |
| **When the view goes away** |  |
| Calls that reached the server while the view said it was off screen | 0 (the view made 10 reads; observer said hidden 1 times, visibilityState 0 times) |
| probe_slow: the call | Arrived 0.0 s after the press; answered after 0.5 s; the client had closed the connection by then: yes |
| The view kept its place | reloaded 1 time(s); the server's state said step s8. the view recorded that the host opened it again and it went on at step 8 |
| **The note** |  |
| Did Claude ask before sending the note and the message? | no |
| Did Claude answer by itself? | Yes: probe_report was called 0.0 s after the message |


=== phone (390x844) ===

# Claude app probe report

Started 2026-12-23T19:34:16.431Z. One column per run.

- **Not measured**: the step was skipped or not reached. It is not a guess.
- **seen**: the model reported the word. **not reported**: it did not. The list is the model's own account, so "not reported" does not prove that the host did not send it.

## Q-1: does Claude declare MCP Apps where tools/list can see it?

| | Run 1: iOS |
| --- | --- |
| Protocol era (of the opening call) | 2026-07-28 |
| Client | fake-host 0 |
| Extensions on initialize | not seen |
| Extensions on server/discover | not seen |
| Extensions on tools/list | not seen |
| The host showed the view | yes |
| The design's rule (list the view's tools only when the server sees the declaration) would have shown the view | Unknown: no tools/list seen from this client |

## Q-2: what does Claude do with the view's calls?

| | Run 1: iOS |
| --- | --- |
| Host (ui/initialize) | fake-host 0 |
| Platform | web |
| User agent (ui/initialize) | fake-host/0 |
| User agent (the server's request) | Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/151.0.7922.10 Safari/537.36 |
| Display modes | inline, fullscreen |
| Host capabilities | serverTools, updateModelContext, message, persistedState |
| Host offers saved state for views | yes |
| **Approvals** |  |
| probe_read, probe_read_shared: did Claude ask? | no |
| probe_write: did Claude ask first? | once, and it offered to remember |
| probe_delete: did Claude ask first? | every time |
| probe_write_shared: did Claude ask first? | no |
| Calls the host refused | probe_delete: 2 of 2 ("The host refused probe_delete"); probe_write_shared: 2 of 2 ("The host refused probe_write_shared") |
| Longest approval that still worked | 0 s (the call still worked) |
| **What reaches the model** (the model's own account) |  |
| Calls by the model to probe_report | 1 |
| probe_open: structuredContent | not reported |
| probe_open: text content | seen |
| probe_open: _meta | not reported |
| probe_read result | seen |
| probe_read_shared result | not reported |
| probe_write result | not reported |
| ui/update-model-context note | refused by the host: ui/update-model-context |
| Ways the model reported | probe_open: text content; probe_read result |
| **Tasks** |  |
| probe_task: how the server answered | plain: the request did not declare Tasks |
| probe_task: when the answer reached the view | At once (0.0 s) |
| **When the view goes away** |  |
| Calls that reached the server while the view said it was off screen | 0 (the view made 10 reads; observer said hidden 1 times, visibilityState 0 times) |
| probe_slow: the call | Arrived 0.0 s after the press; answered after 0.5 s; the client had closed the connection by then: yes |
| The view kept its place | reloaded 1 time(s); the server's state said step s8. the view recorded that the host opened it again and it went on at step 8 |
| **The note** |  |
| Did Claude ask before sending the note and the message? | no |
| Did Claude answer by itself? | Yes: probe_report was called 0.0 s after the message |

