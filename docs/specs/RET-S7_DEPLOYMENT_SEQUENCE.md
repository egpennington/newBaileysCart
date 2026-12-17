# RET-S7: minimum safe deployment sequence for idempotency cleanup

**Status:** documentation for a future, separately authorized hosted deployment (R4c). **No hosted execution is authorized by RET-S7.** Gate C remains limited to provisioning.

## The hazard
With `IDEMPOTENCY_CLEANUP_ENABLED = true`, the hourly `scheduledLifecycleWork` deletes each idempotency record at `retainUntil` (commit + 37 days). That is safe only while **every item command** (`itemsAdd`, `itemsEdit`, `itemsDelete`, `itemsUndoDelete`) refuses an operation aged 21 days or more (`OPERATION_EXPIRED`, contract amendment `BC-RET-01_ITEM_OPERATION_AGE_CONTRACT_AMENDMENT.md`).

If an item command without that check were live while cleanup runs, a lost-reply operation replayed after its record was deleted would be applied again. It could overwrite newer family state or recreate a removed item.

## Why a single `firebase deploy` is not a guarantee
`firebase deploy --only functions` updates each function separately and in parallel. It is not atomic: functions can go live in any order, some can fail while others succeed, and the Cloud Scheduler job for a scheduled function can start before every callable is updated. A rollback can also leave the functions on different revisions. Ordering must be enforced by the operator, not assumed.

## Minimum safe sequence (each step gated on the previous one)
1. **Check the starting state.** List the deployed functions and their revisions in the hosted project. The register records that no Functions have been deployed to the hosted project. Confirm it; do not assume it.
2. **Deploy the item commands first, without the cleanup.** Deploy every function except `scheduledLifecycleWork`, from the merged commit. For example: `firebase deploy --only functions` with `scheduledLifecycleWork` excluded, or an explicit `--only functions:itemsAdd,functions:itemsEdit,…` list. Confirm that all four item functions report the new revision.
3. **Verify age enforcement live.** With a test account in a test family, send one item operation whose `operationCreatedAtMs` is 21 days old to each of the four item functions. Expect `OPERATION_EXPIRED`, with no item change and no idempotency record. Send one within 21 days and expect it to be applied.
4. **Only then deploy `scheduledLifecycleWork`.** Its first tick log line must contain the `ret_idempotency_*` counters. On a first deployment, `ret_idempotency_deleted` stays 0 for at least 37 days, because no record is old enough. That is extra margin, not the control.

## Rules while cleanup is live
- **Never roll back or redeploy an item command to a build without the 21-day check while cleanup is enabled.** To roll back, first stop cleanup. Either pause the Cloud Scheduler job for `scheduledLifecycleWork`, or deploy `scheduledLifecycleWork` from a build with `IDEMPOTENCY_CLEANUP_ENABLED = false`. Only then roll back the item commands.
- **Pausing the scheduler job is the emergency stop.** It also pauses the other hourly lifecycle work (purges, eligibility expiry, reservation recovery, other retention categories). Resume it as soon as the cause is fixed.
- Deploy the Android build that sends `operationCreatedAtMs` to testers **before or with** the backend. Older app builds without the field get `VALIDATION_FAILED` on every item command. That is fail-closed and doesn't affect cleanup safety, but it blocks those testers' list changes.

## Evidence
Local and FORGE verification: register RET-S7 entries; `C:\dev\ret-s7-evidence\`. Live verification of steps 1–4 belongs to R4c and is **not run**.
