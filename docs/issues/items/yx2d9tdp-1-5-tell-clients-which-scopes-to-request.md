# 1.5 Tell clients which scopes to request

## Goal
The 401 from `/mcp` carries `scope="openid sessions:read sessions:write sessions:delete"` next to `resource_metadata`, a 403 for a missing scope carries `error="insufficient_scope"`, the needed scope and `resource_metadata`, and the protected-resource metadata lists `openid` and the three scopes in `scopes_supported`.

## Notes
NCO-2; design 5.1. Files: `packages/auth/src/metadata.ts`, and wherever the API builds the `/mcp` 401 and 403 (`packages/api/src/mcp-seam.ts`, `router.ts`). This is what makes DCR clients that send no scope work, and Claude Code is in the supported set (claude-code#90190).

## Done when
- Tests assert the exact `WWW-Authenticate` header on 401 and on 403, and `scopes_supported`.
- The `tools-list.json` fixture and existing MCP tests are unchanged.
- `pnpm check` passes.
