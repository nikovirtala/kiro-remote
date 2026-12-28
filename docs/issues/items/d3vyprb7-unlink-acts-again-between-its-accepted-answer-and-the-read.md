# Unlink acts again between its accepted answer and the read that drops the row

## Goal
A second press of a row's Unlink (or Stop waiting) after the first call was accepted, and before a read shows the record without that pull request, makes no second call.

## Notes
**Test that fails now and then because of this** (packages/mcp/test/browser/pull-requests.test.ts): `the pull requests in basic-host > moves the focus after Unlink or Dismiss from the keyboard where Enter changes nothing`. It failed in 4 of 12 local runs of that test with the CPU busy (16 busy loops on 8 cores), and in 3 of 5 runs of the whole file. It has not failed on CI yet.

**What happened.** In each failure, two kiro_unlink_pull_request calls were sent for me/tool#1, with different idempotency keys, 180 ms apart. The fixture answered the first call in 20 ms, and the next kiro_get_session came 270 ms later. The rows show only the record (render-pulls.ts), so the row keeps its enabled Unlink button until that read. SV-47 stops a press only while the click is sending or unconfirmed (rules.ts isBusy). The row's button also takes a repeated Enter (e.repeat), which the summary and the delete buttons refuse, so a real held key can do the same.

The test is right to expect one call and is left as it is. It fails now and then until this is fixed. eazb266c makes the gap longer, because then the read that drops the row may not come at all.

## Done when
The test passes 20 times in a row with the CPU busy (16 busy loops on 8 cores), and a unit test of the rules shows a press of Unlink on a pull request whose unlink was accepted, before a read, makes no call.
