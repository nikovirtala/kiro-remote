# Session views probe (throwaway)

Finds out how the Claude app treats an MCP Apps view (Q-1 and Q-2 of
`docs/design/session-views.md` on branch `docs/session-views`). Never merged,
never deployed, touches no Kiro session.

- `pnpm install` once at the repo root, then in this folder: `pnpm probe`. It builds the view,
  starts the server and a cloudflared quick tunnel (HOME is set to an empty directory, so
  `~/.cloudflared/config.yaml` is never read), and prints the connector address.
- Ctrl-C stops both and prints the report. `pnpm probe:report` prints the last one again.
- `pnpm test` runs the unit tests. `pnpm e2e` walks the view in the basic-host example of ext-apps, with
  `BASIC_HOST_DIR` set to a built copy, and `pnpm e2e:wire` checks what a 2026-07-28 client gets.
  `node e2e/fake-walk.ts` walks it against a fake host that refuses calls.
- No cloudflared: `brew install cloudflared`.
