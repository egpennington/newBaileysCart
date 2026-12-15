# BC-RET-01: contract amendment for item operations (`operationCreatedAtMs`, `OPERATION_EXPIRED`)

**Approval:** Project Lead (penguinPrime), BC-RET-01 architecture approval (D-1, P-1 to P-6) and "PL Implementation Authorization — BC-RET-01" (2026-12-14); final contract by CipherMuse in the BC-RET-01 implementation handoff; future tolerance changed from 5 minutes to 1 hour by "BC-RET-01 — PL Final Correction Authorization" (F-1, CipherMuse recommendation, PL ratified).
**Status:** ratified contract text. **Effective only when BC-RET-01 is implemented, verified (FORGE, GAI D4) and merged.**
**Amends:** `docs/specs/R-04/API_SPEC_v0.4_CANONICAL.md`, rows `items.add`, `items.edit` and `items.delete` (including the BC-UX-01 conditional delete), the `items.undoDelete` command of the same family, and `docs/specs/R-04/BaileysCart_R04_Authorization_Error_Matrix_v0.4.md`. Both stay byte-identical; this document records the changes. It also supersedes PL D-9 ("no cutoff" for aged operations, `Outbox.kt`).

**Customer requirement (Operation Packraft):** a pending offline change is synchronized automatically only while it is less than 21 days old, counted from its own creation time. At 21 days it expires and is never submitted automatically; the person adds it again if still needed.

**Permanent product invariant (Operation Detector):** grocery intentions may expire before synchronization. A synchronized grocery item never expires simply because time has passed. The 21-day operation boundary and the 37-day idempotency boundary never apply to shopping-item age.

## 1. New request field

| Field | Commands | Rule |
|---|---|---|
| `operationCreatedAtMs` | `items.add`, `items.edit` (including check-state changes), `items.delete` (including `ifChecked: true`), `items.undoDelete` | **Required.** Integer Unix epoch milliseconds: the original creation time of the operation on the device. Set once, preserved across retries and restarts, never derived from an item's age. Part of the canonical request (request hash). |

Missing: `VALIDATION_FAILED` (`operationCreatedAtMs`, `MISSING`). Not a positive safe integer: `VALIDATION_FAILED` (`operationCreatedAtMs`, `MALFORMED`). Both are found during request validation, before anything is read. No other command accepts the field (strict requests: elsewhere it is `UNKNOWN_FIELD`).

## 2. Server processing order

1. Request structure (including the field's presence and type) and authentication.
2. Current account and family authorization (family exists, ACTIVE membership).
3. The existing idempotency lookup and request-matching safeguard (same `opId` with a different request: `IDEMPOTENCY_KEY_REUSED`).
4. A matching committed operation returns its stored response, without mutation, at any age while its record exists.
5. For an operation without a matching committed response: the timestamp and age are judged against authoritative server time.
6. The existing authorized transactional mutation, with its idempotency record in the same transaction.

**Exact implemented order (F-2).** Steps 2 to 4 are the existing gate (`gateMemberMutation`, `familySync.ts`), unchanged by this amendment:

| # | Implemented check | Refusal |
|---|---|---|
| a | Request structure, field presence and type (incl. `operationCreatedAtMs`), authentication, verified email | `VALIDATION_FAILED` / `UNAUTHENTICATED` |
| b | One transactional read of: the caller's own idempotency record, the family, the caller's membership, `listMeta`, the item | — |
| c | Request-mismatch check: the caller's own record for this `opId` exists with a different command or request hash | `IDEMPOTENCY_KEY_REUSED` (no details) |
| d | Family exists and the caller is a member | `NOT_FOUND` (same as a missing family) |
| e | Membership is ACTIVE | `MEMBERSHIP_REVOKED` |
| f | Matching committed record: return its stored response, no mutation | — |
| g | Family epoch | `STALE_EPOCH_REJECTED` |
| h | Lifecycle and access mode | lifecycle errors / `READ_ONLY` |
| i | Age against server time (this amendment) | `VALIDATION_FAILED` (`IN_THE_FUTURE`) / `OPERATION_EXPIRED` |
| j | Mutation with its idempotency record, same transaction | — |

The request-mismatch check (c) precedes membership (d, e), as before this amendment. It cannot disclose family information, stored responses or another account's data, write anything, or bypass authorization:
- The idempotency record is keyed by the **caller's own** user ID and `opId`; another account's records are never read.
- It returns a fixed error with no details, and only tells callers that they used their own `opId` before; the family documents read alongside are not consulted.
- It only refuses. The transaction throws, so nothing is written, and the only path to a stored response (f) and to any mutation (j) runs after d and e.
- A revoked member resending the identical request still gets `MEMBERSHIP_REVOKED`, never the stored reply.

Evidence: emulator tests "authorization comes before any stored reply" and "F-2: the reuse check before membership discloses nothing, writes nothing and never bypasses revocation" (`retention.test.ts`).

## 3. Age rule and new error

With `now` the server's time in the transaction:

| Condition | Result |
|---|---|
| `operationCreatedAtMs − now > 3,600,000` (more than 1 hour ahead; exactly 1 hour is accepted) | `VALIDATION_FAILED` (`operationCreatedAtMs`, `IN_THE_FUTURE`). Nothing written. |
| `now − operationCreatedAtMs ≥ 1,814,400,000` (21 days) | **`OPERATION_EXPIRED`**. Nothing written: no business data and no idempotency record. |
| otherwise | processed as before |

| Code | Canonical | Retryable | Meaning |
|---|---|---|---|
| `OPERATION_EXPIRED` | `failed-precondition` | no | The offline change is 21 days old or more and was never applied. Terminal; never retried automatically. |

Idempotency retention stays 37 days (PL-8). Because the server refuses every uncommitted operation 21 days old or more, a replay after its idempotency record has been physically cleaned up (37 days or more) cannot apply: a lost-response operation can't overwrite newer family state after the retry window.

## 4. Limitation of device-supplied creation times

The server can't establish the true creation time of an offline operation whose device clock was already wrong when the operation was made.
- A clock that was **ahead** by more than 1 hour is caught by the tolerance. One ahead by up to an hour is accepted: the operation looks up to an hour younger and stays sendable up to an hour longer (at most 21 days + 1 hour, still well under the 37-day idempotency retention).
- A phone whose clock is **more than 1 hour fast** can't detect this itself. Each item change it sends is refused with `VALIDATION_FAILED` and named on the list's problem lines (never silently dropped, never resent); the person can add it again once the clock is corrected.
- A clock that was **behind** makes the operation look older: it expires early (fails safe; an intention is lost, never a stale overwrite).
- Deliberate clock manipulation can only affect the person's own changes. Authorization, membership, revocation, epoch and family isolation never depend on this value.

## 5. Client behaviour (Android)

- Each pending operation stores its creation time once (Room schema v5, column `createdAtWall`; additive migration from v4, no destructive fallback). Operations stored before v5 have unknown age and expire.
- Before anything is sent or shown, every unsent operation 21 days old or more, of unknown age, or dated more than 1 hour ahead of the device clock (the clock was moved back after the change was made) is parked (`QUARANTINED_AGED`, the state PL D-9 had left inactive); operations that depend on it are blocked. Each operation is judged on its own age.
- Expired operations are never sent. Their optimistic changes disappear and the list shows the family's current values; already synchronized items are never removed.
- `OPERATION_EXPIRED` from the server is terminal and handled the same way.
- One notice, shown once and cleared by the next change on the phone (no recovery screen, no history): "Some older offline changes have expired. Check your shopping list and add anything you still need."
- Debug builds only: a clock offset for the emulator journeys (PL P-5), absent from release builds (`scripts/check-release-isolation.sh`).

## 6. Idempotency cleanup

Physical deletion of idempotency records at `retainUntil` is implemented and tested but OFF (`IDEMPOTENCY_CLEANUP_ENABLED = false`). Activation needs its own PR, independent verification, FORGE and explicit PL authorization, and must not precede this amendment's enforcement in any hosted environment (P-6).
