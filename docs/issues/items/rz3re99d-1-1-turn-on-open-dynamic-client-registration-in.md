# 1.1 Turn on open dynamic client registration in KiroRemoteAuth

## Goal
KiroRemoteAuth enables DCR on the user pool: open registration, authorization code grant only, allowed scopes exactly the three `sessions:*` scopes, and no app client holds `aws.cognito/dcr/register`.

## Notes
NCO-3, NCO-4, NCO-5; closes Q-7. Files: `packages/auth/src/construct.ts` and `construct.test.ts`, `packages/cdk/src/nag.ts`. The installed aws-cdk-lib 2.278.0 has no L1 property for `DcrConfiguration` (a grep of `aws-cognito` found none), so use `addPropertyOverride` on the `CfnUserPool` behind one typed helper. CloudFormation documents `DcrConfiguration` (`EnableStatus`, `OpenDcrEnabled`, `OpenDcrGrantTypes`, `AuthenticatedGrantTypes`, `AllowedScopes`). Managed login v2 is already on every domain, which DCR requires.

## Done when
- `construct.test.ts` asserts `DcrConfiguration` (enabled, open, grant types `[authorization_code]`, the three scopes) and that no app client lists `aws.cognito/dcr/register`.
- `pnpm check` passes, cdk-nag clean.
- After the pipeline deploys it, a comment holds the `curl` of the pool's `/.well-known/openid-configuration` showing `registration_endpoint`, and says CloudFormation accepted the property (Q-7 closed).
