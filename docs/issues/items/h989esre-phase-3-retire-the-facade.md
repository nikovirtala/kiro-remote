# Phase 3: Retire the facade

## Goal
After a soak, delete the facade's routes, Lambdas, KMS key, handlers, stored OAuth items, app client and options, and freeze the design.

## Notes
Part of plan native-cognito-oauth. Design: [docs/design/native-cognito-oauth.md](docs/design/native-cognito-oauth.md).

## Done when
Gate 3: no facade code or infrastructure remains (`grep` for the endpoints and `OAUTH#` finds only history and the deployment task, and synth shows no KMS key, callback or token Lambda), the deploy and smoke checks are green, each supported client signs in once more on the final deployment, and the design is frozen.
