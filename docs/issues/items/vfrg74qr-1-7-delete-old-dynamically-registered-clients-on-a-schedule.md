# 1.7 Delete old dynamically registered clients on a schedule

## Goal
A scheduled Lambda lists app clients with `ClientType` `DCR` and deletes those older than the age decided in 0.2.

## Notes
NCO-10; design 5.5. Files: a new Lambda in `packages/cdk/src/lambda/`, its schedule and role in `packages/cdk/src/construct.ts`. The role holds only `cognito-idp:ListUserPoolClients` and `cognito-idp:DeleteUserPoolClient` on this pool. Logs hold counts and ids only. Implements the retention ADR from 0.5.

## Done when
- Unit tests with a fake Cognito: deletes clients older than the age, keeps newer ones, handles pagination, never touches a client that is not `DCR`, reports counts.
- A construct test asserts the role's actions and the pool-scoped resource.
- `pnpm check` passes, cdk-nag clean.
