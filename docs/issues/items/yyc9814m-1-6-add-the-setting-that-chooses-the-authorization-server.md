# 1.6 Add the setting that chooses the authorization server

## Goal
A code setting `authorizationServer` (`facade` or `cognito`, default `facade`) decides whether `authorization_servers` in the protected-resource metadata names the facade host or the pool issuer `https://cognito-idp.<region>.amazonaws.com/<poolId>`.

## Notes
NCO-1, NCO-16; design 5.7. A prop of the KiroRemote construct set in `packages/cdk/bin/app.ts`, passed to the API Lambda as an environment variable. It is not a deploy setting, so there is no `./scripts/pipeline.sh settings` step. The facade endpoints stay served in both modes.

## Done when
- Tests for both values: metadata names the facade host, or the pool issuer.
- The default is `facade`; the template diff shows only the new variable.
- `pnpm check` passes.
