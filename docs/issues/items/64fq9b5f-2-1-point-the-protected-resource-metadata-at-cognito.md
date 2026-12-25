# 2.1 Point the protected-resource metadata at Cognito

## Goal
Change `authorizationServer` to `cognito` in `packages/cdk/bin/app.ts`.

## Notes
The cutover. Rollback is reverting this pull request, which the pipeline deploys. The facade endpoints stay served. Existing `mcp_` clients and refresh tokens stop working; clients register again and the user signs in once.

## Done when
- The pull request is the one-line change, deployed by the pipeline with smoke checks green.
- A comment holds the `curl` of `/.well-known/oauth-protected-resource/mcp` naming the pool issuer.
