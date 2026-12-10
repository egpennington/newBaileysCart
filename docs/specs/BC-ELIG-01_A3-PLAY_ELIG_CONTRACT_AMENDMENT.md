# A3-PLAY ELIG: contract amendment (BC-ELIG-01 trial eligibility)

**Approval:** Project Lead (penguinPrime), decisions D-E0 to D-E6, D-Y1 to D-Y4, D-ELIG-G1, D-ELIG-E1, D-ELIG-K1, D-G02-1, D-NAME-1 (2026-12-10); CipherMuse architecture review. Register v1.29.
**Status:** ratified contract text. **Effective only when BC-ELIG-01 is implemented, verified (FORGE, GAI D4) and merged.** Until then `BC-PLAY-READY-01_A3-PLAY_R2_CONTRACT_AMENDMENT.md` §4 applies unchanged, including R-3.
**Amends:** `docs/specs/BC-PLAY-READY-01_A3-PLAY_R2_CONTRACT_AMENDMENT.md` (kept byte-identical).

## 1. Superseded text

A3-PLAY R2 §4, row "`users/{uid}`, its `memberships`, `trialLedger/{uid}`, `invitePreviewThrottles/{uid}`": the sentence "A new account may get a fresh trial (R-3); no email-derived identifier is kept." is superseded by §§2–6. The rest of that row (those documents are deleted with the account) is unchanged.

## 2. Eligibility rules

- A caller receives the 21-day introductory trial at `families.create` only when the account has **no account-level eligibility fact** and **no counting eligibility record** exists for any verified email address bound to it.
- Facts: a trial create (`TRIAL_CONSUMED`); a committed `invites.accept` (`MEMBERSHIP_ACCEPTED`), whatever the membership's later duration. Invitations, previews and expired invitations create no fact.
- Email identity: the Firebase Auth record's **verified** email, normalized by trimming and lowercasing only. ID-token email claims are never used.
- A record **counts** while it has at least one holder, or until its `expiresAt` (400 days after its last holder released it). Expiry is evaluated at every decision; physical removal by the scheduled worker never extends it.
- Joining a family is never gated by eligibility.

## 3. Server data (Firestore rules deny all client access)

| Document | Fields |
|---|---|
| `trialEligibility/{keyId}.{hmac}` | `keyId`; `facts {trialConsumed?, membershipAccepted?}`; `firstFactAt`; `holders` (keyed hashes of account ids, never uids); `expiresAt` (null while held); `schemaVersion`. **No** email, uid, name, family, list or device data |
| `users/{uid}` | adds `eligibilityFacts {trialConsumed?, membershipAccepted?, adoptedPriorHistory?}` (kept for the account's lifetime) and `eligibilityRefs` (at most 8 record ids) |

`hmac = HMAC-SHA-256(key[keyId], "bc-trial-elig:v1:" + normalizedEmail)`, base64url. Holder token = `HMAC-SHA-256(key[keyId], "bc-elig-holder:v1:" + uid)`.

An account adds and removes **only its own** holder token. Evicting a ninth bound address, or deleting the account, removes this account's token; a record is released only when its last token is removed.

## 4. Changed commands

| Command | Change |
|---|---|
| `families.create` | Trial only when eligible (§2); records `TRIAL_CONSUMED` (record and account). **Ineligible while billing is NOT_OFFERED: rejected `SUBSCRIPTION_REQUIRED`; nothing is written.** |
| `invites.accept` | Unchanged response; records `MEMBERSHIP_ACCEPTED` (record and account) and adopts counting records for the caller's verified address |
| `account.delete` (and operator deletion) | Additionally removes the account's holder token from every bound record, in the revocation transaction |
| `account.getSession` | Response adds `eligibility {trial: ELIGIBLE \| INELIGIBLE, reason: NONE \| PRIOR_TRIAL \| PRIOR_MEMBERSHIP}` and `endedMembership` (this account had an accepted membership that is no longer ACTIVE). `trialEligible` is kept with the same meaning as `eligibility.trial == ELIGIBLE`. Hints only; commands decide |

## 5. New command: `account.confirmEmail` (export `accountConfirmEmail`)

| | |
|---|---|
| Request | `{apiVersion, opId}`; the account is always the caller |
| Response | `{bound: number}`: count of records adopted or bound (no identifiers) |
| Caller | Signed in. The Firebase Auth record's email must already be verified, else `EMAIL_VERIFICATION_REQUIRED`. No recent sign-in required |
| Effect | Adopts counting records for the current verified address (adds this account's holder token, clears `expiresAt`, copies the facts to `users/{uid}.eligibilityFacts`) and binds them. Idempotent |
| Note | **This command binds eligibility information using an email address that Firebase Authentication has already verified. It doesn't verify email ownership itself.** |

## 6. New error code

| Code | Canonical | Retryable | When |
|---|---|---|---|
| `SUBSCRIPTION_REQUIRED` | `failed-precondition` | no | `families.create` by an ineligible caller while billing is not offered |

## 7. Reservations (narrow amendment of PL-2, decision D-G02-1)

An **expired** `UNENTITLED_AWAITING_PAYMENT` reservation whose billing record is the explicit NOT_OFFERED record (verified zero liability) may be closed and released by the scheduled lifecycle worker through the existing release milestone. Every other ownership-release guard, and PL-2 for any other billing state, is unchanged.

## 8. Unchanged

Trial length (21 days); joining (free); the F-1 deletion boundaries and owner-only family deletion; every other command and response.
