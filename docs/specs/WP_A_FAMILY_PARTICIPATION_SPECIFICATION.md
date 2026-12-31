# WP-A family participation: consolidated implementation specification

**Authority and inputs**
- Authority: "GEP-001 Final Architecture Reconciliation" (PL, 2026-12-21). Specification only.
- **Revision r2 (CM-WPA-FAMILY-SPEC-01, CipherMuse ACCEPT WITH REQUIRED CHANGES):**
  - CM-FAM-01: age screen (§3.5);
  - CM-FAM-02: immediate revocation (§3.7.1);
  - CM-FAM-03: redemption recovery (§3.6);
  - CM-FAM-04: parental access (§3.7.2);
  - CM-FAM-05: adulthood (§3.7.3);
  - the TB-1 procedure (§8).
- **Revision r13 (CM-WPA-OPS-01-IMPL, 2026-12-26):** CM-WPA-OPS-01 conclusive operator outcomes (§15): server-time settlement, the run's conclusion record, Alternative A, a mutex-guarded append-only journal, and GAI-WPA-01. r12 is kept as `WP_A_FAMILY_PARTICIPATION_SPECIFICATION.r12.md`.
- **Revision r12 (CM-WPA-SLICE5-FINAL-01, 2026-12-24):** the two remaining Slice 5 safeguards (§14.6): CM-S5-03 an inconclusive readback keeps the operation unresolved and the subject locked; CM-S5-04 deleting the child or the guardian ends the support export request (D-S5-10). r11 is kept as `WP_A_FAMILY_PARTICIPATION_SPECIFICATION.r11.md`.
- **Revision r11 (CM-WPA-SLICE5-REVIEW-01, 2026-12-24):** Slice 5 reconciliation (§14.5): CM-S5-01 operation journal with readback and reconcile (D-S5-7), CM-S5-02 guardian identity through the in-app request (D-S5-8), D-S5-9 starvation-free adulthood completion. r10 is kept as `WP_A_FAMILY_PARTICIPATION_SPECIFICATION.r10.md`.
- **Revision r10 (CM-WPA-SLICE5-IMPL-01, 2026-12-23):** Slice 5, operational readiness (§14): MR-RT-1 for all seven retention categories, operator tools T-1 to T-3, deviations D-S5-1 to D-S5-6. r9 is kept as `WP_A_FAMILY_PARTICIPATION_SPECIFICATION.r9.md`.
- **Revision r9 (CM-WPA-SLICE4-REVIEW-01, 2026-12-23):** Slice 4 reconciliation (§13): CM-S4-01 age-group change gated and kept inside the under-13 cascade (D-S4-15, D-S4-16), CM-S4-02 release basis recorded (D-S4-17), CM-S4-03 MR-RT-1, CM-S4-04 operator tooling T-1 to T-3. r8 is kept as `WP_A_FAMILY_PARTICIPATION_SPECIFICATION.r8.md` (`7b752e95…`).
- **Revision r8 (CM-WPA-SLICE4-IMPL-01, 2026-12-23):** Slice 4 implemented locally (§12): re-invitation and rejoin, parental access and export (off), age group and adulthood (release paths off), child retention categories (all off); deviations D-S4-1 to D-S4-14; two defects found and fixed. r7 kept as `WP_A_FAMILY_PARTICIPATION_SPECIFICATION.r7.md` (`7a67ae93…`).
- **Revision r7 (CM-WPA-SLICE3-01, 2026-12-23):** assessment of the remaining engineering work (§11): re-invitation, parental access and export, transition to adulthood, retention and deletion; legally independent foundations separated from legally dependent behaviour; minimum scope and acceptance criteria 22 to 45. Assessment only. r6 kept as `WP_A_FAMILY_PARTICIPATION_SPECIFICATION.r6.md` (`dcfcf6cd…`).
- **Revision r6 (CM-WPA-SLICE2-IMPL-01, 2026-12-22):** Slice 2 (Android) implemented locally (§10). r5 is kept as `WP_A_FAMILY_PARTICIPATION_SPECIFICATION.r5.md` (`33f37a25…`).
- **Revision r5 (CM-WPA-SLICE1-REVIEW-01, 2026-12-22):** reconciliation of CipherMuse's full r4 review (§9.1): D1 dedicated key, D2 provenance, D3 durable intent, D6 self-deletion, D7 enumeration, D8 interrupted registration, D11 pending membership, D10; §8.5 corrected (TB1-OBS-01 OPEN; final TB-1 seal and cleanup). r4 is kept as `WP_A_FAMILY_PARTICIPATION_SPECIFICATION.r4.md` (`0fe332d3…`).
- **Revision r4 (CM-WPA-FAMILY-IMPL-01, 2026-12-22):** PL decisions RD-2 to RD-8 recorded (§6); Slice 1 backend implemented locally, with its deviations from r3 (§9). r3 is kept as `WP_A_FAMILY_PARTICIPATION_SPECIFICATION.r3.md` (`71b0773a…`).
- **Revision r3 (CM-WPA-TB1-01):** TB-1 results recorded (§5, §8.2 row 8a, §8.5); TB1-OBS-01 disposition. No architectural change; server-controlled registration retained.
- r2 is kept as `WP_A_FAMILY_PARTICIPATION_SPECIFICATION.r2.md` (`4e69b5b7…`).
- r1 is kept as `WP_A_FAMILY_PARTICIPATION_SPECIFICATION.r1.md` (`7945e85b…94b7`).
- Baseline: `develop@ec279e5`.
- Supersedes `WP_A_FAMILY_PARTICIPATION_PROPOSAL.md` (`f8829e93…f875a`).
- GAI reviews, archived unchanged in `C:\dev\wp-a-evidence\handoff\`:
  - `GAI_GEP_AGE_REVIEW.md` (`450d627f…43af`);
  - `GAI_REVIEW_CODY_AGE_PROP.md` (`GAI-REV-WPA-FAMILY-PARTICIPATION-001`, ACCEPT WITH REQUIRED CHANGES, `cc8660ea…72a53c`).

**Ratified requirements**
- Owners are 18 or older.
- Invited children aged 11-12 and teenagers participate with parent or guardian authorization.
- Children may use their existing email addresses.
- Parental authorization is simple.
- Standard email and password sign-in and password recovery are preserved.
- **No adult-only beta.**

## 1. Design summary

1. **Every Firebase Auth account is created by the server.**
   - Client sign-up is turned off in the hosted project: Authentication > Settings > User actions, "Enable create (sign-up)" OFF.
   - The app gets a source guard that forbids client sign-up.
   - This mirrors the existing account-deletion control: "Enable delete" OFF plus `scripts/check-no-client-auth-delete.mjs`.
   - Adults register in the same in-app form as today, but the form calls `account.register`. The server checks the neutral date-of-birth screen first, so **no account exists for anyone under 18 unless a consent-bound invitation is redeemed** (§3.5).
2. **Parent:** in the owner's app, **Invite your child** collects:
   - the child's first name;
   - the authorized email address;
   - the age group (11-12 or 13-17);
   - the guardian declaration;
   - the consent step (§3.9), shown with a short plain explanation and a link to the full policy.

   When consent is GRANTED, the app shows the parent a **child setup code**. This reuses the invitation code format: 10 random bytes, hashed at rest (`familySync.ts:351`, `inviteCodeHash`).
3. **Child:** on their own phone, the child taps **Set up child account** and enters the setup code, the authorized email address and a password they choose.
   - `children.redeem` checks everything in one write-ahead sequence, creates the account with Admin `createUser({email, password, emailVerified: false})`, writes the membership, and signs the child in.
   - **Email ownership** is then established before any family data is shown (§3.4).
   - "Forgot password?" works as for any account.
4. **Age and consent live only in the server's records:** `users/{uid}`, the membership and `consents/{id}`.
   - No custom claims.
   - `firestore.rules` unchanged.
   - The WP-D tools keep their email-based entry.

## 2. Reconciliation with GAI-REV-WPA-FAMILY-PARTICIPATION-001

| GAI item | Disposition |
|---|---|
| Replace "Forgot password" onboarding with in-app redemption (code, email, password) | **Adopted** (§1.3) |
| `createUser({… emailVerified: true})` at redemption | **Not adopted.** PL requirement 4: the parent typing an address is not evidence the child controls it. Ownership is proven first (§3.4). |
| Keep client sign-up open, and rely on an inert account plus the age gate | **Not adopted.** PL requirement 5: an inert account still means Auth has collected an email address. Client sign-up is disabled, with server registration (§3.5). GAI's own Priority 3 names the setting. |
| Reclaim an inert account "by deleting it or adopting its UID" | **Adopted with safeguards.** Adoption only after proof of the code, the account and the email; never deletion on a parent's say-so (§3.3). |
| Under-13: removal = withdrawal = deletion; teens keep their account | **Adopted as the proposed default** for PL and legal approval (§3.7) |
| Option B (signed form) for the beta; A only if legally permitted | **Reconciled with PL requirement 9:** **A (email-based) is the priority if counsel permits it**; B is the beta fallback (§3.9). B is not "zero new backend code": it needs the consent state machine and an operator tool. "Legally bulletproof" is a legal conclusion for counsel. |
| Add `consents` to `remainingReferences`; cover child accounts in bound deletion | **Adopted** (§3.8) |
| Precision notes | `requireVerifiedEmail` is in `commands/familySync.ts:80` and throws `EMAIL_VERIFICATION_REQUIRED`, not `contract/validate.ts:34` `UNAUTHENTICATED`. The effect GAI describes (an unverified child is refused, and rules fail closed) is correct. |

## 3. The ten requirements

### 3.1 Simple in-app child registration with a consent-bound invitation
- **Parent:** one screen with five inputs and the explanation, then the code (and a QR code) to give to the child.
- **Child:** one screen with code, email and password, then the email check (§3.4), then the list.
- Plus-addressing (`parent+maya@…`) is offered as a hint for children without their own inbox. `normalizeEmail` keeps plus addresses distinct (`domain/eligibility.ts:47`).

### 3.2 Standard Firebase email and password authentication and recovery
- Only account **creation** moves to the server.
- Sign-in (`signInWithEmailAndPassword`), reset (the existing "Forgot password?", `FamilyScreens.kt:202`), email verification and sessions are unchanged, for adults and children alike.
- The password reaches `account.register` and `children.redeem` over HTTPS. It is passed straight to `createUser` and is never stored or logged. The callable failure log records only the command and the error (`callable/adapter.ts:47`).
- The server applies the same password policy as the hosted Auth project.

### 3.3 Pre-existing account conflicts: no takeover, no unauthorized deletion
These are accounts created before client sign-up is turned off (legacy), or an adult account using the authorized email.

- **At invitation:** `children.invite` does **not** look up or reveal whether the email has an account, so it cannot be used to discover accounts. Conflicts are handled only at redemption.
- **At redemption, if the email already has an account:**
  1. **Not inert** (an ACTIVE membership, an owned family, or an adult attestation): refused with a neutral message ("This email can't be used for a child account. Ask your parent to use a different address."). Nothing changes, and the code is not consumed.
  2. **Inert:** adoption only after the redeemer proves all three:
     - **(a)** the valid setup code;
     - **(b)** control of the account (signing in with its password, or resetting it through the standard reset link to the inbox);
     - **(c)** control of the email address (verified, §3.4).

     Then a transaction re-checks that the account is still inert, **scrubs any profile written before consent** (display name), binds it to the consent and the family, and consumes the code.
- **No deletion of anyone's account on a parent's request.** No adoption on the code alone. An attacker who registered the child's address earlier has the account but not the code, and cannot pass (c) without the inbox.
- Whether adopting a record created before consent is acceptable, rather than deleting and recreating it, is a **legal determination (L-4)**. If counsel says no, the same proofs authorize the holder to delete their own inert account, and a fresh one is created.

### 3.4 emailVerified only with evidence of control
- The child's account is created `emailVerified: false`.
- **Beta default (no new infrastructure):** right after redemption the app calls the standard `sendEmailVerification`. The child taps the link in the authorized inbox and the app refreshes the token. Until then, list reads fail closed (`canReadFamilyList` requires `email_verified`) and family commands refuse (`requireVerifiedEmail`). The UI says "Check your email to finish", as it does for adults today.
- **Optional, if an email sender is approved (RD-2, shared with consent option A):** the server sends a six-digit code to the authorized address. The child enters it during redemption, and the server sets `emailVerified: true` on that evidence. Single use, 10 minutes, 5 attempts.
- **Never:** setting `emailVerified: true` because the parent typed the address, because a password reset completed, or because a sign-in happened.

### 3.5 Direct Firebase sign-up bypass, enforced at the service
- **Hosted control:** Auth "Enable create (sign-up)" OFF. The Identity Toolkit `accounts:signUp` call, from any client including REST with the public key, is refused, and only the Admin SDK can create accounts.
  - This is listed today only as an incident step (`docs/R4_HOSTED_RUNBOOK.md:139`). It becomes a **mandatory hosted configuration** with hosted proof, like PL-PP-WP03-66 for "Enable delete".
- **Source control:** a new FORGE guard `check-no-client-signup.mjs`, modelled on `check-no-client-auth-delete.mjs`, refuses `createUserWithEmailAndPassword` and `accounts:signUp` anywhere in the app.
- **Server registration:**
  - `account.register` (unauthenticated, App Check enforced, rate-limited per IP and per email hash) takes `{dateOfBirth, email, password}`;
  - the server decides the age itself (CM-FAM-01, below);
  - under 18 is refused **before anything is stored**;
  - it then calls `createUser`, and the app signs in and sends the usual verification email.
- **Age decision (CM-FAM-01):**
  - **Input:** the neutral screen asks for the full date of birth (day, month, year), with no hint of the threshold and no pre-filled values. A birth year alone is ambiguous: someone born in 2008 is 17 or 18 in 2026 depending on the date.
  - **Rule:** the server computes the age at the server's current date in **UTC-12**, the earliest calendar date anywhere. Adult means the 18th birthday falls on or before that date, so no time zone can classify a 17-year-old as an adult. A 29 February birthday counts as 1 March in non-leap years.
  - **Plausibility:** dates in the future or more than 120 years ago are refused as invalid.
- **Age data minimization:**
  - the date of birth is used only inside the request: never stored, never logged (the failure log records only command and error), and never returned;
  - only `ageBand: ADULT` and `attestedAt` are written;
  - children's age is held only as the age group the parent chose (`CHILD_11_12` or `TEEN_13_17`), with the date it was set.
- **No retry on the age screen:** after a refusal, the app keeps a device-local flag and shows "Ask your parent to invite you" instead of the screen. This flag is a UX measure, not enforcement; the server keeps nothing. Whether it is adequate is L-2.
- **Residual cases:**
  - an adult who lies about their age is outside the operator's knowledge (the neutral age screen standard, L-2);
  - inert accounts created before the switch are handled by §3.3 and swept by RD-3.
- **Prerequisite (TB-1): MET on a temporary project (2026-12-21, §8.5).** With the setting OFF, client sign-up is refused (`ADMIN_ONLY_OPERATION`) on the standard tier with no Identity Platform upgrade or billing. The approved project is still re-checked at deployment (§8.2 step 9).

### 3.6 Secure redemption
- **Single use:** a transactional state machine on `childSetupCodes/{hash}`: ISSUED, CLAIMED, CREATED, PENDING_VERIFICATION, ACTIVE. This is the WP-D write-ahead, receipt and readback pattern.
- **Retries and recovery that allow no takeover (CM-FAM-03):**
  - **Claiming the code:** CLAIMED records only `opId`, `emailHash` (HMAC), the pre-generated `uid`, `claimedAt` and a 10-minute lease. **No password, token or plaintext email is ever written** to the write-ahead record, a receipt or a log.
  - **During the lease:** a retry with a **different opId** is refused with the generic answer. `opId` is a random UUID the redeeming phone generates and never shows; the code alone is not enough to continue someone else's redemption.
  - **Password:** used exactly once, in `createUser`. A retry with the same opId after CREATED **never** changes the password, never sets one and never returns a credential or token. The phone signs in itself with the password it chose.
  - **Lease expiry before the account exists** (readback by uid finds no user): the claim is released and the code can be claimed again.
  - **Lease expiry after the account exists but before activation** (another person chose that password): the orphan account is **never activated for a different claimant**. The server deletes it, since it is server-created, never activated and has no membership, then releases the claim. The parent can also reissue the code.
- **Activation is gated on email control:**
  - `children.redeem` writes the membership as `PENDING_VERIFICATION`;
  - only `children.activate`, called by that uid with a token whose `email_verified` is true, consent still GRANTED and the family checks still passing, sets it to ACTIVE;
  - so code, email and password are not enough without control of the inbox.
- **No credential exposure:**
  - no callable returns custom tokens, password-reset links or verification links (the standard Firebase emails send them);
  - responses carry only `{state}`.
- **Bound to the child and the family:**
  - the redeemer's email must equal the authorized email (normalized);
  - the consent must be GRANTED;
  - the guardian must still be the adult owner;
  - the family must be ACTIVE, READ_WRITE and have space (as in `invites.accept`, including D-ELIG-3);
  - the `familyEpoch` must be unchanged.
- **Rate limits:**
  - App Check enforced;
  - per code hash: 5 failed attempts lock the code (the parent can reissue);
  - per IP and per email hash: limited, like `invitePreviewThrottles` (`invitesPreview.ts:30`);
  - every failure gives the same answer.
- **Lifetime:** 48 hours, like invitations (`INVITE_TTL_MS`). Reissuing invalidates the earlier code.
- **Replay resistance:**
  - codes are stored hashed and only the parent ever sees one;
  - a consumed or reissued code is dead;
  - setup codes are never accepted by `invites.accept`, and ordinary invitation codes are never accepted by `children.redeem`.

### 3.7 Removal, consent withdrawal and deletion (proposed defaults, for PL and legal approval)

**Three separate operations, all guardian-only, each needing a recent sign-in:**
- **Remove from family** (`members.remove` on a child): the membership ends.
- **Withdraw consent** (`children.withdraw`): consent becomes WITHDRAWN, the membership ends, and no further collection happens.
- **Delete account** (`children.delete`): the existing revocation and cleanup run for the child's uid. This uses an on-behalf actor, as in `ops/operatorAccountDeletion.ts:49`, then `deleteAccountData` and the 24-hour worker.

**What happens to each age group:**

| Event | Under 13 (COPPA) | 13-17 (PL policy) |
|---|---|---|
| Removed from the family | Consent withdrawn **and account deleted** (nothing left to serve) | Membership ends; the account stays, inert, until re-invited or swept (RD-8) |
| Consent withdrawn | Account deleted | Membership ends; account deleted only if the parent also asks |
| Parent asks for deletion | Account deleted | Account deleted |
| Child deletes their own account | Permitted server-side (r5, D6; the app may route them to their parent; legal L-5/L-6) | Permitted (RD-5; legal review) |
| Owner deletes own account, or the family is purged | All under-13 accounts deleted | Memberships end; accounts as in "removed" (RD-8) |
| Turns 13 | Treated as a teen only once the guardian updates the age group (no birth date is held); stays protected until then | — |
| Turns 18 | — | Two-party release only (§3.7.3); the account stays a child account until then (RD-6: approve the release design) |

**Restrictions (server):**
- non-adults are refused by `families.create`, `invites.accept` (ordinary invitations), `members.leave` and every owner command;
- `invites.create` and `members.remove` are already owner-only (`familySync.ts:386`, `membersRemove.ts:63`).

**Android:** the child's view hides Create family, Join, Leave and (for under-13s) Delete account.

#### 3.7.1 Withdrawal revokes access immediately (CM-FAM-02)
- **One transaction (the revocation commit):**
  - consent becomes WITHDRAWN;
  - both membership edges become REVOKED (`endReason: CONSENT_WITHDRAWN`);
  - for an account that will be deleted, the durable deletion record is written in the same transaction, as `account.delete` does today (`accountDelete.ts`: revocation commits before cleanup).
- **Data access ends at that commit:**
  - list reads fail because `canReadFamilyList` requires an ACTIVE member document;
  - every family command fails because the gate checks membership ACTIVE (`familySync.ts:135-136`, `MEMBERSHIP_REVOKED`) **before** any idempotent replay (`:137`).
- **Sessions:** straight after the commit, Admin `revokeRefreshTokens(childUid)`. Accounts being deleted are also disabled (`updateUser({disabled: true})`, already the first cleanup step `authDisabled`, `accountDeletion.ts:39`). An ID token still unexpired (up to 1 hour) reaches nothing, because the rules and the callables check Firestore state, not the token.
- **Queued operations:**
  - the child's outbox operations reaching the server afterwards are refused with `MEMBERSHIP_REVOKED` (terminal, never retried);
  - replays of operations committed before withdrawal are refused too (membership is checked first);
  - the app's existing revocation handling removes the local family copy (`FamilyExit.kt`), and the WP-B acknowledgement keys are cleared (`acks.forgetFamily`).
- **Interrupted deletion:** the deletion record is durable once revocation commits. The existing worker retries cleanup until it completes (`processAccountDeletion`), and a failed record goes to operator review (FAILED_REVIEW, WP-D verify). Access never comes back, because revocation is not undone by a cleanup failure.

#### 3.7.2 Parental access to the child's information (CM-FAM-04; scope subject to L-10)
- **`children.get`** (guardian, recent sign-in): the child's display name, email address, age group, consent record (method, date, policy version, state), membership state and dates, and the current list items the child created (`listItems.createdBy`, `familySync.ts:264`).
- **`children.export`** (guardian, recent sign-in) returns a complete copy of the personal information held about the child, as JSON in the app:
  - the Auth record (email, created and last sign-in times, verified flag);
  - `users/{uid}` fields;
  - memberships;
  - items created or last changed (`createdBy` and `lastActorUid`, including deleted-item history);
  - change records where `actorUid` is the child (37-day window), with their request summaries and replies;
  - consent records;
  - setup-code state.
- **The export reuses the WP-D read pattern:** every Firestore read in one `runTransaction({readOnly: true})`, plus Auth read only. Its scope is the queries of `remainingReferences`, so the export covers exactly what deletion removes.
- **Outside the app** (no access to the app, or a representative): the support email path under D-DEL-2, with an operator `export` mode added to `account-status.mjs` (read-only, restricted storage).
- **Not included:** service logs (IP addresses) and support email. Whether they must be provided is L-10.

#### 3.7.3 Transition to adulthood (CM-FAM-05)
- **A child account can never declare a new age:**
  - `account.register` only creates **new** accounts, and refuses an email that already has one;
  - no callable lets an existing account change its own `ageBand`;
  - client sign-up is off (§3.5);
  - so a child cannot re-register their email as an adult, and cannot attest on their existing account.
- **Two-party release,** only for `TEEN_13_17` accounts:
  1. the guardian (recent sign-in) starts `children.release`, declaring the teen has turned 18; the state becomes RELEASE_PENDING;
  2. the young adult then completes the neutral date-of-birth screen in their own signed-in session, and the server applies the CM-FAM-01 rule;
  3. only if both agree does a transaction set `ageBand: ADULT`, `attestedAt`, remove `guardianUid`, close the consent (`state: RELEASED`) and lift the child restrictions;
  4. a disagreement leaves the account a child account, and nothing is stored about the date given.
- **Children aged 11-12:** become teens only when the guardian updates the age group (`children.setAgeGroup`). They can never be released straight to adult. The server also refuses release earlier than 5 years after an 11-12 group was set, or before the account was a teen.
- **Guardian unavailable** (deleted owner, inert teen, RD-8): release only through the support path, with the same age-screen step by the young adult and operator verification under D-DEL-2.
- **Residual case:** a person may create a **separate, new** adult account with a different email and a false date of birth. That account has no link to the child account, its family or its data. This is the neutral age screen standard (L-2).

### 3.8 WP-D inspection, deletion and verification guarantees
- **Entry:** by email, unchanged (child accounts have an email address).
- **`remainingReferences`** (`accountDeletion.ts:268`) gains `consents` (`guardianUid`, `childUid`) and `childSetupCodes` (`guardianUid`, `childUid`).
- **`inspect@2`** gains counts only: `guardianOf` (under 13 / 13-17) and `ageBand`, with no identifiers.
- **Verify** gains V-checks: consent records withdrawn or removed, setup codes dead, and under-13 child accounts deleted after a guardian's deletion.
- **Bound deletion of a guardian:**
  - the scope instance identity (`expectedScope`) includes the under-13 child accounts and their edges;
  - the revocation transaction compares them like the owner's other members;
  - each child's deletion runs under the same scope binding, with `remoteWrites` and receipts per child;
  - any change raises ScopeChangedError, and nothing is written.
- **Readiness:** the attestation covers the new indexes (consents by `guardianUid` and by `childUid`).

### 3.9 Parental authorization: simple, email-based first
- **Method-agnostic consent record:** `method`, `evidenceRef`, `policyVersion`, `state` (PENDING_VERIFICATION, GRANTED, WITHDRAWN or EXPIRED), `grantedAt`, `withdrawnAt`.
- **Teens:** the guardian declaration alone grants consent (L-6).
- **Priority, under-13 — A, email-based (if counsel permits; L-1, L-3):**
  1. in the app, the parent re-authenticates and makes the declaration;
  2. the server emails a confirmation code to the parent's **verified** address;
  3. the parent enters it, and consent is GRANTED;
  4. a delayed confirmation email (for example after 24 hours) tells the parent how to withdraw.
  - The parent spends about a minute and stays in the app.
  - **Needs an email sender (TB-2, RD-2).**
- **Beta fallback — B, short signed form:**
  1. a one-page form, linked from the app, is signed (e-signature or scan) and returned to support@baileyscart.com;
  2. the operator records it with `scripts/ops/record-consent.mjs` (WP-D pattern: restricted storage, no echo of identifiers, receipt);
  3. consent is GRANTED and the app shows the code.
- **The in-app flow is identical for A and B; only the verifier changes.** C (video call) remains available.

### 3.10 WP-A legal pages, reconciled with whole-family participation
The local WP-A branch changes as follows; the final text goes to the PL for approval.
- **Privacy, "Children":** replaced by "Children and teens":
  - owners must be 18 or older;
  - children aged 11-12 and teens 13-17 take part only when invited by their parent or guardian, who authorizes it in the app (with the consent method chosen by counsel);
  - what is collected from a child: name, email address, password (handled by Firebase), list items, and service data;
  - no trial-eligibility record for children;
  - parents can review, remove, withdraw and delete at any time;
  - the deletion rules for under-13s and for teens (§3.7);
  - plus-address guidance;
  - contact.
- **Privacy, "What we collect":** add consent records (parent, child, method, date).
- **Privacy, "How long we keep it":** add consent and setup-code retention (L-5), and the child cascades.
- **Terms, "Using Bailey's Cart":** the "18 or older" sentence is replaced by "Family owners must be 18 or older. Children and teens can use Bailey's Cart only when their parent or guardian invites and authorizes them; the parent is responsible for their child's use."
- **Delete-account:** add "If you are a parent: removing or deleting your child's account" (in-app path, and the email path under D-DEL-2), and the owner-deletion cascade.
- **`check-hosting.mjs`:** the "18 or older" needles are replaced by needles for the family policy, parental rights and the consent statement.
- **Records:** the WP-A register rows (WP-A-DEC-1) are revised.

## 4. Affected components and scope

- **Backend (`backend/functions/src`):**
  - **new:** `account.register`, `children.invite`, `children.redeem`, `children.activate`, `children.list`, `children.get`, `children.export`, `children.withdraw`, `children.delete`, `children.reissue`, `children.setAgeGroup`, `children.release`; `consent.confirm` (A only);
  - **changed:**
    - the `families.create`, `invites.accept` and `members.leave` guards;
    - `members.remove`, `account.delete` and the purge worker (cascades by age group);
    - the eligibility exemption: the child path never records `membershipAccepted`;
    - `account.getSession` (adds `ageBand` and guardian status);
    - `remainingReferences`;
    - the retention sweeps: pending consents, dead codes, inert accounts (RD-3), and teens left without a family (RD-8);
    - contract, validation and error codes;
    - Firestore indexes.
- **Ops:** WP-D inspect, verify and bound-deletion scope; the `account-status.mjs` `export` mode; `record-consent.mjs` (B).
- **FORGE:** `check-no-client-signup.mjs`, and the hosting needles.
- **Android:**
  - the sign-up form calls `account.register` with the neutral age screen;
  - Invite your child;
  - child management (remove, withdraw, delete, reissue);
  - Set up child account;
  - the "Check your email" step;
  - the child UI restrictions.
- **Hosted:** "Enable create" OFF (TB-1); the email sender (TB-2, if A or OTP).
- **Unchanged:** `firestore.rules`, the sync engine, WP-B, and the adult sign-in, reset and verification flows.
- **Scope:** about WP-D size, in three slices:
  1. backend, ops and FORGE guard;
  2. Android, plus a D3 run with three emulators (owner, child 11-12, teen);
  3. legal pages and records.

  About 18 ProofPoints (from PL-PP-WP03-135) and 50 to 60 negative controls (from NC-396); FULL FORGE and GAI D4.

## 5. Remaining technical blockers
- **TB-1: RESOLVED — PASS (2026-12-21, temporary project `bc-tb1-temp`, §8.5).** The deployment-time repeat on the approved project (§8.2 step 9) remains NOT_RUN and needs separate authorization.
- **TB-2 (only for consent option A or the email-code ownership check):** a transactional email sender, decided under RD-2. Without it, consent uses option B and ownership uses the standard verification link.
- **No other blockers were found in the repository.** Everything else extends existing patterns: invitations, write-ahead and receipts, on-behalf deletion, retention sweeps, source guards.

## 6. Decisions

**PL (decided 2026-12-22, CM-WPA-FAMILY-IMPL-01):**
- **RD-2:** email sender **approved in principle**, pending legal determination, provider selection and expenditure approval. Option A and the email code stay disabled until then.
- **RD-3:** abandoned (inert) accounts cleaned up after **30 days**, subject to legal review. Not implemented in Slice 1 (retention).
- **RD-4:** a PENDING consent expires after **7 days**; setup codes after **48 hours**. Enforced at use in Slice 1; deletion sweeps deferred (retention, L-5).
- **RD-5:** teen self-deletion **permitted**, subject to legal review. account.delete is unchanged and open to every account in Slice 1.
- **RD-6:** secure transition to adulthood, **including recovery without parental cooperation**. Not implemented in Slice 1 (L-11); §3.7.3 must add the no-guardian path.
- **RD-7:** **"Join your family!"** UX approved for the under-18 age-screen outcome (Slice 2 copy).
- **RD-8:** a teen without a family has family access **suspended**, may be **re-invited** by an authorized guardian, and the proposed **30-day cleanup** applies subject to legal review. Not implemented in Slice 1.
- **RD-9:** APPROVED by the PL (CM-WPA-TB1-01): separate temporary project. Executed 2026-12-21.

**Legal (qualified counsel):**
- **L-1:** the verifiable parental consent method, and whether email plus is available.
- **L-2:** the neutral age screen at server registration.
- **L-3:** whether showing a child's name and items inside the family counts as disclosure (this decides whether A is available).
- **L-4:** adopting a record created before consent, versus deleting and recreating it.
- **L-5:** retention periods; the 2025 COPPA written retention policy and security programme.
- **L-6:** teen consent scope and state law.
- **L-7:** Google Play Families eligibility and declarations (App Check, Play Integrity, and the transitive Play-services modules).
- **L-8:** Firebase as a service provider for children's data.
- **L-9:** the final legal-page text.
- **L-10:** the scope of parental access: whether service logs and support email must be included, and the export format.
- **L-11:** the two-party release to adulthood, and the support-path release.

## 7. Verity acceptance criteria (IDs allocated at authorization)

1. **No client sign-up:** the FORGE guard refuses any client sign-up call. The hosted refusal of `accounts:signUp` is proven at R4c (NOT_RUN until then).
2. **Registration and age:**
   - `account.register` refuses under-18 with nothing stored;
   - boundary tests: a birthday tomorrow, today and yesterday at UTC-12, 29 February, and future or implausible dates;
   - the date of birth never appears in storage, logs or responses;
   - an adult account carries only `ageBand: ADULT` and `attestedAt`.
3. **Consent first:** `children.redeem` creates no Auth user unless the consent is GRANTED, the code is valid and the email matches. A fault after `createUser` is recovered from the write-ahead record and leaves no orphan.
4. **Redemption security:**
   - a retry with a different opId during the lease is refused;
   - a CREATED account is never activated for another claimant, and an orphan is deleted on lease expiry;
   - no password, token or link appears in a record, log or response;
   - membership stays PENDING_VERIFICATION until `children.activate` with `email_verified`;
   - a code works once;
   - 5 failures lock it;
   - reissuing kills the old code;
   - a setup code and an invitation code are not interchangeable;
   - the same opId and email replay the same result, and anyone else is refused;
   - every failure gives the same answer.
5. **Ownership:** a child is never `emailVerified: true` without the verification link or the email code. Before verification, list reads and family commands are refused.
6. **Conflicts:**
   - an account that is not inert is refused, with nothing changed;
   - an inert account is adopted only after code, account and email proof, with the pre-consent profile scrubbed;
   - an invitation reveals nothing about existing accounts;
   - no parent action deletes an account it does not authorize.
7. **Restrictions:** non-adults are refused by `families.create`, `invites.accept`, `members.leave` and the owner commands, and the child UI hides them.
8. **Lifecycle:** removal, withdrawal and deletion behave as in §3.7 for each age group. Owner deletion and family purge delete under-13 accounts. `remainingReferences` is empty after a child's deletion, consents included.
9. **Eligibility:** no trial-eligibility record is ever written for a child account.
10. **Retention:** pending consents, dead codes and swept accounts are removed on schedule, and no sweep touches list items (the NC-277 guard is extended).
11. **WP-D:** inspect, verify and bound delete work for a child and for a guardian. A guardian's bound deletion compares and deletes the under-13 children within the same scope binding. No identifiers appear in output.
12. **Rules:** unchanged, and the existing rules tests pass. A verified child sees only their own family's list.
13. **Recovery:** a child resets their password and signs in on a second device without the parent.
14. **UX:** Invite your child collects exactly the five approved inputs. Set up child account collects code, email and password. Copy goes to the PL for approval.
15. **Legal pages:** they state the family policy, parental rights, the consent method and the child retention rules, and `check-hosting` pins them.
16. **Consent methods:** option B is recorded only through the operator tool, with a receipt. Option A, if enabled, needs the parent's code and sends the delayed confirmation.
17. **Immediate withdrawal:**
    - after the revocation commit, list reads, new operations and replays of earlier operations are refused (`MEMBERSHIP_REVOKED`);
    - refresh tokens are revoked;
    - a cleanup failure after the commit never brings access back, and the worker completes or escalates to FAILED_REVIEW.
18. **Parental access:** `children.export` returns every record that `remainingReferences` finds for the child, and nothing about other members. Guardian and recent sign-in are required.
19. **Adulthood:**
    - no callable changes an existing account's age band except the two-party release;
    - release refuses an 11-12 account, a missing guardian step, or an under-18 date from the young adult;
    - `account.register` refuses an email that already has an account.
20. **TB-1:** the §8 procedure passes on the authorized target, with its evidence sealed. *(Sandbox part met 2026-12-21; step 9 on the approved project pending.)*
21. **TB1-OBS-01:** `account.register`, `children.invite` and `children.redeem` give the same client-visible response whether or not the email already has an account (the existing-account case completes or fails through an out-of-band email, never a distinct error code).

Hosted, physical-phone and legal-dependent items stay NOT_RUN until authorized. No adult-only pathway is built.

## 8. TB-1 hosted verification procedure (do not run without separate PL authorization)

**Purpose:** prove that with "Enable create (sign-up)" OFF, nobody can create a Firebase Auth account except through the Admin SDK, and that server creation, password sign-in, password reset and email verification still work.

**Why not first on the approved project (`penningtonlabs-baileyscart`):**
- the app currently installed there signs people up on the phone;
- turning sign-up off now would break that until `account.register` ships.
- The approved project is therefore checked **only at deployment**, after the new backend and app are live (step 9).

### 8.1 Prerequisites
1. PL authorization naming the target. **Recommended (RD-9): a separate sandbox Firebase project** (for example `penningtonlabs-bc-tb1`, Spark plan, no billing) with Email/Password enabled and nothing else.
2. A record of whether "User actions > Enable create (sign-up)" appears **without** the Identity Platform upgrade.
   - If it does not appear: stop and report.
   - The upgrade is a PL decision. Treat it as irreversible on that project until Google confirms otherwise.
3. Credentials:
   - the sandbox's Web API key, kept in an environment variable and **never printed** (the same rule as the production key; output is scanned for `AIza…`);
   - an Admin credential for the sandbox only: PL ADC, or a short-lived service-account key with "Firebase Authentication Admin" on the sandbox, deleted at cleanup.
4. Tools:
   - `curl`;
   - a 30-line Node script using the repository's `firebase-admin` (in `backend/functions/node_modules`): `createUser`, `getUserByEmail`, `listUsers`, `deleteUser`.
5. Test identities, all addresses owned by Pennington Labs so no stranger gets mail:
   - `support+tb1-control@baileyscart.com`, `support+tb1-rest@baileyscart.com`, `support+tb1-admin@baileyscart.com`;
   - random 24-character passwords generated per run, never written to evidence.
6. An evidence folder `C:\dev\tb1-evidence\`. Responses are stored with `idToken`, `refreshToken` and `oobCode` values redacted, and sealed with SHA-256 at the end.

### 8.2 Steps and expected results
| # | Action | Expected |
|---|---|---|
| 0 | PL screenshot of User actions (create and delete states); `listUsers` | Create ON; 0 users |
| 1 | **Control:** REST `POST https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=$KEY` with `tb1-control`, `returnSecureToken: true` | HTTP 200 with a `localId`; `listUsers` = 1. Delete it with Admin; `listUsers` = 0 |
| 2 | **PL changes the setting:** Enable create (sign-up) OFF; screenshot with time; wait 2 minutes | — |
| 3 | REST `accounts:signUp` with `tb1-rest` | Refused (HTTP 400, `ADMIN_ONLY_OPERATION` or the documented equivalent); no `localId`; `listUsers` = 0 |
| 4 | REST `accounts:signUp` with no email (anonymous) | Refused; `listUsers` = 0 |
| 5 | Admin `createUser({email: tb1-admin, password, emailVerified: false})` | Success; `listUsers` = 1 |
| 6 | REST `accounts:signInWithPassword` for `tb1-admin` | HTTP 200 (sign-in unaffected) |
| 7 | REST `accounts:sendOobCode` `PASSWORD_RESET` for `tb1-admin` | HTTP 200; reset email arrives in the support mailbox (recovery unaffected) |
| 8 | REST `accounts:sendOobCode` `VERIFY_EMAIL` with step 6's `idToken`; open the link | HTTP 200; after the link, `getUserByEmail` shows `emailVerified: true` |
| 8a | REST `accounts:signUp` again with `tb1-admin` (an existing email) | Refused, no `localId`, `listUsers` unchanged. *(r3: observed `EMAIL_EXISTS`, not `ADMIN_ONLY_OPERATION`, even with email enumeration protection ON; see TB1-OBS-01 in §8.5. Uniform wording is not a pass condition.)* |
| 9 | **Deployment-time repeat on the approved project** (separately authorized, after `account.register` and the new app are live): steps 0 and 2 to 8a with fresh identities | Same results; the production API key is never printed |

**Pass:** 3, 4 and 8a refused with no user created; 5 to 8 succeed.

**Fail:** any account created by step 3 or 4 means TB-1 is not met. In that case, record, restore (8.4), report, and stop.

### 8.3 Cleanup
1. Delete every test user with Admin, and confirm `listUsers` = 0.
2. Sandbox: delete the project (preferred), or set the setting back to its step-0 state.
3. Delete the service-account key, or revoke ADC.
4. Move the reset and verification emails out of the support mailbox (D-SUP-1).
5. Seal the evidence and record the result as a ProofPoint (hosted, D3).

### 8.4 Rollback
- **Sandbox:** set Enable create back to ON, or delete the project. Nothing depends on it.
- **Approved project (step 9 only):** turn Enable create back ON. This takes effect immediately, but **only while the previous app build is still needed**. The deployment order is:
  1. backend with `account.register`;
  2. the new app build in testing;
  3. setting OFF;
  4. verification.

  Rollback reverses step 3. The REST check must then be repeated when the setting is turned off again.

### 8.5 TB-1 result (r3; evidence reference corrected in r5)
**PASS — 2026-12-21, temporary project `bc-tb1-temp`** (Spark, no billing, no Identity Platform upgrade). Evidence: `C:\dev\tb1-evidence\` — `TB1_RESULT.md`, **final seal `SHA256SUMS-r3.txt` (`3ed7f705…`, 21 files)**; earlier seals `SHA256SUMS.txt` and `SHA256SUMS-r2.txt` kept. **Cleanup complete (2026-12-21):** the PL deleted `bc-tb1-temp` with its service account and key and removed the TB-1 emails; the local `secrets\` folder and password state file are gone.

| Step | Observed |
|---|---|
| 0, 1 | Sign-up ON; control REST sign-up HTTP 200, account created, then deleted (0 users) |
| 2 | PL set Enable create OFF, waited 2 minutes; screenshot `screenshots/signup-off.png` (create unchecked, delete checked, email enumeration protection checked) |
| 3, 4 | REST email/password and anonymous sign-up: HTTP 400 `ADMIN_ONLY_OPERATION`, 0 users |
| 5–8 | Admin `createUser` (unverified), password sign-in, reset email, verification email: all succeed; after the link, `emailVerified: true` |
| 8a | Existing email: HTTP 400 `EMAIL_EXISTS`, no account created |
| Cleanup | All test users deleted (0 users); password state file deleted |

Initial script attempt failed before any network call (firebase-admin import) and is preserved as `tb1.attempt1.mjs`.

**TB1-OBS-01 — status: OPEN** (r5 correction, consistent with WPA-S1-D7). Non-blocking for Slice 1; mitigated in our own surface only, not resolved at the Firebase layer.
- Email enumeration protection was enabled in the temporary project, and `accounts:signUp` still returned `EMAIL_EXISTS` for an existing email with sign-up OFF. The setting therefore does not close this path; there is no further configuration to enable.
- Exposure: anyone with the public Web API key can test whether an email has a Bailey's Cart account. No account is created and no data is disclosed. This is the same behavior as any Firebase email/password app.
- Mitigation within the design: keep email enumeration protection ON in production (it still covers sign-in and recovery responses); our callables do not add a second oracle (criterion 21); existing Identity Toolkit quotas apply.
- Stays open until counsel (L-series) and the PL decide whether account-existence disclosure is acceptable, in particular for child accounts; the only further remedy found is Identity Platform features (a PL decision with expenditure).

## 9. Slice 1 implementation (r4; local, not committed)

**Authority:** CM-WPA-FAMILY-IMPL-01 (PL, 2026-12-22): Slice 1 backend foundations only. Baseline `develop@ec279e5`, worktree `C:\dev\wp-a` (`feature/wp-a-legal-pages`). Evidence `C:\dev\wp-a-evidence\slice1\`.

**Implemented:** `account.register` (§3.5); the age screen `domain/ageScreen.ts` (CM-FAM-01); the method-agnostic consent record with `NO_CONSENT_METHODS` in production (§3.9); `children.invite`, `children.issueCode`, `children.redeem`, `children.activate`, `children.list`, `children.withdraw`, `children.delete` (§3.1, §3.4, §3.6, §3.7.1); the operator consent recorder core `ops/recordConsent.ts`; child-account restrictions in `families.create`, `invites.accept`, `invites.preview`, `members.leave`, `account.setProfile`, `account.confirmEmail` (§3.7); deletion scrubbing and `remainingReferences` for consents and setup codes, verify checks V5k to V5o (§3.8); `scripts/check-no-client-signup.mjs` (§3.5); rate limits for the unauthenticated callables with a `publicThrottles` retention sweep.

**Deviations from r3, for CipherMuse review:**
- **WPA-S1-D1 (key scope; superseded in r5, §9.1: dedicated key implemented):** the keyed email hash uses the existing eligibility keyring (`ELIG_HMAC_K1`, domain-separated `bc-child-email:v1:`), so `account.register`, `children.invite` and `children.redeem` are bound to that secret. Alternative: a dedicated child-email key, provisioned at deployment.
- **WPA-S1-D2 (provenance added in r5, §9.1):** the redemption states are ISSUED, CLAIMED, PENDING_VERIFICATION, ACTIVE and DEAD. CREATED is not persisted: an account created but not committed is found by reading back the claim's uid, which gives the same recovery.
- **WPA-S1-D3 (superseded in r5, §9.1):** r4 ran `children.delete` as two transactions (withdrawal, then the existing `account.delete` on the child's behalf). r5 restores r3: one revocation transaction writes the withdrawal, the membership revocation and the durable deletion record.
- **WPA-S1-D4 (temporary, fail-closed, legal-dependent; not final lifecycle compliance):** a guardian may delete only an under-13 account in Slice 1; teen deletion by a guardian is refused (`CHILD_ACCOUNT_RESTRICTED`) until L-6. Under-13 accounts are **not** deleted automatically on withdrawal, removal or the guardian's deletion (L-5/L-6, "not finalized"): they keep no access and no consent.
- **WPA-S1-D5 (temporary, fail-closed, legal-dependent; not final lifecycle compliance):** inert-account adoption (§3.3) is not implemented: every email conflict is refused at redemption and the code is not consumed (L-4).
- **WPA-S1-D6 (reconciled in r5, §9.1: authorized server-side for every account):** `account.delete` is unchanged for child accounts (RD-5 permits teen self-deletion; "not offered" for under-13s is a Slice 2 UI matter).
- **WPA-S1-D7:** `account.register` returns `{state: "SUBMITTED"}` for a new account and for an existing email alike (criterion 21); the app then signs in. TB1-OBS-01 stays **OPEN**: Firebase's own `accounts:signUp` still reveals existence.
- **WPA-S1-D8 (revised in r5, §9.1: no pending flag):** registration writes `users/{uid}` (`ageBand: ADULT`, `attestedAt`, `registrationPending`) before `createUser` under a server uid; a crash between them leaves a document with no Auth account, to be swept with RD-3.
- **WPA-S1-D9:** the server password rule is 8 to 128 code points; it must be matched with the hosted Auth password policy at deployment.
- **WPA-S1-D10:** `check-no-client-signup.mjs` is not yet a blocking gate: the FORGE test pins exactly the one known site (`FamilyViewModel.signUp`). **Mandatory from Slice 2 (r5):** once that site is gone, FORGE fails unless `forge-wp00.yml` runs the guard as a step.
- **WPA-S1-D11:** `account.getSession` treats PENDING_VERIFICATION as not ended; `ageBand` in the session is deferred to Slice 2.
- **WPA-S1-D12:** the consent `policyVersion` is a placeholder (`draft-2026-12-wp-a-s1`) until the legal pages are approved (L-9).
- **WPA-S1-D13:** consent records of a deleted guardian or child keep a skeleton (method, dates, policy version, state) with no uid, email hash or name, until the consent retention rule is set (L-5).

**Not in Slice 1 (legal-dependent or later slices):** `children.get`, `children.export` (L-10); `children.setAgeGroup`, `children.release` and the no-guardian release path (RD-6, L-11); retention sweeps for consents, codes, inert accounts and teens without a family (RD-3, RD-4, RD-8, L-5); the operator wrapper `record-consent.mjs` (L-1); option A and the email code (RD-2, TB-2); `inspect@2` counts; Android (Slice 2); legal pages (Slice 3).

### 9.1 Reconciliation (r5; CM-WPA-SLICE1-REVIEW-01, full r4 review: CONDITIONAL ACCEPTANCE)

**Accepted by CipherMuse with their conditions:** D4 and D5 (temporary, fail-closed, legal-dependent restrictions; not final lifecycle compliance); D9 (deployment), D10 (Slice 2), D12 and D13 (legal).

**D1, dedicated child-email key: implemented locally.** `eligibility/childEmailKeys.ts`: `CHILD_EMAIL_KEYRING_CONFIG` (`k1`, secret `CHILD_EMAIL_HMAC_K1`), `childEmailHashFor` (`bc-child-email:v1:`), `childEmailKeyRingFromSecrets`, and `emulatorChildEmailKeyRing` (demo projects only, its own derivation label, never equal to an eligibility test key). `index.ts`: `CHILD_EMAIL_SECRETS` and `CHILD_CALLABLE`, bound to exactly `account.register`, `children.invite` and `children.redeem`; `ELIG_HMAC_K1` is back to its three original functions. A missing or invalid key fails closed (`INTERNAL`), never a fallback. **Future provisioning (PL, at deployment; nothing created now):** Secret Manager secret `CHILD_EMAIL_HMAC_K1`, one version of at least 32 random bytes (base64), no `firebase-managed` label, `secretAccessor` for the functions' runtime service account on that secret only, recorded in the readiness attestation; rotation by adding `k2`. FORGE pins the binding (`wp-a-family.test.mjs`, `elig-01.test.mjs`, `r4aHosted`); NC-426.

**D2, account provenance before any destructive action.** Deletion of an Auth account by the redemption code happens only through `orphanOfClaim`, which requires all of: the account is at the claim's server-generated uid; its email matches the claim's keyed email hash; it was created at or after the claim (5 s skew); and no `users/{uid}` document or membership edge exists for it. The same proof is now required before continuing on `UID_EXISTS` (a retry of the same redemption), so a pre-existing account at that uid is never adopted or changed. An email conflict never deletes (createUser refuses; nothing is created under the claim's uid). Emulator: the three race-cleanup tests; NC-407, NC-422, NC-423, NC-427.

**D3, durable deletion intent at the revocation commit.** `children.delete` writes the PENDING `accountDeletions` record, `accountDeletionRequestedAt` and the revocation in the withdrawal's single transaction (as `account.delete`), then runs the unchanged worker path. Recovery does not depend on another parent request: `scheduledDeletionWork` (every 15 minutes, `runAccountDeletionWork`) completes a PENDING record, then FAILED_REVIEW for the operator (WP-D verify). Emulator: "cleanup interrupted … the worker finishes" (no second parent request) and "record is written in the revocation transaction …"; NC-424.

**D6, under-13 self-deletion: authorized server-side.** `account.delete` is never refused for any account, including under-13 child accounts; no server rule depends on Android UI. The deletion withdraws the consent and scrubs the child records (§3.8), and the guardian sees WITHDRAWN in `children.list`. This preserves the deletion right pending legal determination (L-5, L-6). The §3.7 table row "Child deletes their own account — Under 13: Not offered" is replaced by: **permitted server-side for every age group; the app may route an under-13 to their parent, but the server never blocks a deletion.** Emulator: the D6 test; NC-428.

**D7, no additional enumeration channel from registration.** Verified: the response envelope for an existing email equals a new account's except the echoed opId and the server time (emulator, D7 assertion; NC-400); the database is unchanged apart from rate-limit counters, which count every attempt alike; the age screen and validation are decided before the email is used; `children.invite` never looks the email up; `children.redeem` gives one generic answer and needs a valid code plus the authorized email. Residual, not resolved: response time may differ between creating an account and refusing an existing email; the Firebase `accounts:signUp` oracle (TB1-OBS-01, OPEN) exposes the same fact more directly.

**D8, interrupted registration.** The write-ahead document now holds only `ageBand: ADULT`, `attestedAt` and `schemaVersion` (no pending flag). A stop after it and before `createUser` leaves a document under a fresh uid that has no Auth account and never will, holds nothing personal, grants nothing, and is never read as an account; registering again creates a new uid and exactly one account. A `createUser` error deletes the document. Deleting inert documents stays a deferred retention sweep (RD-3). Emulator: the two D8 tests; NC-429.

**D11, PENDING_VERIFICATION grants nothing.** Rules: a PENDING_VERIFICATION member with a verified email is denied `listItems` get and list and `listMeta/current` (rules test, `familyRead.test.ts`). Commands: `items.add`, `members.list` and `invites.create` refuse with `MEMBERSHIP_REVOKED` and change nothing; `account.getSession` shows no family and no ended membership. Emulator: the D11 test; NC-430.

**D10:** FORGE enforces it (`wp-a-family.test.mjs`): once Slice 2 removes the known site, the test fails unless the workflow runs the guard. NC-425.

**Negative controls:** every attempt is kept, including NC-406 (attempt 1 MISSED, defence in depth; attempt 2 CAUGHT) and NC-413 (attempt 2 MISSED: the revocation detector accepted any token time within 60 s of a new account; corrected to compare before and after; attempt 3 CAUGHT).

## 10. Slice 2 implementation (r6; Android; local, not committed)

**Authority:** CM-WPA-SLICE2-IMPL-01 (CipherMuse), PL authorization 2026-12-22 ("proceed"). Local implementation and verification only. Evidence `C:\dev\wp-a-evidence\slice2\`.

**Implemented:**
1. **Server registration:** Create account sends the email, password and date of birth (three neutral fields: Day, Month, Year) to `account.register` through an unauthenticated, App Check-attested call; the app then signs in and sends the usual verification email. The client sign-up call is gone; `scripts/check-no-client-signup.mjs` is a **mandatory FORGE step** (`firebase-guard` job; D10 closed).
2. **Neutral age screen:** the app checks only that the date is a real calendar date; the server decides. After an under-18 answer the app shows **"Join your family!"** (RD-7) and does not offer the create form again on that phone (device flag; UX only, L-2).
3. **Invite your child (owner, Family tab):** first name, email (with the plus-address hint), age group (11–12 / 13–17), the guardian declaration, and the short explanation with a Privacy Policy link; then the setup code (share or copy) or the pending state; `CONSENT_METHOD_UNAVAILABLE` shows "Child accounts aren't available yet."
4. **Child setup:** "Set up a child account" (sign-in screen) or "I have a setup code" (Join your family!): code, email, password → `children.redeem` → sign in → "Check your email to finish" → after the link, `children.activate` → the family list.
5. **Email verification before activation:** the app activates only with a verified token; the session reports PENDING_VERIFICATION until then (backend: `account.getSession` gains a `child` block for child accounts only; adult sessions unchanged).
6. **Parental management:** "Your children" with status, New setup code, Remove access (withdraw) and, for under-13s only (D4), Delete account; both actions need the guardian's password (recent sign-in).
7. **Child restrictions in the app:** no name change, join, start-family or leave controls; a child with no family sees "You're not in a family right now"; the name step is skipped (the guardian named the child). The server enforces the same (Slice 1).
8. **Preserved:** adult sign-in, password recovery, the shopping list, trial expiry (WP-B), leave, remove and account deletion.

**Demo-emulator synthetic consent (Slice 2 decision for CipherMuse):** `index.ts` uses `DEMO_EMULATOR_SYNTHETIC_CONSENT` only when the runtime is the Functions emulator with a `demo-` project (the existing `DEMO_EMULATOR` gate, as for the demo-only fake billing provider); every other runtime uses `NO_CONSENT_METHODS`. FORGE pins the expression and the gate; NC-434. It exists so the multi-emulator journey exercises the real invitation flow; it approves no method.

**Verification:** Android FORGE task list (assemble debug and release, bundle, universal APK, unit tests, lint): debug 223/223, release 124/124, core 69/69, lint no issues; JVM `ChildAccountsTest` 7/7; backend unit 577/577, emulator `wpaFamily` + `accountGetSession` 66/66; **three-emulator D3 journey 22/22 (run 3)** — owner registration, the age screen and Join your family!, teen invite and setup with verification and activation, list collaboration, the child restrictions, an under-13 invite pending then granted (test-only server change as the operator recorder would; synthetic), the child's setup, recovery by password reset without the parent, removal, deletion and the teen's removal, with the owner's list intact. Negative controls NC-432 to NC-439.

**Customer copy:** proposed in `ChildCopy` (`ChildAccounts.kt`), revised per CipherMuse CM-WPA-SLICE2-REVIEW-01 (valid-date wording; no suggestion that passwords are kept; Children's Privacy Notice link; no promise of re-invitation, which is not available; later deletion offered for under-13s only), pending PL approval. **Slice 3** is prepared, not implemented: `WP_A_SLICE3_LEGAL_RECONCILIATION.md`.

**Closure (CM-WPA-SLICE2-CLOSE-02, PL):** the parental explanation uses the PL wording verbatim; Slice 2 is engineering-closed locally (not committed). **Outstanding functional requirement before whole-family beta: re-invitation** of a removed or withdrawn child (a same-email re-invitation is refused today; see D5, L-4). **Release direction: Variant B** of `WP_A_SLICE3_LEGAL_RECONCILIATION.md` (Variant A only as an interim). Slice 3 not started.

**Remaining (unchanged boundaries):** consent methods disabled outside the demo emulator; L-1 to L-11; TB1-OBS-01 OPEN (with the possible timing channel); hosted `CHILD_EMAIL_HMAC_K1` provisioning unauthorized; no live Firebase change; physical phones and TalkBack NOT_RUN; Slice 3 (legal pages still say 18 or older).

## 11. Remaining engineering work (r7; assessment and specification only)

**Authority:** CM-WPA-SLICE3-01 (CipherMuse): prepare the remaining work; separate legally independent foundations from behaviour that needs a qualified legal determination; minimum scope and acceptance criteria. **Release direction: Variant B, whole-family participation; no adult-only external beta.** Consent methods stay disabled outside isolated synthetic testing. Nothing here is implemented or authorized.

**Rule for every item:** a *foundation* (F) may be built and verified before the legal determination, but it ships **disabled or unreachable** (a fail-closed flag or policy, as `NO_CONSENT_METHODS` and `IDEMPOTENCY_CLEANUP_ENABLED`) wherever the behaviour itself is legally dependent (L). Enabling any L item needs counsel's determination and PL authorization, recorded in the register.

### 11.1 R-RI: re-invitation of an existing child or teen account (outstanding before whole-family beta)

**Problem today:** after removal or withdrawal the child's account still exists (D4); a new invitation for the same email is refused at redemption (`EMAIL_EXISTS`; adoption awaits L-4, D5).

**Design (F, legally independent):** re-invitation binds a **new consent to the same existing account**, proven by the account holder signing in; it never adopts an account by email.
- `children.reinvite(childRef)` — guardian, verified, recent sign-in. Allowed only on the guardian's own consent that is WITHDRAWN or EXPIRED **and** names a `childUid` whose `users` document is a child account with `guardianUid` equal to the caller (the same guardian–child relationship). Creates a new consent (`priorConsentId`, the same `childUid`, the current family and epoch, the configured method for the child's band) and, if the method is immediate, a setup code (`reinvite` purpose). A consent for a different family of the same guardian is allowed; a different guardian is not (that is a guardian change: L-6).
- `children.rejoin(code)` — **authenticated**: the child signs in to their existing account (standard sign-in; "Forgot password?" if needed), with `email_verified`. The server requires: the code is valid, unexpired, not locked and has the `reinvite` purpose; its consent is GRANTED and names **this caller's uid**; the family checks of §3.6 pass. One transaction: membership ACTIVE on both edges, code consumed, consent linked. No account is created, deleted, renamed or re-passworded.
- Every failure gives one generic answer; failures count towards the code's lock (5); a code for a different uid is refused with nothing changed (no adoption).
- App: "Your children" offers **Invite again** on a removed child; the child, signed in to their own account and seeing "You're not in a family right now", gets **I have a setup code**.
- WP-D: `priorConsentId` and the new consent are covered by `remainingReferences` and V5k–V5o (no new collection).

**Legally dependent (L):** whether a withdrawn under-13 account may be kept so it can be re-invited, or must be deleted at withdrawal (L-5, L-6) — if counsel requires deletion, re-invitation of under-13s is a fresh setup (works today once the account is deleted); re-invitation of inert pre-consent or legacy accounts (adoption, L-4); a different guardian (L-6). Consent for the new invitation follows the approved method (L-1, L-6).

**Acceptance criteria:**
22. `children.reinvite` refuses (CHILD_NOT_FOUND, nothing written) unless the caller is the guardian of a WITHDRAWN or EXPIRED consent whose child account still exists and names the caller as guardian.
23. `children.rejoin` activates only the signed-in, verified account named by the consent; the same code presented by any other account is refused with nothing changed, and counts as a failure.
24. Rejoin never creates, deletes or changes an Auth account (no createUser, deleteUser or updateUser call; emulator Auth export unchanged apart from sign-in metadata).
25. A setup code and a rejoin code are not interchangeable (`children.redeem` refuses a rejoin code and vice versa); both die on reissue, withdrawal and the guardian's deletion.
26. After rejoin the child sees the family list; restrictions, withdrawal and deletion behave as for a first invitation; no eligibility record is written.
27. The three-emulator journey adds: remove → invite again → the child rejoins on their existing account (no new account) → collaborates.

### 11.2 R-PA: parental read-only access and data export

**Design (F):** `children.get` and `children.export` (spec r3 §3.7.2), guardian-only, verified, recent sign-in; one `runTransaction({readOnly: true})` plus an Auth read; the export's scope is the `remainingReferences` queries for the child (the export covers exactly what deletion removes); nothing about other members (other members' items, names or uids are omitted or redacted to the child's own records); JSON returned in the app and shared through the system share sheet (nothing stored by the app). App: "View [name]'s information" on "Your children".

**Legally dependent (L):** the scope (whether service logs and support email must be included, L-10), the format and delivery channel, whether a teen's data may be shown to the parent and whether the teen is told (L-6), and identity checks for requests outside the app (D-DEL-2). Until L-10, the foundation can ship behind `PARENTAL_ACCESS_ENABLED = false`; the support path stays the channel.

**Acceptance criteria:**
28. `children.get`/`children.export` require the guardian of that child, a verified email and a sign-in within 5 minutes; anyone else gets CHILD_NOT_FOUND.
29. The export contains every record `remainingReferences` finds for the child, and no other member's identifier, name or email (an emulator diff against the full database).
30. Both are read-only (Firestore data and update times unchanged; the WP-D no-write scan extended).
31. With the flag off, both refuse with a fixed code and write nothing; FORGE pins the production value.

### 11.3 R-AD: transition to adulthood (RD-6), including recovery without parental cooperation

**Design (F):** the state machine of spec r3 §3.7.3, TEEN_13_17 only:
- **Two-party release:** `children.release` (guardian, recent sign-in) → `releaseRequestedAt`; `account.confirmAdult(dateOfBirth)` by the young adult in their own session → the CM-FAM-01 verdict; only ADULT plus the guardian step sets `ageBand: ADULT`, `attestedAt`, removes `guardianUid`, consent RELEASED, restrictions lifted, in one transaction. The date of birth is never stored. A refusal stores nothing about the date.
- **Recovery without parental cooperation (RD-6):** `account.requestAdulthood(dateOfBirth)` by the teen alone → if the verdict is ADULT, a `RELEASE_PENDING` record with a waiting period during which the guardian sees "Asked to become an adult account" in "Your children" and can object; without an objection, the release completes at the end of the period (worker); an objection, or a guardian who no longer exists, routes to the support path (operator verification under D-DEL-2). CHILD_11_12 accounts can never use either path (they become teens only through `children.setAgeGroup` by the guardian).
- The self path ships **disabled** (`ADULTHOOD_SELF_RELEASE_ENABLED = false`) until L-11.

**Legally dependent (L):** L-11 (two-party release and the self or support path), the waiting period, whether a guardian objection can block an adult's own account, whether notice to the guardian needs an email (RD-2, TB-2), and record keeping (L-5).

**Acceptance criteria:**
32. No callable other than the release paths changes `ageBand`; `account.register` still refuses an email that has an account.
33. Release refuses a CHILD_11_12 account, a missing guardian step (two-party path), and an under-18 date of birth; a refusal stores nothing about the date (byte-identical database apart from rate-limit counters).
34. A completed release leaves an ordinary adult account: restrictions lifted, `guardianUid` gone, consent RELEASED, family membership unchanged, no date of birth stored.
35. Self path: with the flag off it refuses and writes nothing; with it on (tests only), the waiting period, guardian objection and support routing behave as above.
36. `children.setAgeGroup` (11–12 → 13–17 only, guardian, recent sign-in) and the 5-year guard of r3 §3.7.3.

### 11.4 R-RT: legally dependent retention and deletion

**Design (F):** extend `retentionWorkers.ts` with categories that are **built and tested but disabled** (one flag each, pinned in FORGE, like `IDEMPOTENCY_CLEANUP_ENABLED` before RET-S7), each with the RET safeguards (typed range queries, revalidation with update-time preconditions, bounded runs, counts only):
- expired PENDING consents (RD-4: 7 days) and dead setup codes;
- consent-record skeletons after deletion (period: L-5);
- inert registration documents with no Auth account (D8) and abandoned pre-consent or legacy accounts (RD-3: 30 days, via the bound operator deletion);
- teen accounts without a family (RD-8: suspended, 30-day cleanup);
- the age-group cascades: under-13 deletion on withdrawal, removal or the guardian's deletion (r3 §3.7 table) — disabled.
Deletions reuse the durable `account.delete` path (on-behalf actor, durable record, worker, WP-D verify), never a raw Auth deletion.

**Legally dependent (L):** every period and every cascade (L-5, L-6, RD-3, RD-4, RD-8); the 2025 COPPA written retention policy and security programme (L-5); the operator procedure for consent evidence (L-1). Activation of each flag is a separate PL authorization, as RET-S7 was.

**Acceptance criteria:**
37. Every new category is OFF in production; FORGE pins each flag; with a flag off the sweep selects nothing.
38. With a flag on (tests only), each category deletes exactly what its rule selects, keeps anything changed after selection (update-time precondition), and never touches list items (the NC-277 guard extended).
39. Account deletions from a cascade or sweep go through the durable deletion record and pass WP-D verify; `remainingReferences` is empty afterwards.
40. Reports are counts only (no uid, email, family id or name).

### 11.5 Cross-cutting

41. `remainingReferences`, verify (V5k–V5o) and the deletion scrub cover every new field (`priorConsentId`, release records).
42. FORGE: every flag and the `NO_CONSENT_METHODS` / demo-only synthetic consent wiring are pinned; the sign-up guard stays mandatory.
43. Negative controls for every new security property (CQ-NCI-01), from the next free number.
44. The legal pages describe only what is shipped and enabled (Slice 3 reconciliation r2 §1.1, §2.1 "Not yet available").
45. Customer copy for each new screen goes to the PL for approval.

### 11.6 Minimum remaining scope before whole-family beta

| Item | Foundation (legally independent) | Needs a legal determination | Before whole-family beta? |
|---|---|---|---|
| R-RI re-invitation | same guardian, existing account, signed-in rejoin | under-13 keep-or-delete (L-5/L-6), adoption (L-4), other guardian (L-6) | **Yes** (PL, CM-WPA-SLICE2-CLOSE-02) |
| R-PA parental access/export | get/export, flag off | scope, channel, teen notice (L-10, L-6) | Foundation yes; **enablement or a documented support path decided by counsel** |
| R-AD adulthood | two-party release, setAgeGroup; self path flag off | L-11, waiting period, notice (RD-2) | Two-party path recommended; self path when L-11 decided |
| R-RT retention/deletion | categories built, all OFF | every period and cascade (L-5, L-6, RD-3, RD-4, RD-8) | **The retention policy (L-5) is required before admitting under-13 accounts**; sweeps enabled per decision |
| Consent method | already built (method-agnostic, all disabled) | L-1, L-3, L-6 | **Yes** (no child account exists without it) |
| Legal pages | Variant B draft (Slice 3 r2) | L-9 | **Yes** (Option B: pages live before the Play upload) |

**Proposed sequencing (for PL authorization):** Slice 4 = the four foundations (R-RI first), all legally dependent behaviour disabled; then the legal determinations; then a small enablement slice per decision (flags, periods, copy); then Slice 3 publication (Variant B) with the approved consent method.


## 12. Slice 4 implementation (r8; local, not committed)

**Authority:** CM-WPA-SLICE4-IMPL-01 (PL authorization, CipherMuse acceptance of §11). Local implementation and testing only. No consent method activated, no hosted secret, no Firebase configuration change, nothing committed or deployed. Variant B and the whole-family closed beta remain binding.

### 12.1 What was built

| Item | Code | Production state |
|---|---|---|
| R-RI re-invitation | `children.reinvite`, `children.rejoin` (`commands/childLifecycle.ts`); `children.issueCode` and `children.list` extended (`commands/children.ts`); Android "Invite again" and the child's "I have a setup code" | Built and on, but it needs an enabled consent method: with `NO_CONSENT_METHODS` it refuses with CONSENT_METHOD_UNAVAILABLE and writes nothing |
| R-PA parental access/export | `children.get`, `children.export` (`commands/childAccess.ts`) | **Off:** `PARENTAL_ACCESS_ENABLED = false` (L-10, L-6); the support path stays the channel |
| R-AD age group/adulthood | `children.setAgeGroup` (on; 11-12 to 13-17 only); two-party `children.release` + `account.confirmAdult`; self path `account.requestAdulthood`, `children.objectAdulthood`, `completeAdulthoodRequests` (hourly tick), `resolveAdulthoodSupport` (operator) | **Release paths off:** `ADULTHOOD_RELEASE_ENABLED = false`, `ADULTHOOD_SELF_RELEASE_ENABLED = false` (L-11, RD-2) |
| R-RT retention | `workers/childRetention.ts`: seven categories, called by the hourly tick with no override | **All seven off:** `CHILD_RETENTION_POLICY` (L-5, L-6, RD-3, RD-4, RD-8) |
| Cross-cutting | guardian-field scrub, `remainingReferences`, verify V5p; FORGE pins for every flag | — |

### 12.2 Deviations from §11 (for CipherMuse review)

- **D-S4-1:** the two-party release is also behind a flag (`ADULTHOOD_RELEASE_ENABLED`), because L-11 covers it as well as the self path. §11.3 flagged only the self path.
- **D-S4-2:** `children.reinvite` also accepts a GRANTED consent whose membership was removed with `members.remove`. The old consent is closed (WITHDRAWN) in the same transaction, so only one consent is ever live.
- **D-S4-3:** a rejoin consent keeps no email hash: the account is bound by uid. The old consent gets `supersededBy` and is hidden from `children.list`; the new one has `priorConsentId`, `purpose: REJOIN` and `rejoinedAt`.
- **D-S4-4:** export redaction, so it holds nothing about other members:
  - change records keep only the command and the time; r3 §3.7.2 listed their replies, but a reply can describe other members;
  - another member's item appears only as the fact that the child last changed it;
  - attribution paths that name another member are redacted;
  - `notIncluded` lists what is left out: service logs, support email, replies, others' item content.
- **D-S4-5:** the self path's request lives on `users/{uid}.adulthoodRequest`, so it survives a guardian's withdrawal. An objection moves it to SUPPORT_REVIEW; it never cancels it (no indefinite veto). An absent guardian goes straight to support. Operator resolution is the function `resolveAdulthoodSupport`; an operator CLI is not built.
- **D-S4-6:** `account.register`'s write-ahead document carries a `registeringUntil` timestamp, removed once createUser succeeds. This gives the inert-registration category a typed selector; it holds nothing personal. The Slice 1 D8 test expectation was updated for the field.
- **D-S4-7 (defect fixed, Slice 1):** a child's `users/{uid}.guardianUid` named a deleted guardian, and neither the scrub, `remainingReferences` nor verify found it. Now:
  - the scrub redacts it, and the account stays a child account (its cascade is L-5/L-6, off);
  - `remainingReferences` finds it;
  - verify **V5p** checks it;
  - the FORGE pin is extended.
- **D-S4-8 (defect found in Slice 4):** after a release to adulthood the former guardian could still withdraw or delete through the RELEASED consent, ending the adult's membership. Both are now refused with CHILD_NOT_FOUND.
- **D-S4-9:** `children.list` adds `reinvitable`, `awaitingRejoin` and `adulthoodRequest`. While a re-invited child has not rejoined, the guardian may get a new rejoin code.
- **D-S4-10:** the Android UI is built only for R-RI. R-PA and R-AD screens are not built while their flags are off: a control that always refuses would present an unavailable feature (criterion 44).
- **D-S4-11:** RD-3 legacy accounts (no `ageBand`) have no selection signal, so that category is not built. RD-3 pre-consent accounts are covered by `unactivatedChildAccounts`: redeemed, never activated, deleted after 30 days through the durable path.
- **D-S4-12:** `teensWithoutFamily` and `under13Cascade` use bounded equality scans (`ageBand ==`) to avoid new composite indexes. Beyond the batch size they can starve; the enablement slice should add a cursor or a family-ended marker. Nonblocking while they are off.
- **D-S4-13:** periods proposed for the enablement decisions, not decided:
  - waiting period 14 days;
  - the guardian's release step valid 30 days;
  - the 5-year guard counted as 5 × 365 + 2 days;
  - date-of-birth attempts limited to 5 per account per hour;
  - dead codes deleted 7 days after expiry;
  - consent skeletons kept 3 years;
  - inert registrations removed after 1 day;
  - RD-3 and RD-8 at 30 days;
  - the under-13 cascade at 0 days.
- **D-S4-14:** no new scheduled function. Child retention and the adulthood completion run inside the existing hourly lifecycle tick, with counts logged under `ret_child_*`.

### 12.3 Criteria

Criteria 22-26, 28-41: emulator tests in `backend/functions/test/emulator/wpaSlice4.test.ts`, FORGE pins in `scripts/forge/tests/wp-a-family.test.mjs` and `wp-d.test.mjs`. Criterion 27: the three-emulator journey, step 9. Criterion 42: FORGE pins. Criterion 43: NC-440 to NC-462. Criterion 44: the legal pages are unchanged; nothing newly enabled, so Slice 3 r2 §2.1 "Not yet available" still holds. Criterion 45: the new copy is listed for PL approval in the register row. Results: §12.4.

### 12.4 Results (local; evidence `C:\dev\wp-a-evidence\slice4\`)

- Emulator `wpaSlice4` (criteria 22-26, 28-41): attempt 1 20/24 (test fixture used invalid item categories; kept), attempt 2 24/24, attempt 3 after the NC-442 strengthening 24/24.
- Backend unit: attempt 1 580/581 (callable-count pin 28 to 37; kept), attempt 2 581/581.
- Full backend emulator regression: attempt 1 719/720 (the Slice 1 D8 test pinned the old write-ahead fields; D-S4-6 adds `registeringUntil`; kept), attempt 2 **720/720**.
- FORGE self-tests: 377/377 during development; final run 374/377 (`classify` and `r4a-hosted` failed with git "Permission denied" in temporary repositories while Gradle ran concurrently: the Windows flake GAI-WPB-01; kept), those two files rerun alone 71/71.
- Android FORGE task list (`assembleDebug assembleRelease bundleRelease :app:packageReleaseUniversalApk test lint`) PASS: debug 225/225, release 126/126, lint no issues; `ChildAccountsTest` attempt 1 compile error (test name with `:`; kept), attempt 2 9/9. Sign-up guard PASS.
- Three-emulator D3 journey (criterion 27, step 9: remove, re-invite, rejoin the same account, collaborate): run 1 failed waiting for an item in the collapsed purchased section (script defect), run 2 failed at the Slice 2 verification step (email-verification timing), run 3 **PASS 28/28**. All kept.
- **Negative controls NC-440 to NC-462: 23/23 CAUGHT.** 18 on attempt 1. NC-442 MISSED on attempt 1 (token revocation has one-second resolution; the test now waits 1.1 s) and CAUGHT on attempt 2. NC-447, NC-452 and NC-457 INVALID on attempt 1 (mutants did not compile, TS6133) and CAUGHT on attempt 2. NC-443 INVALID on attempts 1 and 2 (TS6133, TS18048) and CAUGHT on attempt 3. Every edited file restored and confirmed by SHA-256 after each attempt.
- Defects found and fixed in Slice 4: D-S4-7 (guardian reference left on the child after guardian deletion) and D-S4-8 (former guardian could end an adult's membership).
- Not run: FORGE, GAI D4, hosted, physical phones, TalkBack. All legally dependent behaviour remains off (flags false, retention categories disabled).

## 13. Slice 4 reconciliation (r9; CM-WPA-SLICE4-REVIEW-01; local, not committed)

CipherMuse disposition: ACCEPT WITH TARGETED RECONCILIATION AND DEFERRED RELEASE CONDITIONS. The architecture and implementation of §12 are kept. Evidence: `C:\dev\wp-a-evidence\slice4-recon\` (pre-change copies of the five edited files in `pre-change\`).

### 13.1 CM-S4-01: the age-group change

Checked against consent, privacy and retention:
- **Consent: no bypass.** The change needs the guardian's GRANTED, unsuperseded consent. It only moves 11-12 to 13-17 (the parser accepts nothing else, so a teen can never become an under-13 on the weaker teen method). The existing 11-12 consent, granted with the stronger method, stays as the consent.
- **Adulthood: no shortcut.** The 5-year guard counts from when the 11-12 group was first set. The change keeps that time.
- **Privacy: protections end on the guardian's word.** After the change, guardian delete (L-6) and the under-13 retention cascade no longer apply. No date of birth is involved.
- **Retention: defect found and fixed (D-S4-15).** The change was accepted for a child whose access had been removed (consent still GRANTED) or who had been re-invited and had not yet rejoined. Those children are covered by the under-13 cascade, so the change would have moved them out of it. It is now refused with AGE_GROUP_CHANGE_REFUSED unless the consent is the child's live consent (`users.consentId`) and the child has an ACTIVE membership.
- **Disabled (D-S4-16).** The change is legally dependent, so it is now behind `AGE_GROUP_CHANGE_ENABLED = false`. While the flag is off it refuses with the new code AGE_GROUP_CHANGE_UNAVAILABLE before reading or writing anything. FORGE pins the flag and the gate-first order. Enabling it needs counsel's determination (L-5, L-6, L-11) on whether the guardian's statement is enough to end under-13 handling. There was no production exposure before the fix: no consent method is enabled, so no child account exists in production.

### 13.2 CM-S4-02: independent adulthood recovery

- **Kept:** the self path needs no parental cooperation. An objection sends the request to support review (SUPPORT_REVIEW) and is never a veto. With no guardian, the request goes straight to support.
- **Corrected (D-S4-17):** every release now records `users.adulthoodBasis`. The three values are `GUARDIAN_AND_SELF_DECLARED` (two-party), `SELF_DECLARED_UNCONTESTED` (self path after an uncontested waiting period) and `SUPPORT_REVIEWED` (operator resolution). None of them names verification, and a test pins that. No copy, page or record describes a self-path release as verified adulthood.
- **For L-11 at enablement:** a self-declared birth date plus an elapsed waiting period is not independently verified adulthood. Counsel must decide whether `SELF_DECLARED_UNCONTESTED` is enough to release, or whether a self-path completion must go to support verification first. Either way there is no guardian veto. The flags stay off.

### 13.3 CM-S4-03: starvation-free retention is mandatory (MR-RT-1)

**MR-RT-1 (activation condition).** No child retention category may be activated until its selection is starvation-free. Acceptable mechanisms are a resumable cursor (ordered on the selection field, persisted between ticks), a query narrowed to eligible documents, or an equivalent. The required test: with more than one batch of ineligible documents ahead of an eligible one, the eligible document is acted on within a bounded number of ticks.

Inspection shows this affects all seven categories, not only the two named in D-S4-12. Each query also selects documents that are permanently skipped:
- expiredPendingConsents: EXPIRED consents keep `expiresAt`.
- deadSetupCodes: CONSUMED codes keep `expiresAt`.
- consentSkeletons: every older consent is selected, GRANTED ones included.
- unactivatedChildAccounts: every consumed code is selected, activated children included.
- teensWithoutFamily and under13Cascade: the equality scan selects every teen or every under-13.
- inertRegistrations: a document with an unexpected shape is skipped; rare.

D-S4-12 is superseded by MR-RT-1. This is nonblocking while every category is off.

### 13.4 CM-S4-04: minimum secure operator tooling

The tools reuse the WP-D operator pattern:
- the approved-project check;
- `enforceIdentity` with a bound operator profile;
- the readiness attestation (MAX_ATTESTATION_AGE);
- the restricted storage root `C:\PenningtonLabs-Restricted\BaileysCart\PrivacyOperations\`;
- append-only correlation records;
- outcome-only output, with no personal data on the console;
- FORGE pins.

The minimum set:

| Tool | Wraps (exists) | Needed when | Minimum behaviour |
|---|---|---|---|
| T-1 consent recording | `ops/recordConsent.ts` `recordConsentGrant` | Before admitting any child whose method is not immediate (SIGNED_FORM for 11-12) | Operator stores the evidence under the restricted root; passes the opaque `evidenceRef`; refuses unless the method is enabled; the 7-day expiry applies; outcome only |
| T-2 parental access support export | `commands/childAccess.ts` `collect()` (read-only) | Whole-family beta while `PARENTAL_ACCESS_ENABLED` stays off (L-10): the documented support path for a parent's review and export request | Guardian identity confirmed out of band by the account email and a recent in-app action; read-only transaction; output file written only under the restricted root; same scope and redaction as `children.export` |
| T-3 adulthood support | `resolveAdulthoodSupport`, plus a read-only SUPPORT_REVIEW list (opaque refs and counts) | Only when `ADULTHOOD_SELF_RELEASE_ENABLED` is enabled (L-11) | Verification record stored under the restricted root; RELEASE or DECLINE; basis `SUPPORT_REVIEWED` |

T-1 and T-2 are required for the whole-family beta. T-3 is required before the beta admits a teen who could turn 18 during it, because independent recovery (CM-S4-02) is then needed and depends on L-11. Whether to admit such teens is a PL decision (RD-S4-A).

### 13.5 Results (targeted; unaffected suites not repeated)

- Build PASS. Emulator `wpaSlice4` **27/27** on attempt 1 (24 earlier tests plus 3 new); after the negative controls it was rebuilt on the restored source and rerun, 27/27.
- Unit **582/582**. The log also keeps a failed `npm run test:unit` call (the script does not exist; `npm test` ran).
- FORGE `wp-a-family` + `wp-d` **56/56**.
- **Negative controls NC-463 to NC-467: 5/5 CAUGHT on attempt 1.** Each was caught by its named test and its mutation-specific assertion. Both edited files were restored and confirmed by SHA-256.
  - NC-463: flag check removed.
  - NC-464: ACTIVE-membership guard removed.
  - NC-465: self basis mislabelled.
  - NC-466: a basis claims verification.
  - NC-467: flag turned on, caught by FORGE.
- The live-consent check alongside the ACTIVE-membership check is a redundant defence. It cannot be shown on its own, so it has no separate NC.
- Not repeated (unaffected): the full emulator regression, Android, the journey and the Slice 4 NC-440 to NC-462 batch. The Android client calls neither `children.setAgeGroup` nor the release paths.
- All earlier evidence is kept unchanged: NC-442 and its detector strengthening, the invalid NC-443, NC-447, NC-452 and NC-457 mutations, journey runs 1 and 2, and the qualified Windows FORGE runs (GAI-WPB-01).


## 14. Slice 5: operational readiness (r10; CM-WPA-SLICE5-IMPL-01; local, not committed)

Authorized scope: T-1, T-2, T-3 and MR-RT-1, on the WP-D operator pattern. All legally dependent operations stay disabled outside isolated synthetic testing. Evidence: `C:\dev\wp-a-evidence\slice5\` (pre-change copies of the edited files in `pre-change\`).

### 14.1 What was built

- **MR-RT-1, starvation-free child retention** (`persistence/retentionCursors.ts`; `workers/childRetention.ts`):
  - Each of the seven categories scans one ordered, single-field query: its selection field, then the document ID. No composite index.
  - A persisted cursor per category (`childRetentionCursors/{category}`) makes each tick read the next page.
  - A short page ends the cycle and removes the cursor. Every selected document is therefore visited within ceil(N / page) + 1 ticks, however many documents ahead of it are permanently skipped.
  - **Bounded:** one page (50) per enabled category per tick, inside the existing hourly tick. No new scheduled function.
  - **Interruption recovery:** the cursor moves only after its whole page has been judged. An interrupted tick re-reads the same page, and every write is revalidated (update-time preconditions, or the durable deletion record's exclusive create), so nothing is applied twice. A document that fails to judge does not hold the scan.
  - **Cursor privacy:** for the three `users` scans the cursor's document ID is an account uid.
    - It is set only to a page document whose users document still exists (read in the cursor transaction).
    - Account deletion moves any cursor naming the deleted uid to the preceding document of its scan, after the users document is gone (`scrubRetentionCursors`). The position is kept and no reference remains.
    - `remainingReferences` and WP-D verify (new check **V5q**) look for it.
  - Production is unchanged: every category stays off, and a disabled category reads and writes nothing, including its cursor.
- **Adulthood completion worker:** the same starvation existed there. An objection or a missing guardian now sets `adulthoodRequest.completesAt` to null, so a request with support is never selected again (D-S5-3).
- **T-1 record-consent** (`scripts/ops/record-consent.mjs` → `ops/childOps.ts` → the existing `recordConsentGrant`):
  - Arguments: consent reference, method, evidence reference.
  - The evidence (the signed form) must already be stored in the restricted root as `<ref>.bc-evidence`; only the reference reaches Firestore.
  - Refused before any SDK call unless the method is enabled. Production enables none (NO_CONSENT_METHODS), and an immediate method needs no operator record.
  - Destructive identity limited to the Firestore set (`REMEDIATION_REQUIRED`); the receipt records `remoteWrites`.
- **T-2 child-export** (read-only):
  - Answers a guardian's support request (stored as evidence) with exactly the in-app export. `buildChildExport` is now shared with `children.export`: the same authorization, scope and redaction, with no behaviour change.
  - The guardian's account must be verified and must be the child's guardian (consent and users document). Both emails are prompted.
  - Written only as a protected `<uuid>.bc-child-export.json` in the restricted root; the console shows a count only.
  - Refused unless `PARENTAL_EXPORT_SUPPORT_ENABLED` (new, false; L-10).
- **T-3 adulthood-support:**
  - `list` (read-only) shows the SUPPORT_REVIEW queue as hashed references, times and reasons.
  - `resolve` takes RELEASE or DECLINE with the operator's verification record. The evidence file is required, the email is prompted twice, and the receipt is written.
  - `resolveAdulthoodSupport` now requires an evidence reference and records it on release (`adulthoodEvidenceRef`, basis `SUPPORT_REVIEWED`).
  - A self-declared date of birth or an elapsed waiting period is never accepted as verification.
  - Refused unless `ADULTHOOD_SELF_RELEASE_ENABLED` (false; L-11).
- **Unchanged:**
  - Deletion scope-binding: the bound delete and `account.delete` are untouched; the cursor scrub runs inside the existing idempotent `deleteAccountData`.
  - Account ownership: no tool creates, changes or deletes an Auth account.
- **Records:** runbook section 12 (procedure), and FORGE pins for the wrappers, the defaults, gate-before-session, identities, the evidence checks, the cursor loop, the scans and V5q.

### 14.2 Deviations (for CipherMuse review)

- **D-S5-1:** a fifth legally dependent switch, `PARENTAL_EXPORT_SUPPORT_ENABLED` (false). The support channel for a guardian's request is itself an L-10 determination, separate from in-app access.
- **D-S5-2:** the T-1 and T-3 write identity reuses `WPD_DESTRUCTIVE_SA` with the Firestore-only permission set (`REMEDIATION_REQUIRED`), as `scrub-reverse-edges` does. No new service account.
- **D-S5-3:** the adulthood completion worker's starvation is fixed by clearing `completesAt`, not by a cursor. Its remaining skip reasons are transient.
- **D-S5-4 (superseded by D-S5-7, §14.5):** the receipt is written after the remote write; there is no write-ahead intent as in the bound delete. Both operations are idempotent (a rerun answers `ALREADY_GRANTED` or `NOT_IN_REVIEW`), and a failed receipt exits 8 with the outcome printed.
- **D-S5-5 (superseded by D-S5-8, §14.5):** T-2 confirms guardian identity by their verified account plus the stored request. How the request is received (from the account email) is procedural, in runbook section 12.
- **D-S5-6:** T-1 takes the consent reference on the command line (an opaque random ID, as WP-D prints record IDs). How a signed form carries the reference is part of enabling a method (L-1).

### 14.3 Results

- **Build:** PASS (`logs/build-attempt1.log`).
- **wpaSlice5 (new, 24 tests):** 24/24 on attempt 1. After a change to an assertion message it was rerun as attempt 2, 24/24 (the pre-NC baseline), and after the negative controls on the rebuilt, restored source, 24/24 (`emu-slice5-post-nc.log`).
- **Full emulator regression** (auth, Firestore and Functions emulators; emulator, rules and e2e suites): **747/747**, exit 0 (`emu-full-regression-attempt1.log`).
- **Unit:** 582/582. **FORGE** `wp-a-family` + `wp-d`: 64/64, and again 64/64 after the negative controls.
- **FORGE self-tests:**
  - Attempt 1 was invoked with a directory and is invalid (kept).
  - Attempt 2: 363 passed; 2 failed and 20 were cancelled, all in `classify.test.mjs` and `r4a-hosted.test.mjs` (git exit 128 in temporary repositories while the emulator regression ran concurrently; the known Windows flake GAI-WPB-01).
  - Those two files rerun alone: 71/71 (`forge-tests-rerun-classify-r4a.log`).
- **Negative controls NC-468 to NC-485: 18/18 CAUGHT on attempt 1.** Each is bound to its named test and a mutation-specific assertion (CQ-NCI-01). All 8 edited files were restored and SHA-256 confirmed (`nc/post-nc-restore-check.txt`).
- **Checks:** verity-check PASS; docs-check PASS.

### 14.4 Remaining for the whole-family beta

- **Legal and PL:** L-1, L-3, L-6 (consent method); L-5, RD-3, RD-4, RD-8 (retention periods; the categories to enable); L-10 (support export and/or in-app access); L-11 and RD-S4-A (adulthood); approval of the copy; publication of the legal pages (Variant B).
- **Engineering, each separately authorized:**
  - enable the approved method and the categories L-5 requires (the under-13 cascade before any under-13 admission);
  - the signed-form reference flow, if SIGNED_FORM is chosen;
  - hosted `CHILD_EMAIL_HMAC_K1`;
  - hosted provisioning and O-1 to O-7 for the operator tools (WP-D readiness);
  - TB1-OBS-01 (OPEN);
  - commit, PR, FULL FORGE, GAI D4, merge, deployment, physical phones.

### 14.5 Reconciliation (r11; CM-WPA-SLICE5-REVIEW-01)

CipherMuse disposition: ACCEPT WITH TARGETED CORRECTIONS AND DEFERRED RELEASE CONDITIONS. Evidence: `C:\dev\wp-a-evidence\slice5-recon\` (pre-change copies in `pre-change\`). The Slice 5 evidence seal is unchanged.

**CM-S5-01, durable operator audit trail (D-S5-4 superseded by D-S5-7).** T-1 and T-3 now follow the WP-D intent and readback pattern (`boundDeletion.ts`):
1. **Before any remote write:**
   - a subject lock, `<subject>.childops.lock`, created exclusively;
   - the operation's intent, `<operationId>.bc-childops.json`: exclusive create, protected, resolution null.
   If either cannot be written, the tool refuses (`INTENT_NOT_PERSISTED`, `remoteWrites: NONE`).
2. **The write carries the operation id:** `consents/{ref}.operationId` (GRANTED or EXPIRED) and `users/{uid}.adulthoodOperationId` (RELEASED or DECLINED).
3. **Readback:** a read-only transaction. `remoteWrites` is:
   - `OCCURRED` only when the document shows this operation's own id;
   - `NONE` for an outcome that changes nothing;
   - otherwise `NOT_OBSERVED` (result `READBACK_MISMATCH` or `ERROR`).
4. **Resolution:** appended by an atomic replace (temporary file, protection check, rename). Append-only: the intent never changes, a resolution is never rewritten and observations only grow. The lock is released after this step.
5. **Interruption or a failed resolution:**
   - exit 8, `RESOLUTION_NOT_PERSISTED`, `reconcile: REQUIRED`;
   - the intent and the lock stay, so any run on the subject is refused with `SUBJECT_BUSY`, writes nothing and cannot duplicate the operation;
   - `reconcile --operation <file>` (read-only identity) checks the journal's checksum, tool and project, reads back, resolves it and releases the lock;
   - on a journal that is already resolved, `reconcile` only appends an observation.
   The original audit trail is never lost or rewritten, and an outcome is reported only as the readback shows it.

**CM-S5-02, guardian identity (D-S5-5 superseded by D-S5-8).** A verified account and a stored message are no longer enough. Restoring the §13.4 "recent in-app action":
- **The in-app request:** a new callable, `children.requestSupportExport`, behind `PARENTAL_EXPORT_SUPPORT_ENABLED`. While the switch is off it answers `SUPPORT_EXPORT_UNAVAILABLE` before anything is parsed, read or written.
  - **Requester control:** the guardian's verified email, and an ID-token `auth_time` within 5 minutes.
  - **Current guardian authority:** the same check as `children.export`, made inside the transaction.
  - **Stored:** one request for one child, `users/{guardian}.supportExportRequest` (requestRef, childRef, createdAt, authTime, expiresAt = 72 hours). A new request replaces the previous one.
- **The tool, T-2** (`--request <requestRef> --evidence <ref>`). The evidence is the guardian's message quoting the reference, received from the account's email address. The tool fails closed:
  - `REQUEST_NOT_FOUND`: the reference is not the current request on that guardian's account;
  - `REQUEST_EXPIRED`;
  - `REQUEST_MISMATCH`: the request names another child;
  - `NOT_GUARDIAN_OF_CHILD`: guardian authority is checked again in the export's own read-only transaction;
  - `REQUEST_ALREADY_FULFILLED`: each request is answered once, through an exclusive `<requestRef>.bc-export-request.lock` written before the export file;
  - `EVIDENCE_MISSING`.
  A refused request is not spent. Delivering the file stays an L-10 step.
- **Deletion:** the request lives only in the guardian's own users document, which account deletion removes. It adds no new collection and no reference on another account.

**Other dispositions:**
- **D-S5-1:** accepted.
- **D-S5-2:** accepted conditionally, pending hosted least-privilege verification (O-1 to O-7).
- **D-S5-3:** accepted, subject to bounded processing and no indefinite starvation; see D-S5-9.
- **D-S5-6:** accepted conditionally. References authorize nothing on their own:
  - a consent reference needs an enabled method, the evidence file and the write identity;
  - a request reference needs the guardian's own account, the in-app request, the evidence and current authority. The test "the reference alone authorizes nothing" pins this.
- **MR-RT-1:** retained unchanged, including interruption recovery, cursor privacy and the deletion safeguards.

**Deviations:**
- **D-S5-7:** the journal keeps the T-3 subject's uid in the restricted root for the readback, as the WP-D correlation does. Only hashed references are printed.
- **D-S5-8:** the request is stored on the guardian's users document, not in a new collection, so that deletion stays complete without a new scrub. A guardian has one current request.
- **D-S5-9:** the completion worker now sends a selected request it cannot complete (not PENDING, or the 5-year guard not met) to support review with `completesAt` cleared, instead of skipping it. Neither case is reachable through today's paths; the change makes "no indefinite starvation" hold by construction. The only skip left is a concurrent change, which clears on the next tick. Each tick processes at most 25 requests.

**Results (targeted, then full regression on the restored build):**
- **wpaSlice5:** 32 tests.
  - Attempt 1: 30/31. The T-3 test read the old output key `record`, now `subject`.
  - Then wpaSlice5 + wpaSlice4: 58/58, then 59/59 with the D-S5-9 test.
  - Pre-NC baselines: 31/31, and 32/32 after the NC-489 assertion reorder.
- **Full emulator regression after the negative controls: 755/755.**
- **Unit:** attempt 1 582/583. The callable inventory pin in `r4aHosted.test.ts` counted 37; it is now 38 with `children.requestSupportExport`, and the App Check assertion is unchanged. Attempt 2: 583/583.
- **FORGE:** `wp-a-family` + `wp-d` 68/68 (4 new CM-S5 pins). The full self-test run was 389/389 alone, with no Windows flake this time.
- **Negative controls NC-486 to NC-502: 17/17 CAUGHT.** Each is bound to its named test and a mutation-specific assertion (CQ-NCI-01); files restored and SHA-256 confirmed after each batch. All failed attempts are kept:
  - NC-489 attempt 1 and NC-492 attempt 1 were INVALID: `null && operationId` does not compile (TS2873), so no test ran.
  - NC-490 attempt 1 was INVALID: with a fixed test clock, the rewritten resolution was byte-identical, which the append-only guard rightly allows. The test now advances the clock.
  - NC-489 attempt 2 was INVALID: the readback caught the mutation (`READBACK_MISMATCH`) before the bound assertion. The test now checks the operation id first.
  - Caught: NC-489 on attempt 3, NC-490 and NC-492 on attempt 2, the other 14 on attempt 1.
- **Checks:** verity-check PASS; docs-check PASS.

### 14.6 Final safeguards (r12; CM-WPA-SLICE5-FINAL-01)

CipherMuse disposition: CONDITIONAL ACCEPTANCE. Implementation and architecture retained; the remaining r11 dispositions accepted, with the existing legal and hosted conditions. Evidence: `C:\dev\wp-a-evidence\slice5-final\` (pre-change copies in `pre-change\`). The earlier seals are unchanged.

**CM-S5-03, inconclusive readback.** The journal is resolved, and the subject lock released, only when the outcome is conclusive:
- **OCCURRED:** the readback shows this operation's id (run or reconcile; basis `READBACK`).
- **NONE:**
  - the write's transaction returned an outcome that changes nothing (run; basis `NO_WRITE_OUTCOME`); or
  - `reconcile` finds the subject still in the exact state the write requires, without this operation's id, at least `SETTLE_MS` (1 hour) after the intent (basis `SETTLED_ABSENCE`, outcome `NOT_APPLIED`). The hour is longer than any write of the run can still commit: a Firestore transaction lives at most 270 seconds, and the Admin SDK makes at most 5 attempts.
  - The pre-write states: a T-1 consent still `PENDING_VERIFICATION`; a T-3 account still `TEEN_13_17` with its adulthood request in `SUPPORT_REVIEW`.

Any other result is inconclusive:
- **A run** ending `ERROR` or `READBACK_MISMATCH` appends an observation (`by: RUN`), keeps the resolution null and the lock held, and answers exit 3 with `reconcile: REQUIRED`. Further runs on the subject are refused with `SUBJECT_BUSY`, so no further remote write happens.
- **A reconcile** that cannot establish OCCURRED or NONE appends an observation (`by: RECONCILE`) and answers `UNRESOLVED`, exit 3, with the lock still held:
  - reason `NOT_SETTLED`: run it again after the hour;
  - reason `SUBJECT_CHANGED`: escalate to the Project Lead. A changed or missing subject is never taken as absence.

Reconcile stays read-only in Firestore (a READ_ONLY session and read-only transactions) and append-only in the journal (the existing guard). The operation id, intent and every earlier observation are kept. Journal format version 3 adds `basis` to the resolution and `by` to observations.

**CM-S5-04, child deletion coverage (D-S5-10, amending D-S5-8).**
- **The request names the child account:** `children.requestSupportExport` now stores `childUid` (taken from the authority check) with the request. The users document is server-only under the Firestore rules, so no client reads it.
- **Deleting the child:** `scrubChildRecords` removes `supportExportRequest` from any guardian's users document whose request names that child.
- **Deleting the guardian:** the request goes with the guardian's users document, as before.
- **Verification:** `remainingReferences` and WP-D verify check V5r (`users`, `supportExportRequest.childUid`, `SUPPORT_REQUEST_CHILD_FIELD`) look for a leftover request.
- **The tool:** T-2 also requires the request's `childUid` to be the child account (`REQUEST_MISMATCH`). After either deletion it refuses with `REQUEST_NOT_FOUND`, even while the Auth account still exists.
- **D-S5-10:** D-S5-8 said the request added no reference on another account. It now names the child's uid, so that deletion and verification can find it by uid, as the other child references are found.

**Results:**
- Results: build OK; wpaSlice5 emulator suite 36/36; full emulator regression 503/503; unit 583/583; FORGE self-tests 392/392; docs-check PASS (67 files); verity-check PASS. Negative controls NC-503 to NC-514: 12/12 CAUGHT (8 on attempt 1; NC-503, NC-505, NC-510 and NC-514 INVALID on attempt 1 and CAUGHT on attempt 2: assertion order, two TS6133 unused-symbol build failures, and a regex detector with unescaped parentheses). All attempts and restore checks are kept. No hosted access. See register row WPA-S5F-VERIFY and `slice5-final\logs\`.

#### 14.6.1 Closure confirmation (CM-WPA-SLICE5-CLOSE-01)

- **Regression scope.** The 503/503 run covered `emulator` only. The earlier 755/755 run also covered `rules` (213) and `e2e` (43) with the functions emulator. The affected e2e subset was run against the candidate: 43/43. `rules` is unaffected (firestore.rules unchanged), so its 213/213 stands. See register WPA-S5F-CLOSE-01.
- **SETTLE_MS and overwrite safety.** The 1 h bound is derived from documented platform limits (270 s per transaction; at most 5 Admin SDK attempts). NONE requires the run's durable marker to be absent, the pre-write state, and the settle period elapsed. No writer removes the marker, so a landed write later overwritten to the pre-write fields still reads OCCURRED. Inconclusive outcomes keep the lock. See register WPA-S5F-CLOSE-02.
- **Disposition:** Slice 5 CLOSED LOCALLY. Release conditions unchanged.

## 15. CM-WPA-OPS-01: conclusive operator outcomes (r13; PL CM-WPA-OPS-01-IMPL; local, not committed)

This section supersedes the §14 settlement rule for T-1 and T-3. Register rows OPS01-AUTH, OPS01-IMPL, OPS01-DEV and OPS01-VERIFY (v1.51) hold the detail.

| Rule | r13 behaviour |
|---|---|
| Server time | Settlement compares only Firestore snapshot read times. The operator's clock and `intentAt` are never used. |
| Conclusion evidence | After its write call returns or throws, the run appends a RUN observation (`concluded: true`, server time, `writeQueued`). |
| OCCURRED | A readback shows this operation's marker. |
| NONE (run) | Only when no attempt of the write call queued a write (`onWriteQueued` never called): NO_WRITE_QUEUED. |
| NONE (reconcile) | The conclusion record exists, the subject is in its pre-write state without the marker, and at least SETTLE_MS (1 h) of server time has passed since the earliest server time recorded at or after that record: SETTLED_ABSENCE. |
| Otherwise | The journal stays unresolved and the subject locked: NO_CONCLUSION_EVIDENCE, SUBJECT_CHANGED or NOT_SETTLED. Alternative A: no unlock, override or forced NONE. |
| Reconcile | Read-only in Firestore; append-only in the journal. |
| Journal changes | Made under an exclusive journal mutex, from the copy re-read inside it, and checked append-only against that copy. |
| GAI-WPA-01 | Only the two journaled writers set a marker, none clears one, and every full user-document write keeps the existing data (emulator tests and a FORGE pin). |

**Verification:** PL-PP-WP03-158 and -159 (PARTIAL); NC-515 to NC-525. The affected operator functions stay disabled (no consent method enabled; `ADULTHOOD_SELF_RELEASE_ENABLED` off).
