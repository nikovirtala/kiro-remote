# Redirect GET / to the README

## Goal
GET / on the API's hostname answers 301 to https://github.com/nikovirtala/kiro-remote#readme instead of 404, so a person or a crawler who opens kiro-remote.nikovirtala.dev lands on the project's README.

## Notes
Google Search Console reports https://kiro-remote.nikovirtala.dev/ as Not found (404) under the nikovirtala.dev domain property. The hostname is DNS-only, so a Cloudflare redirect would not run; API Gateway HTTP APIs have no mock integration, so the route goes to the API function, like /passkeys/add. Only the exact path / is redirected: /mcp, /v1/*, /.well-known/*, /oauth/* and /openapi.json are unchanged.

## Done when
- The API function answers GET / with 301 and Location https://github.com/nikovirtala/kiro-remote#readme, unauthenticated, covered by a handler test.
- The HTTP API has a GET / route to the API function, covered by a construct test.
- A smoke check asserts the 301 and its Location on every deploy.
- pnpm check passes.
