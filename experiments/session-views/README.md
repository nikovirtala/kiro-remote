# Session views probe (throwaway)

Finds out how the Claude app treats an MCP Apps view (Q-1 and Q-2 of
`docs/design/session-views.md` on branch `docs/session-views`). Never merged,
never deployed, touches no Kiro session.

- `pnpm install` once at the repo root, then in this folder: `pnpm probe`. It builds the view,
  starts the server and a cloudflared quick tunnel (HOME is set to an empty directory, so
  `~/.cloudflared/config.yaml` is never read), and prints the connector address.
- Ctrl-C stops both and prints the report. `pnpm probe:report` prints the last one again.
- `pnpm test` runs the unit tests. `node e2e/fake-walk.ts` walks the view in a browser against a fake host.
- No cloudflared: `brew install cloudflared`.
