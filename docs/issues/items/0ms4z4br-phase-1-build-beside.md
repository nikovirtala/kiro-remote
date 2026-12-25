# Phase 1: Build beside

## Goal
Build the Cognito side next to the facade: DCR, CIMD policies, the CLI and passkey clients, token validation without a client-id allow-list, the scope hints, the setting that chooses the authorization server, the cleanup Lambda, the smoke checks and the CLI and e2e support. Nothing points at Cognito yet, so users see no change.

## Notes
Part of plan native-cognito-oauth. Design: [docs/design/native-cognito-oauth.md](docs/design/native-cognito-oauth.md).

## Done when
Gate 1: the pipeline deploys everything with `authorizationServer` still `facade`; the pool's discovery document lists `registration_endpoint` and `client_id_metadata_document_supported` (curl transcript); the new smoke checks report DCR enabled, the CIMD policies and 0 DCR clients; and Niko's `pnpm e2e` still passes through the facade.
