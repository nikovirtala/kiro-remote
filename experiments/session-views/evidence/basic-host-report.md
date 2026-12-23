Two runs of `e2e/walk.ts` in the basic-host example of ext-apps 2.2.0. basic-host never asks for approval, speaks the 2025 protocol and has no model: the script gives the answers and calls probe_report.

# Wide

## Claude app probe report

Started 2026-12-23T19:46:03.941Z. One column per run.

- **Not measured**: the step was skipped or not reached. It is not a guess.
- **seen**: the model reported the word. **not reported**: it did not. The list is the model's own account, so "not reported" does not prove that the host did not send it.

### Q-1: does Claude declare MCP Apps where tools/list can see it?

|                                                                                                               | Run 1: web                                                          |
| ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Protocol era (of the opening call)                                                                            | 2025                                                                |
| Client                                                                                                        | MCP Apps Host 1.0.0                                                 |
| Extensions on initialize                                                                                      | none (initialize); MCP Apps: no                                     |
| Extensions on server/discover                                                                                 | not seen                                                            |
| Extensions on tools/list                                                                                      | no capabilities in the request                                      |
| The host showed the view                                                                                      | yes                                                                 |
| The design's rule (list the view's tools only when the server sees the declaration) would have shown the view | No: no declaration of MCP Apps was seen; the host did show the view |

### Q-2: what does Claude do with the view's calls?

|                                                                     | Run 1: web                                                                                                                    |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Host (ui/initialize)                                                | MCP Apps Host 1.0.0                                                                                                           |
| Platform                                                            | web                                                                                                                           |
| User agent (ui/initialize)                                          | not given                                                                                                                     |
| User agent (the server's request)                                   | Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36                 |
| Display modes                                                       | inline, fullscreen                                                                                                            |
| Host capabilities                                                   | openLinks, serverTools, serverResources, updateModelContext, viewState                                                        |
| Host offers saved state for views                                   | yes                                                                                                                           |
| **Approvals**                                                       |                                                                                                                               |
| probe_read, probe_read_shared: did Claude ask?                      | no                                                                                                                            |
| probe_write: did Claude ask first?                                  | every time                                                                                                                    |
| probe_delete: did Claude ask first?                                 | no                                                                                                                            |
| probe_write_shared: did Claude ask first?                           | no                                                                                                                            |
| Calls the host refused                                              | none                                                                                                                          |
| Longest approval that still worked                                  | Not measured (Claude did not ask this time)                                                                                   |
| **What reaches the model** (the model's own account)                |                                                                                                                               |
| Calls by the model to probe_report                                  | 1                                                                                                                             |
| probe_open: structuredContent                                       | seen                                                                                                                          |
| probe_open: text content                                            | not reported                                                                                                                  |
| probe_open: _meta                                                   | not reported                                                                                                                  |
| probe_read result                                                   | not reported                                                                                                                  |
| probe_read_shared result                                            | not reported                                                                                                                  |
| probe_write result                                                  | not reported                                                                                                                  |
| ui/update-model-context note                                        | seen                                                                                                                          |
| Ways the model reported                                             | probe_open: structuredContent; ui/update-model-context note                                                                   |
| **Tasks**                                                           |                                                                                                                               |
| probe_task: how the server answered                                 | plain: the request did not declare Tasks                                                                                      |
| probe_task: when the answer reached the view                        | At once (0.0 s)                                                                                                               |
| **When the view goes away**                                         |                                                                                                                               |
| Calls that reached the server while the view said it was off screen | 0 (the view made 5 reads; observer said hidden 1 times, visibilityState 0 times)                                              |
| probe_slow: the call                                                | Arrived 0.0 s after the press; answered after 20.0 s; the client had closed the connection by then: yes                       |
| The view kept its place                                             | reloaded 1 time(s); the server's state said step s8. the view recorded that the host opened it again and it went on at step 8 |
| **The note**                                                        |                                                                                                                               |
| Did Claude ask before sending the note and the message?             | no                                                                                                                            |
| Did Claude answer by itself?                                        | Yes: probe_report was called 1.1 s after the message                                                                          |

### Every client that asked what the server has

|            | Era  | Client        | User agent                                                                                                    | Extensions                      | Times |
| ---------- | ---- | ------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------- | ----- |
| initialize | 2025 | MCP Apps Host | Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36 | none (initialize); MCP Apps: no | 2     |
| tools/list | 2025 | name not sent | Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36 | no capabilities in the request  | 2     |

# Phone

## Claude app probe report

Started 2026-12-23T19:43:58.505Z. One column per run.

- **Not measured**: the step was skipped or not reached. It is not a guess.
- **seen**: the model reported the word. **not reported**: it did not. The list is the model's own account, so "not reported" does not prove that the host did not send it.

### Q-1: does Claude declare MCP Apps where tools/list can see it?

|                                                                                                               | Run 1: iOS                                                          |
| ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Protocol era (of the opening call)                                                                            | 2025                                                                |
| Client                                                                                                        | MCP Apps Host 1.0.0                                                 |
| Extensions on initialize                                                                                      | none (initialize); MCP Apps: no                                     |
| Extensions on server/discover                                                                                 | not seen                                                            |
| Extensions on tools/list                                                                                      | no capabilities in the request                                      |
| The host showed the view                                                                                      | yes                                                                 |
| The design's rule (list the view's tools only when the server sees the declaration) would have shown the view | No: no declaration of MCP Apps was seen; the host did show the view |

### Q-2: what does Claude do with the view's calls?

|                                                                     | Run 1: iOS                                                                                                                    |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Host (ui/initialize)                                                | MCP Apps Host 1.0.0                                                                                                           |
| Platform                                                            | web                                                                                                                           |
| User agent (ui/initialize)                                          | not given                                                                                                                     |
| User agent (the server's request)                                   | Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36                 |
| Display modes                                                       | inline, fullscreen                                                                                                            |
| Host capabilities                                                   | openLinks, serverTools, serverResources, updateModelContext, viewState                                                        |
| Host offers saved state for views                                   | yes                                                                                                                           |
| **Approvals**                                                       |                                                                                                                               |
| probe_read, probe_read_shared: did Claude ask?                      | no                                                                                                                            |
| probe_write: did Claude ask first?                                  | every time                                                                                                                    |
| probe_delete: did Claude ask first?                                 | no                                                                                                                            |
| probe_write_shared: did Claude ask first?                           | no                                                                                                                            |
| Calls the host refused                                              | none                                                                                                                          |
| Longest approval that still worked                                  | Not measured (Claude did not ask this time)                                                                                   |
| **What reaches the model** (the model's own account)                |                                                                                                                               |
| Calls by the model to probe_report                                  | 1                                                                                                                             |
| probe_open: structuredContent                                       | seen                                                                                                                          |
| probe_open: text content                                            | not reported                                                                                                                  |
| probe_open: _meta                                                   | not reported                                                                                                                  |
| probe_read result                                                   | not reported                                                                                                                  |
| probe_read_shared result                                            | not reported                                                                                                                  |
| probe_write result                                                  | not reported                                                                                                                  |
| ui/update-model-context note                                        | seen                                                                                                                          |
| Ways the model reported                                             | probe_open: structuredContent; ui/update-model-context note                                                                   |
| **Tasks**                                                           |                                                                                                                               |
| probe_task: how the server answered                                 | plain: the request did not declare Tasks                                                                                      |
| probe_task: when the answer reached the view                        | At once (0.0 s)                                                                                                               |
| **When the view goes away**                                         |                                                                                                                               |
| Calls that reached the server while the view said it was off screen | 0 (the view made 5 reads; observer said hidden 1 times, visibilityState 0 times)                                              |
| probe_slow: the call                                                | Arrived 0.0 s after the press; answered after 20.0 s; the client had closed the connection by then: yes                       |
| The view kept its place                                             | reloaded 1 time(s); the server's state said step s8. the view recorded that the host opened it again and it went on at step 8 |
| **The note**                                                        |                                                                                                                               |
| Did Claude ask before sending the note and the message?             | no                                                                                                                            |
| Did Claude answer by itself?                                        | Yes: probe_report was called 1.1 s after the message                                                                          |

### Every client that asked what the server has

|            | Era  | Client        | User agent                                                                                                    | Extensions                      | Times |
| ---------- | ---- | ------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------- | ----- |
| initialize | 2025 | MCP Apps Host | Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36 | none (initialize); MCP Apps: no | 2     |
| tools/list | 2025 | name not sent | Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36 | no capabilities in the request  | 2     |
