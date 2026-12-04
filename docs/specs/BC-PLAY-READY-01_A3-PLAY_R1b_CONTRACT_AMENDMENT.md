# A3-PLAY (R1b subset): contract amendment

**Milestone:** BC-PLAY-READY-01 R1b (core family experience).
**Approval:** Project Lead, 2026-12-03 (decision B3).
**Scope:** local Firebase Emulator Suite only (Gate C closed).

This amends API v0.4 for R1b only. The `account.delete` part of A3-PLAY is deferred to R2 and is not specified here.

## 1. Changed value

| Item | Before | After |
|---|---|---|
| Invite lifetime (`invites.create` → `expiresAt`) | 24 hours (API v0.4 placeholder) | **48 hours** from creation, server time. A replay never extends it. |

`invites.create` and `invites.accept` are otherwise unchanged: single use, owner-only creation, the six-member limit, a verified email at accept, and one `INVITE_INVALID` for unknown, used, expired and stale codes.

## 2. New callables

Every callable uses the API v0.4 envelope, strict request validation (unknown keys are refused) and the same App Check rule as every other callable: enforced everywhere except the Functions emulator with a `demo-` project.

### `account.setProfile` (export `accountSetProfile`)

| | |
|---|---|
| Request | `{apiVersion, opId, payload: {displayName}}` |
| Response | `{displayName}` (trimmed) |
| Caller | Signed in. A verified email is **not** required. |
| Rules | PL-5 display-name rules: 1–50 characters after trimming, no control, format or separator characters. Duplicates are allowed. Writes only `users/{uid}.displayName` and `profileUpdatedAt`. Idempotent by `opId`: a replay returns its original result and never overwrites a later name. |

### `members.list` (export `membersList`)

| | |
|---|---|
| Request | `{apiVersion, familyId}` (an `opId`, if supplied, must be a UUID v4) |
| Response | `{members: [{displayName, role, isSelf}]}`, owner first, then by join time |
| Caller | Signed in with a verified email, and an **ACTIVE** member of the family |
| Rules | Returns no uid, email or other account field. A member without a usable name has `displayName: null`. A non-member, an unknown family or a family that is not ACTIVE gets `NOT_FOUND`; a member whose membership ended gets `MEMBERSHIP_REVOKED`. Writes nothing. |

### `invites.preview` (export `invitesPreview`)

| | |
|---|---|
| Request | `{apiVersion, code}`: the normalized 16-character Crockford code |
| Response | `{familyName, inviterName, expiresAt}` (either name may be `null`) |
| Caller | Signed in. A verified email is **not** required (verification is required at join, AC-1). |
| Rules | Returns no family ID, uid or email. Unknown, used, expired, stale-epoch, non-ACTIVE and full families all return the same `INVITE_INVALID`. The invite is never consumed or changed. |
| Rate limit | 10 attempts per rolling hour per account, counted before the code is evaluated, so valid and invalid attempts cost the same. Beyond it: `RATE_LIMITED`. The record (`invitePreviewThrottles/{uid}`) is server-only. |

## 3. Data and rules

- **New fields:** `users/{uid}.displayName` and `profileUpdatedAt`.
- **New collection:** `invitePreviewThrottles/{uid}` (`attemptsAtMillis`, `updatedAt`).
- **Firestore rules are unchanged.** Clients read only `listItems` and `listMeta`. Profiles, members, invites and throttle records stay server-only, reached through callables.

## 4. Evidence

- Emulator tests: `backend/functions/test/emulator/r1bFamilyExperience.test.ts`.
- Wire tests: `backend/functions/test/e2e/familySync.test.ts` ("R1b callables over the wire").
- Unit tests: `backend/functions/test/unit/r1bContract.test.ts` and `invitePolicy.test.ts`.
- Verity: PL-PP-WP03-52.
