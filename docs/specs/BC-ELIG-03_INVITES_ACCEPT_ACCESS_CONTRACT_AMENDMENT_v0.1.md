# BC-ELIG-03 — Invitation Acceptance Access Protection

**Project:** Bailey's Cart  
**Organization:** Pennington Labs  
**Work package:** BC-LEGAL-02 / WP-C  
**Version:** 0.1  
**Date:** 2026-12-17  
**Author:** CipherMuse — Strategic Intelligence Division  
**Status:** RATIFIED by penguinPrime, December 17, 2026  
**Governing workflow:** Pennington Labs Engineering Workflow v2.3

## 1. Purpose

Implement ratified decision D-ELIG-3 by preventing new membership acceptance into a read-only family without consuming the prospective member's free-trial eligibility.

This amendment supplements the existing API v0.4 canonical specification, A3-PLAY eligibility contract amendment, R1b contract amendment and authorization error matrix.

## 2. Governing customer principle

A customer must not lose eligibility for their own free trial merely because they attempted to accept an invitation into a family whose trial has already ended.

Eligibility must be protected through server-side enforcement, not solely through client-side warnings.

## 3. Scope

In scope:

- Server-side invitation acceptance.
- Access-mode validation.
- Domain error contract.
- Android invitation error presentation.
- Transaction integrity.
- Eligibility preservation.
- Idempotent replay preservation.
- Verity verification.
- Associated contract and decision records.

Out of scope:

- Invitation preview API expansion.
- Billing and subscription implementation.
- Trial duration changes.
- Eligibility policy redesign.
- Existing membership removal.
- Database migrations.
- New collections or indexes.
- Firestore rules changes.
- Hosted deployment.

## 4. Authoritative access decision

The `invites.accept` handler SHALL evaluate the family's access mode using the existing canonical `accessModeFor` function.

The decision SHALL use authoritative server time captured inside each transaction attempt.

The implementation SHALL NOT independently compare the trial expiration timestamp as a substitute for the canonical access-mode function.

### 4.1 Access-mode disposition

| Access mode | Required disposition |
|---|---|
| READ_WRITE | Continue existing acceptance validation |
| READ_ONLY | Refuse with INVITE_FAMILY_READ_ONLY |
| NONE or unexpected state | Fail closed using the applicable existing error contract |

An otherwise ACTIVE family with missing required trial information SHALL fail closed with INTERNAL.

No membership or eligibility mutation is permitted in that condition.

### 4.2 Exact expiration boundary

For a family governed by the existing free-trial policy:

- Before trialEndsAt: READ_WRITE.
- At trialEndsAt: READ_ONLY.
- After trialEndsAt: READ_ONLY.

Future commercial access restoration SHALL remain governed by the canonical access-mode function.

No billing implementation is authorized by this amendment.

### 4.3 Transaction decision time

The authoritative decision time SHALL be the server timestamp captured within the transaction attempt that successfully commits.

A transaction attempt beginning before expiration and committing afterward without a retry MAY complete successfully if all acceptance conditions were satisfied at its authoritative decision time.

If contention causes a retry, the new attempt SHALL obtain a fresh authoritative timestamp and reevaluate access.

A retry occurring at or after expiration SHALL refuse acceptance when the resulting access mode is READ_ONLY.

This defines transaction-attempt semantics rather than guaranteeing enforcement against the eventual database commit timestamp.

This boundary disposition was explicitly ratified by the Project Lead on December 17, 2026.

## 5. Validation and error precedence

Existing authentication, email verification, account-deletion protection, request validation and idempotency checks SHALL remain intact.

After the existing idempotency replay path, acceptance SHALL follow this order:

1. Obtain authoritative transaction-attempt time.
2. Validate invitation existence and consumption state.
3. Validate invitation expiration.
4. Validate family existence, lifecycle and invitation epoch.
5. Validate that the caller is not already an active member or owner.
6. Evaluate canonical family access mode.
7. Validate family capacity.
8. Perform existing eligibility reads and acceptance writes.

| Condition | Result |
|---|---|
| Invalid, expired or consumed invitation | INVITE_INVALID |
| Invalid family lifecycle or epoch | INVITE_INVALID |
| Existing active member or owner | ALREADY_MEMBER |
| Valid invitation into READ_ONLY family | INVITE_FAMILY_READ_ONLY |
| Unexpected access state after prior validation | INTERNAL |
| READ_WRITE family at capacity | FAMILY_FULL |
| All acceptance conditions satisfied | Existing success contract |

Existing idempotency replay and mismatch behavior SHALL retain its established precedence.

## 6. New domain error

**Code:** INVITE_FAMILY_READ_ONLY  
**Canonical classification:** failed-precondition  
**Retryable:** false  
**Server message:** Family is read-only.  
**Details:** Empty.

The error SHALL NOT expose additional family information, account information, eligibility records or billing state.

The error SHALL NOT trigger membership revocation or account-cache purge behavior.

## 7. Mutation prohibition

A refusal under INVITE_FAMILY_READ_ONLY SHALL produce no business-data mutation.

Specifically:

- No invitation consumption.
- No membership creation or modification.
- No reverse membership edge creation or modification.
- No membershipAccepted eligibility fact.
- No eligibility hold or record mutation.
- No user eligibility-field mutation.
- No list metadata mutation.
- No idempotency success record.
- No grocery data mutation.

The invitation SHALL remain subject to its existing expiration and retention policies.

Ordinary platform diagnostic activity is outside the business-data mutation guarantee and remains subject to existing privacy and logging requirements.

## 8. Idempotent replay

A previously committed invitation acceptance SHALL retain its existing replay behavior.

An acceptance legitimately committed before expiration whose response was lost SHALL NOT be retroactively refused merely because the family is now read-only.

Existing replay conditions, including active membership validation and request-hash matching, SHALL remain unchanged.

A replay SHALL NOT create a second membership or record an additional eligibility fact.

## 9. Android customer experience

The Android join flow SHALL recognize INVITE_FAMILY_READ_ONLY and present the following approved copy.

**Heading**

This family's trial has ended

**Message**

This family can't accept new members right now because its free trial has ended.

This invitation has not affected your eligibility for your own free trial.

The presentation SHALL NOT:

- Guarantee that the customer is independently eligible.
- Suggest purchasing an unavailable subscription.
- Automatically retry the refused acceptance.
- Imply that the invitation was consumed.
- Suggest that requesting another invitation will immediately resolve the family's read-only status.

Older-client handling SHALL be verified to remain safe and non-retryable.

## 10. Verification requirements

### D1 — Unit

Verify access-mode handling, error precedence, error classification, customer copy and legacy-client fallback.

### D2 — Integration

Verify actual transaction behavior using the Firebase emulators, including before-and-after document comparisons.

### D3 — End-to-end

Execute a customer journey in which:

1. An owner creates a trial family.
2. The owner issues an invitation before expiration.
3. The family's trial expires.
4. An otherwise eligible customer attempts acceptance.
5. The customer receives the approved refusal message.
6. No membership or eligibility mutation occurs.
7. The customer successfully creates their own trial family.

### D4 — Independent verification

GAI SHALL independently challenge transaction integrity, time-boundary semantics, error precedence, mutation completeness, eligibility preservation, replay behavior, customer-facing accuracy, regression safety and evidence sufficiency.

## 11. Mandatory acceptance scenarios

| ID | Scenario | Expected result |
|---|---|---|
| C-01 | Acceptance before expiration | Success |
| C-02 | Acceptance exactly at expiration | Read-only refusal; no mutation |
| C-03 | Acceptance after expiration | Read-only refusal; no mutation |
| C-04 | Expired invitation | Existing invalid-invite error |
| C-05 | Consumed invitation | Existing invalid-invite error |
| C-06 | Concurrent acceptance | Existing single-winner integrity |
| C-07 | Transaction retry crosses expiration | Fresh decision; refusal |
| C-08 | Successful acceptance response lost | Existing successful replay |
| C-09 | Previously ineligible recipient | Existing ineligibility unchanged |
| C-10 | Eligible recipient refused, then creates family | Trial granted under existing rules |
| C-11 | Closed family or epoch mismatch | Existing invalid-invite error |
| C-12 | Simulated restored READ_WRITE access | Acceptance permitted |
| C-13 | ACTIVE family with missing trial information | INTERNAL; no mutation |
| C-14 | Pre-expiration attempt commits after expiration without retry | Success under ratified attempt-time semantics |
| C-15 | Existing member of read-only family | ALREADY_MEMBER |
| C-16 | Read-only family at capacity | INVITE_FAMILY_READ_ONLY |
| C-17 | Legacy Android client receives new code | Safe non-retryable fallback |

## 12. Verity and negative controls

CODI SHALL allocate ProofPoints and negative controls from the canonical register only after implementation authorization.

The proposed starting identifiers are PL-PP-WP03-107 and NC-289. These identifiers remain unallocated until confirmed against the implementation baseline.

Negative controls SHALL use the hardened runner with mutation-specific assertion binding and verified restoration.

Mandatory mutation coverage includes:

- Removal of the read-only guard.
- Eligibility mutation on refusal.
- Replacement of canonical access-mode evaluation with direct expiration comparison.
- Incorrect error precedence.
- Timestamp capture outside the transaction callback.
- Failure to reject missing trial information.

Additional controls SHALL be introduced where necessary to demonstrate the approved properties.

## 13. Regression requirements

Preserve all existing RET-01 and RET-S7 safety properties, item-operation age enforcement, committed-operation replay behavior, eligibility accounting, invitation lifecycle behavior, account-deletion protection and access isolation.

The shared familySync.ts source location makes RET regression mandatory.

FORGE classification SHALL be FULL.

FORGE execution SHALL NOT substitute for D3 or D4 verification.

## 14. Deployment boundaries

This amendment does not authorize hosted changes.

Any future deployment SHALL follow the approved RET-S7 deployment sequence.

The 21-day operation-age enforcement must be verified on all four applicable hosted item commands before scheduled lifecycle cleanup is deployed or activated.

Hosted trial-boundary verification requires a separately approved safe procedure.

## 15. Engineering authorization

Ratification of this amendment establishes the contract only.

Implementation, testing, commits, pushes, pull requests, merges, hosted execution, production deployment and beta distribution remain subject to separate Project Lead authorization.

**END OF RATIFIED AMENDMENT**
