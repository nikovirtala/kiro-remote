# 0.1 Decide whether to put a WAF rate rule on the user pool (Q-4)

## Goal
Decide whether to attach an AWS WAF web ACL with a rate-based rule on `/oauth2/register` to the user pool.

## Notes
Design Q-4, sections 5.6 and 9. Without it, open registration has no rate limit and a flood can fill the 10,000-client quota the CDK deploys share. Look up the monthly WAF price before deciding.

## Done when
- Niko's decision is in a comment, with the monthly cost.
- If no: task 1.10 is closed as wontfix with his agreement. If yes: 1.10 stays.
