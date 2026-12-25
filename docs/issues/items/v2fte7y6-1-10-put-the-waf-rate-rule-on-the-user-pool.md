# 1.10 Put the WAF rate rule on the user pool

## Goal
Associate a WAF web ACL with the user pool, with a rate-based rule on the path `/oauth2/register` and the `authorization` header redacted in its logs.

## Notes
Only if 0.1 says yes; otherwise close this as wontfix with Niko's agreement. Cognito's DCR guidance: WAF sees the path, IP and headers, not the request body.

## Done when
- A construct test asserts the association, the rule and the redaction.
- `pnpm check` passes, cdk-nag clean.
- The monthly cost from 0.1 is in the pull request.
