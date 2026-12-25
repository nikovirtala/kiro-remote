# 1.2 Add the CIMD client and the CIMD policies

## Goal
KiroRemoteAuth creates a public, authorization-code-only app client for CIMD clients and one or more `AWS::Cognito::CIMDPolicy` resources that map the allowed client metadata URLs to it.

## Notes
NCO-6. `CIMDPolicy` needs `ClientId`, `PolicyName` (32 characters at most), `URLPatterns` (5 at most, one `*` at most) and `UserPoolId`; no L1 in aws-cdk-lib 2.278.0, so use a `CfnResource` behind a typed helper. First patterns: `https://claude.ai/oauth/mcp-oauth-client-metadata` (no wildcard) and the CIMD URL(s) Kiro publishes: find them in what Kiro serves, and ask Niko in a comment if they cannot be found. The CLI's policy comes from 1.3. Scopes of the client: `openid` and the three `sessions:*`.

## Done when
- `construct.test.ts` asserts the client (public, authorization code only, no secret), each policy's patterns (host and path named, no pattern broader than one path wildcard) and that every policy points at that client.
- `pnpm check` passes.
- After deploy, the discovery document lists `client_id_metadata_document_supported` (curl transcript in a comment).
