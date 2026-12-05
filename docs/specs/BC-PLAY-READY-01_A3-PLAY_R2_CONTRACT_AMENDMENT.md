# A3-PLAY (R2): contract amendment

**Milestone:** BC-PLAY-READY-01 R2 (family and account management).
**Approval:** Project Lead, 2026-12-04: kickoff, decisions R-1 to R-4, and the approved defaults.
**Scope:** local Firebase Emulator Suite only (Gate C closed). Nothing is deployed or scheduled.

This completes A3-PLAY. It amends API v0.4 in three ways:
- `members.remove` takes an opaque `memberRef` instead of `memberUid`.
- `account.delete` replaces `account.requestDeletion` for v1.
- `members.list` gains `memberRef`.

## 1. Changed response: `members.list`

Each row is now `{displayName, role, isSelf, memberRef}`.
- **When `memberRef` is set:** only when the caller is the family's owner, and only on `MEMBER` rows.
- **Otherwise:** `null`.
- **What it is:** 22 base64url characters derived on the server from `(familyId, uid, joinedAt)`. It is never stored and never reveals the uid. It differs in every family and changes when the same person joins again.
- **Unchanged:** the rest of `members.list` is as in R1b.

## 2. New callables

Every callable uses the API v0.4 envelope, strict request validation (unknown keys are refused) and the same App Check rule as every other callable.

### `members.leave` (export `membersLeave`)

| | |
|---|---|
| Request | `{apiVersion, opId, familyId, familyEpoch}` |
| Response | `{familyId, left: true}` |
| Caller | Signed in. A verified email is **not** required. |

**Who:**
- The owner gets `OWNER_CANNOT_LEAVE`.
- A non-member, or an unknown family, gets `NOT_FOUND`.

**Effect:** the caller's family membership document and reverse edge become `REVOKED`, with `endReason: LEFT`, in one transaction. Access ends at commit.

**When it's allowed:**
- During a read-only (expired) trial, and in any lifecycle state.
- The epoch is checked only while the family is `ACTIVE`.

**Repeats:** a membership that already ended is a success, and the call is idempotent by `opId`. Other families are unchanged.

### `members.remove` (export `membersRemove`)

| | |
|---|---|
| Request | `{apiVersion, opId, familyId, familyEpoch, memberRef}` |
| Response | `{familyId, removed: true}` |
| Caller | Signed in with a verified email; the family's owner (`OWNER_REQUIRED` otherwise) |

**Checks, in order:**
1. **Caller:** a non-member gets `NOT_FOUND`, and an ended membership gets `MEMBERSHIP_REVOKED`.
2. **Epoch:** `STALE_EPOCH_REJECTED` if it doesn't match.
3. **Family state:** a family that isn't `ACTIVE` gets its lifecycle rejection. A read-only (expired) trial is allowed.
4. **The target:** a `memberRef` that names no `ACTIVE` membership of this family gets `MEMBER_NOT_FOUND`. One that names the owner gets `CANNOT_REMOVE_OWNER`.

**Effect:** both of the target's edges become `REVOKED`, with `endReason: REMOVED`, in one transaction.

**Repeats:** idempotent by `opId`.

### `account.delete` (export `accountDelete`)

| | |
|---|---|
| Request | `{apiVersion, opId}`. The account is always the authenticated caller. |
| Response | `{deletion: "COMPLETED" \| "IN_PROGRESS"}` |
| Caller | Signed in, with an ID token whose `auth_time` is within the last **5 minutes**; otherwise `RECENT_SIGN_IN_REQUIRED`. A verified email is not required. |

**1. The revocation transaction** commits before any cleanup, all or nothing:
- **Memberships:** every `ACTIVE` membership in another family becomes `REVOKED` (`endReason: ACCOUNT_DELETED`).
- **An owned family:**
  - It is closed and its recovery waived in the same transaction (decision P11). It enters `DELETION_PENDING` through the existing release milestone, which also enqueues the content purge (§3).
  - Every member loses access at once, because a family that isn't `ACTIVE` has access mode `NONE`.
  - If the family was already `CLOSING`, its recovery is waived and it is released.
- **The deletion record:** a durable record is created at `accountDeletions/{SHA-256("bc-account-deletion:v1:" + uid)}`.

**When it is refused:** any of these gives `ACCOUNT_DELETION_BLOCKED` and changes nothing:
- a paid or unresolved billing obligation;
- a closure still waiting for billing;
- a release blocked by its guards.

None of these can happen in the closed test, which has no billing.

**2. Cleanup** runs immediately, best effort. Each step is idempotent and recorded on the record:
1. Disable the Auth user and revoke its refresh tokens.
2. Delete or anonymize the account's server data (§4).
3. Delete the Auth user.
4. Rewrite the record as `COMPLETED`, keeping no identifying fields.

If any step fails, the answer is `IN_PROGRESS` and the worker finishes the job from the record alone (§3). Nothing depends on the deleted user signing in again.

**Repeats:** calling again while a record exists resumes the same record.

**Guard:** while a record exists, these refuse the account with `UNAUTHENTICATED`, so an ID token issued before deletion can't recreate data:
- `families.create`
- `invites.accept`
- `account.setProfile`
- `invites.preview`

A `COMPLETED` record is removed 2 hours after completion. That is longer than an ID token's 1-hour life.

## 3. Workers

Both workers are internal functions, tested on the emulators. Hosted scheduling is R4.

**Content purge** (`purgeJobs/{familyId}`, PL decision R-1):
- **When it is created:** in the same transaction that enters `DELETION_PENDING`, by any path: waiver, deadline, the cancellation worker or account deletion.
- **Target:** 24 hours (`dueBy`). This is not a verified guarantee before deployment.
- **What it does:**
  - ends former members' reverse edges (`endReason: FAMILY_DELETED`);
  - deletes `items`, `listItems`, `listMeta`, `members`, the family's invites, its confirmation tokens and its confirmation pointer;
  - rewrites the family as a minimal lifecycle record: `ownerUid: "redacted"`, `lifecycleState`, `familyEpoch`, `lifecycleRevision`, `closureCaseId`, `contentPurgedAt`, `schemaVersion`.
- **Safeguard:** it refuses any family that isn't `DELETION_PENDING` and puts the job in `FAILED_REVIEW` without deleting anything.

**Account cleanup** (`accountDeletions/*`, PL decision R-4):
- Due `PENDING` records are retried.
- `COMPLETED` records past `guardUntil` are deleted.

**Shared by both workers:**
- **Failures:** attempts + 1, exponential backoff, and the error code only. The uid never appears in a log.
- **Review:** after 8 attempts a job goes to `FAILED_REVIEW` and an error is logged.
- **Overdue report:** `overdueDeletionWork` lists every unfinished job past its 24-hour target, plus every `FAILED_REVIEW` job.

## 4. Data on account deletion (PL decisions R-2, R-3, R-4)

| Data | Outcome |
|---|---|
| Auth user | Disabled first, then deleted |
| `users/{uid}`, its `memberships`, `trialLedger/{uid}`, `invitePreviewThrottles/{uid}` | Deleted. A new account may get a fresh trial (R-3); no email-derived identifier is kept. |
| The account's membership document in each family | Deleted (the rules deny a missing membership) |
| Shared list items the account added | **Kept** with the family (R-2); `createdBy` and `lastActorUid` set to `null` |
| Other members' `invitedBy` naming the account | Set to `null` |
| Invites the account created, idempotency records, confirmation tokens | Deleted; `consumedBy` naming the account set to `null` |
| Lifecycle records that must survive (`families`, `closureCases`, `ownershipReleaseAudits`) | `ownerUid` replaced by `"redacted"` |
| The deletion record | Holds the uid only while cleanup is incomplete. `COMPLETED` keeps timestamps only and is deleted after 2 hours. |
| Billing records (`familyBilling`, `purchaseBindings`) | Untouched. None exist without billing; a billing obligation blocks deletion. |

## 5. New error codes

All are non-retryable:
- `OWNER_CANNOT_LEAVE`
- `MEMBER_NOT_FOUND`
- `CANNOT_REMOVE_OWNER`
- `RECENT_SIGN_IN_REQUIRED`
- `ACCOUNT_DELETION_BLOCKED`

## 6. Unchanged

- **Firestore rules:** they already require an `ACTIVE` membership in an `ACTIVE` family; R2 adds test cases only.
- **Families:** the 48-hour invites and the six-member limit.
- **App Check:** the existing boundaries.
- **Release isolation:** contract v2.
