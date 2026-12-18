# Bailey's Cart — R-04 Authorization & Error Matrix v0.4
**Project:** Bailey's Cart / newBaileysCart  
**Author:** CipherMuse  
**Status:** CONSOLIDATED FOR PROJECT LEAD RATIFICATION REVIEW — NOT RATIFIED  
**Authority:** Project Lead approves architecture, Gate C, merges and release.  
**Evidence:** Source files mounted for review; no Git checkout/SHA verified. No implementation, provisioning, tests, or deployment authorized. All Verity ProofPoints `NOT_RUN`.  
**Workflow:** Pennington Labs Engineering Workflow v2.4.  
**Source hierarchy:** `API_SPEC_v0.2.md`; `API_SPEC_v0.3_REV1_RATIFIED_COPY.md` (filename/header status discrepancy); `API_SPEC_v0.3_RATIFIED_ADDENDUM_P4D10_P4D11_v0.1.md`; `ARCHITECTURE_v1.1.md`; `newBaileysCart_PRD_v1.0_GAI_Review.md`; R-04 candidates; `GAI_R04_Contract_Reconciliation_Review_Report.md`; explicit PL Decisions 33–47. Existing source conflicts are flagged, not erased.  

> **Controlled amendment A2-D1D4 (Project Lead approved D-1–D-4, 2026-11-05).** This file was ratified as part of the R-04 v0.4 baseline with SHA-256 `1890c589bc07caa8ee934e7bcedb1addc21081bb73ceaebc2ddcad3b2c4c8498` (`R04_PROJECT_LEAD_RATIFICATION_RECORD_APPROVED.md`). Those ratified bytes are preserved unchanged at `develop@bdcbd9783c4a7d5859637fed542ecb6ef445cb7d` (git blob `8fd593de91c4e0aaab3eac1f6e3ba0c800a0140a`). The header lines above predate ratification and are kept as they were. The only changes made by A2-D1D4 are this notice, the row marked **[A2-D2]**, and the section "A2 controlled amendment D-1–D-4" at the end of this file. The amendment is recorded in `docs/decisions/DECISION_REGISTER.md` v1.13 (WP03-A2-D1D4). The companion text is in `API_SPEC_v0.4_CANONICAL.md`.

> **Controlled amendment BC-ELIG-03 (Project Lead ratified BC-ELIG-03 v0.1, 2026-12-17; D-ELIG-3).** The only changes made by BC-ELIG-03 are this notice and the section "BC-ELIG-03 controlled amendment: invites.accept access" at the end of this file. The earlier rows for `invites.accept` are kept as they were; where they differ, the BC-ELIG-03 section governs `invites.accept`. Normative text: `docs/specs/BC-ELIG-03_INVITES_ACCEPT_ACCESS_CONTRACT_AMENDMENT_v0.1.md` (SHA-256 `9310ab292544c60e17dcd7f13fb5c8eff3b8f9cb50b4215969726a693aa43a1c`). Recorded in `docs/decisions/DECISION_REGISTER.md` v1.38 (BC-ELIG-03).

**Error labels are candidate domain codes, not verified Firebase callable status mappings.** Authentication, current authorization, lifecycle, epoch, entitlement and idempotency checks must avoid protected-data leakage; exact precedence for historical opId replay OPEN.

| Operation / condition | Actor / state | Outcome or candidate code | Side effects / retry |
|---|---|---|---|
| `families.create` eligible first owner | Verified UID, no nonterminal owned family | Trial family created, 21-day server timestamps | Atomic trial claim; same opId same result |
| `families.create` trial used | Verified UID, no owned family | `UNENTITLED_AWAITING_PAYMENT`, familyId reserved | No cart access or automatic charge; safe retry |
| `families.create` already owns/reserves | UID owns nonterminal family | `OWNER_ALREADY_HAS_FAMILY` | None; does not prevent other memberships |
| `families.create` unverified | Unverified UID | `EMAIL_VERIFICATION_REQUIRED` | No family or trial claim |
| `account.getSession` | Authenticated UID | Owned family + joined families only | No foreign billing or family data |
| `invites.accept` valid | Verified invited UID, even if member elsewhere | Fresh membership | Atomic consume; no trial impact |
| `invites.accept` unverified | Unverified UID | `EMAIL_VERIFICATION_REQUIRED` | Invite remains intact |
| `invites.accept` closing family | Pending/closing/deletion family | `FAMILY_CLOSING` or `INVITE_INVALID` (mapping OPEN) | No membership |
| `invites.accept` expired/consumed | Invalid invite | `INVITE_EXPIRED` / `INVITE_CONSUMED` | No membership; no existence leak |
| `invites.create/revoke` | Current owner, ACTIVE, epoch matches | Success | Old invites never revived after restore |
| `members.leave` | Current non-owner member | Success | Remove only target family; purge on device detection |
| `members.leave` | Owner | `OWNER_CANNOT_LEAVE` | None |
| `members.leave` | Closing/pending family | `FAMILY_CLOSING` | None; membership already inaccessible |
| `members.remove` | Owner, current epoch | Revocation | Immediate server denial; local purge on detection |
| `members.remove` | Non-owner | `OWNER_REQUIRED` | None |
| `billing.verifyPurchase` | Owner, unentitled reservation, valid verified token | Activate family entitlement | Token bound once to UID/family; idempotent |
| `billing.verifyPurchase` | Non-owner | `OWNER_REQUIRED` | None; no token details |
| `billing.verifyPurchase` | Pending/closing/deletion family | `FAMILY_CLOSING` | No entitlement grant; provider outcome must still be reconciled |
| `billing.verifyPurchase` | Provider pending/invalid token | `PURCHASE_NOT_VERIFIED` | No entitlement; reconciliation as needed |
| `billing.verifyPurchase` | Token already bound elsewhere | `PURCHASE_ALREADY_BOUND` | No entitlement; audit |
| `billing.getStatus` | Current active member | Minimal access mode | Owner alone gets billing controls |
| `items.*` | Current member, ACTIVE, writable, epoch matches | Existing item semantics | Server transaction and dedup |
| `items.*` | Expired subscription | `ENTITLEMENT_READ_ONLY` | Preserve pending ops for eligible future replay |
| `items.*` | Stale epoch after restore | `STALE_EPOCH_REJECTED` | None; quarantine, no auto retarget |
| `items.*` | Revoked member | `MEMBERSHIP_REVOKED` / privacy-safe `FORBIDDEN` | None; no replay or cached success disclosure |
| Family list read | Current member, ACTIVE, expired entitlement | Read-only data | No mutations |
| Family list read | Any actor, pending/closing/deletion | `FAMILY_CLOSURE_PENDING` / `FAMILY_CLOSING` | No list data, including owner |
| `families.close` | Original owner, ACTIVE, confirmed, online | `CLOSURE_PENDING_BILLING` | Immediate access restriction; durable cancellation saga |
| `families.close` duplicate same op | Original owner | Existing pending/completed result | No duplicate provider cancellation |
| `families.close` same opId changed payload | Authenticated UID | `IDEMPOTENCY_KEY_REUSED` | None |
| `families.getClosureStatus` | Original owner, closure state | Sanitized status/deadline | No raw billing details |
| Billing cancellation uncertain | Pending state | Pending status / `BILLING_PROVIDER_UNAVAILABLE` | Durable retries; no recovery clock |
| Billing cancellation confirmed | Pending state | `CLOSING`, 30-day UTC deadline | Server-authoritative transition |
| `families.restore` | Owner, pending cancellation | `CLOSURE_CANCELLATION_IN_PROGRESS` | No state/epoch/billing change |
| `families.restore` | Owner, CLOSING before deadline | Owner-only restore | Atomic epoch increment; no member/billing/old queue revival |
| `families.restore` | Former member | `OWNER_REQUIRED` (`permission-denied`, HTTP 403) **[A2-D2]**; ratified text was `FORBIDDEN` | None; no cached result or family metadata disclosed |
| `families.restore` | Owner, deadline passed/deletion pending | `CLOSURE_RECOVERY_EXPIRED` | None |
| `account.requestDeletion` | Verified account owner | Durable deletion request/saga | Joins/leaves and billing reconcile; retention OPEN |
| `items.add` canonical duplicate | Current authorized member | Satisfied without second item | Dependent operations do not retarget |
| `items.edit` rename collision | Current authorized member | `DUPLICATE_NAME_EXISTS` | Both original items preserved |
| `items.edit` after delete | Current authorized member | `ITEM_NOT_FOUND` | No resurrection |
| `items.clearConfirmed` stale confirmation | Current authorized member | `CONFIRMATION_EXPIRED` or skipped versions | No deletion of new/changed items |
| Unsupported API/canon version | Any mutation | `API_VERSION_UNSUPPORTED` / `CANON_VERSION_UNSUPPORTED` | None; queue retained for upgrade |
| Offline op >=21 days or age uncertain | Client | Local `REVIEW_REQUIRED` | No automatic replay |
| Network outage | Authorized status unknown | Transport `UNAVAILABLE` | Retry identical opId/payload with jitter; not revocation |

**Outstanding:** Firebase transport codes, `OWNER_ALREADY_HAS_FAMILY` naming, invite privacy/error precedence, owner claim release, pending purchase expiry, epoch/idempotency order, closure retention, account deletion and provider verification. No executable tests run.

---

## R-04 Decisions 46–47 — Integrated normative amendments

> **Integration notice (Decisions 46–47):** The following consolidated normative section incorporates the GAI delta-PASS addendum. Where older candidate language in this document says a 24-hour reservation TTL, waiver endpoint, or ownership release is merely proposed/open, the later D46–D47 section controls the policy and lifecycle behavior. Exact provider/transport implementation details remain open. This file is not yet ratified.

## D. Authorization/error matrix v0.3 additions
| Operation/scenario | Actor | State | Expected disposition | Side effects |
|---|---|---|---|---|
| `families.create` idempotent retry | Verified owner | Unexpired reservation | Same `familyId` and original expiry | No extension or duplicate |
| Start checkout | Owner | Expired reservation | `RESERVATION_EXPIRED` (candidate) | No new purchase attempt |
| Purchase settles after expiry | Original owner | Reconciliation hold | Pending reconciliation / provider-authoritative resolution | No orphaned token or cross-family activation |
| `families.waiveRecovery` | Non-owner | Any | `OWNER_REQUIRED` | None |
| `families.waiveRecovery` | Owner | `ACTIVE` | `CLOSURE_NOT_ELIGIBLE_FOR_WAIVER` (candidate) | None |
| `families.waiveRecovery` | Owner | `CLOSURE_PENDING_BILLING` | Durable waiver intent; pending cancellation | No early ownership release or recovery |
| `families.waiveRecovery` | Owner | `CLOSING` | Irreversible nonrecoverable transition | No cart or billing reactivation |
| `families.restore` | Owner | Waiver accepted | `RECOVERY_ALREADY_WAIVED` (candidate), except pending-cancellation precedence remains `CLOSURE_CANCELLATION_IN_PROGRESS` | None |
| `families.waiveRecovery` | Owner | Stale epoch | `STALE_EPOCH_REJECTED` | None |
| New `families.create` after waiver | Same UID | Billing unresolved or ownership not released | `OWNER_ALREADY_HAS_FAMILY` | None |

### Additional validation dimensions
- Authentication/owner authorization, immutable operation identity, current epoch, lifecycle state, and provider verification must be evaluated transactionally without leaking cross-family information. Final ordering and Firebase callable transport mappings are open W-01/W-02.
- Waiver accepted during cancellation pending must deny restore; the externally visible code follows D44 pending-cancellation precedence until cancellation is verified.
- All ten rows above are specification expectations, **not executed tests**.

---

## A2 controlled amendment D-1–D-4

> **Amendment notice (A2-D1D4).** These rows record the Project Lead decisions D-2 and D-3 (2026-11-05). The normative text is in `API_SPEC_v0.4_CANONICAL.md` §5 [A2-D1], §8 [A2-D3] and its "A2 controlled amendment D-1–D-4" section. Transport mappings are the Firebase callable canonical codes used by the Substage 3A implementation (`backend/functions/src/contract/errors.ts`). The rows are specification expectations, not newly executed tests.

**D-2 correction.** In the ratified text, the row "`families.restore` / Former member" gave `FORBIDDEN`. PL D-2 replaces this with `OWNER_REQUIRED` (`permission-denied`, HTTP 403, `retryable: false`), which keeps the owner-only contract consistent. Every authenticated, verified non-owner of an existing family receives `OWNER_REQUIRED` from `families.close`, `families.getClosureStatus`, `families.restore` and `families.waiveRecovery`. This includes current members, former members and unrelated users. The rejection causes no state change and discloses no cached result, family metadata or purchase token. `FORBIDDEN` keeps its other uses (for example the privacy-safe `items.*` row for a revoked member).

| Operation/scenario | Actor | State | Expected disposition | Side effects |
|---|---|---|---|---|
| `families.restore` | Former member, or any non-owner | Any | `OWNER_REQUIRED` (`permission-denied`, 403) | None |
| `families.restore` | Owner | `ACTIVE` or `UNENTITLED_AWAITING_PAYMENT` (not in closure) | `FAMILY_NOT_CLOSED` (`failed-precondition`, 400, `retryable: false`) | No state, epoch, billing or token change |
| `families.restore` exact committed replay | Owner, re-verified | Epoch advanced since the original commit | Original cached result (D-1) | No further mutation or epoch advancement |
| `families.prepareLifecycleConfirmation` (**PLANNED**, not implemented) | Non-owner | Any | `OWNER_REQUIRED` | No token issued |

---

## BC-ELIG-03 controlled amendment: invites.accept access

> **Amendment notice (BC-ELIG-03).** These rows restate, for `invites.accept`, the precedence and dispositions of the ratified contract amendment `BC-ELIG-03_INVITES_ACCEPT_ACCESS_CONTRACT_AMENDMENT_v0.1.md` §4–§8. That document governs. After the existing idempotency replay, the order is: server time of the transaction attempt; invite existence and consumption; invite expiry; family existence, lifecycle and epoch; already a member or the owner; canonical `accessModeFor`; capacity; eligibility reads and writes.

| Operation/scenario | Actor | State | Expected disposition | Side effects |
|---|---|---|---|---|
| `invites.accept` unknown, consumed or expired invite | Verified UID | Any family state | `INVITE_INVALID` (`not-found`, `retryable: false`) | None |
| `invites.accept` family not ACTIVE or epoch mismatch | Verified UID | Closing, deletion-pending or stale epoch | `INVITE_INVALID` | None |
| `invites.accept` caller already ACTIVE member or owner | Member or owner | Any access mode | `ALREADY_MEMBER` (`failed-precondition`, `retryable: false`) | None |
| `invites.accept` valid invite | Verified UID | ACTIVE, access mode `READ_ONLY` (at or after `trialEndsAt`, server time of the attempt) | `INVITE_FAMILY_READ_ONLY` (`failed-precondition`, `retryable: false`, message "Family is read-only.", empty details) | **None:** invite not consumed; no membership, reverse edge, `membershipAccepted`, eligibility record or user field change; no list metadata; no idempotency record. No revocation or local purge on the client. |
| `invites.accept` valid invite | Verified UID | ACTIVE with missing trial information (access mode `NONE`), or any other unexpected access state | `INTERNAL` (fail closed) | None |
| `invites.accept` valid invite | Verified UID | ACTIVE, `READ_WRITE`, six active members | `FAMILY_FULL` | None |
| `invites.accept` valid invite | Verified UID | ACTIVE, `READ_WRITE` | Fresh membership | Atomic consume; `MEMBERSHIP_ACCEPTED` recorded (A3-PLAY ELIG) |
| `invites.accept` exact committed replay | Same UID, same `opId` and request | Membership still ACTIVE; family now `READ_ONLY` | Original cached success | No further mutation; never retroactively refused |
| `invites.accept` attempt that decided before `trialEndsAt` and commits after it without a retry | Verified UID | — | Success (§4.3 transaction-attempt semantics) | As for a fresh membership |
| `invites.accept` retry after contention | Verified UID | Retry at or after `trialEndsAt` | Fresh server time; `INVITE_FAMILY_READ_ONLY` | None |
