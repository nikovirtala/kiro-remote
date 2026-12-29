# The Inspector's web client loses the opening call of an MCP App

## Goal
The MCP Inspector's web client loses the opening call of an MCP App (tool-input always, tool-result when the tool answers before React has mounted the renderer) when the app is opened with `autoOpen`. Keep the cause and a report ready for the Inspector's repository, and drop the workaround in `card.open` when a release fixes it.

## Notes
The Inspector's web client (@modelcontextprotocol/inspector 2.21.0, latest 2.x on npm when this was written) drops the opening call of an MCP App without a word, and the card waits at "Opening…". It failed "browser tests (1/4)" in discuss-note.test.ts on pull request #112 (run 52542408746) though the pull request changed no code.

Cause, read in clients/web/dist/assets/index-CcDa9xQ5.js. The function that opens an app (`Hr` in the bundle) does:

    await Promise.resolve(), appRendererRef.current?.sendToolInput(args);
    const e = await client.callTool(tool, args, ...);
    e.success && e.result && appRendererRef.current?.sendToolResult(e.result);

The ref is set when the renderer (`fq`, the AppRenderer) mounts. The Apps screen sets `isOpen` (state) and calls `onOpenApp` in the same step, so the ref is null until React commits. With `autoOpen` the call is made from `Promise.resolve().then(...)`, outside an event handler, and React commits in a later task: one microtask is not enough, so `sendToolInput` is always dropped (0 of 102 cards in our runs had it) and `sendToolResult` is dropped whenever the tool call returns before the commit (3 of 102 under a 4x slowed CPU: the card then stays at "Opening…"). `?.` hides it. The renderer itself buffers both calls until the app is ready, so the fix is only to hold them until the ref exists.

The "Open App" button calls the same function from a click. React commits a discrete event's update before the microtask, so the ref is set and nothing was lost in 120 of 120 cards under the same load. card-host.ts therefore opens the card by that button and, should the host still send neither `ui/notifications/tool-input` nor `tool-result`, loads the page again up to three times (docs/testing.md, "the Inspector loses the opening call").

Report for modelcontextprotocol/inspector (to be sent by a person):

    Title: MCP Apps: opening an app can drop tool-input and tool-result (autoOpen), the app stays at its loading state

    Version: @modelcontextprotocol/inspector 2.21.0, web client.

    What happens: Open an app with the deep link `?serverUrl=...&autoConnect=<token>&openApp=<tool>&appArgs=<base64url>&autoOpen=<token>`.
    The app receives ui/initialize, `initialized` and host-context-changed, and then neither
    ui/notifications/tool-input nor ui/notifications/tool-result. An app that waits for them never leaves its loading state.
    Under load (6 pages at a time on 2 cores, or a CPU slowed 4x) about 1 in 30 never gets the result; tool-input is dropped every time.

    Cause: in the function passed as `onOpenApp` (minified as `Hr` in the 2.21.0 bundle; the source names are a guess), the sequence is
    `await Promise.resolve(); appRendererRef.current?.sendToolInput(args); const r = await callTool(...); appRendererRef.current?.sendToolResult(r.result)`.
    The Apps screen (`NUe` in the bundle) sets its `isOpen` state and calls `onOpenApp` together. For `autoOpen` this happens in `Promise.resolve().then(...)` in an effect, so React has not
    mounted the renderer when the microtask runs, `appRendererRef.current` is null and `?.` drops the call without a word.
    A click on "Open App" is a discrete event, which React commits before the microtask, so it is not affected.

    Expected: the input and the result reach the app. Suggested fix: do not drop them when the ref is null. Keep them in state (or a ref owned by AppsScreen) and
    pass them to AppRenderer as props, or wait for the renderer to mount (a `ready` promise on the handle) before sending. AppRenderer already buffers both until the app is ready.

    Reproduction: any server with a tool whose `_meta.ui.resourceUri` names an app that renders on `tool-result`, and a server that answers in a few ms; open the deep link
    above in headless Chromium with `Emulation.setCPUThrottlingRate` set to 4, 30 times. Console lines "Sending message" show the host never sends tool-input.

## Done when
- A person has sent the report in Notes to modelcontextprotocol/inspector, and this issue links the report.
- The pin of `@modelcontextprotocol/inspector` is moved (a pull request of its own, `packages/mcp/package.json` and `e2e/src/inspector.ts` together) to a release that hands the card its input and result with `autoOpen`, or the report is closed as not a fault.
- `card.open` of `packages/mcp/test/browser/card-host.ts` no longer loads the page again (`OPENINGS`, `reopening.ts`, `reopened` of the servers), and `card-host.test.ts` is adjusted.
