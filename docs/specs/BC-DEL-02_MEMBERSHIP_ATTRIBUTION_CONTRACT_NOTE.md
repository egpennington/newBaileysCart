# BC-DEL-02: controlled contract note on membership attribution (`invitedBy`)

**Approval:** Project Lead (penguinPrime) ratified F1-D1 to F1-D4 as recommended by CipherMuse, BC-DEL-02 engineering handoff, 2026-12-18. Governing design: the F-1 corrective specification (SHA-256 `749b69a712e13b9ad1ea75dc896c9b95bd733511c4a8917c2acd10ee5bf48052`). R02-D1 and R02-D2 (historical remediation of every attributed membership document, both collections, whatever the family state) ratified by the PL, BC-DEL-02 R2 authorization, 2026-12-19.

**Status:** controlled note. **Effective only when BC-DEL-02 is verified (FORGE, GAI D4) and merged.**

**Amends:**
- the stored membership shape set out in the BC-FAMILY-SYNC-01 sync contract (Rev 2), which `invites.accept` implements;
- the implementation of `BC-PLAY-READY-01_A3-PLAY_R2_CONTRACT_AMENDMENT.md` §4.

That document stays byte-identical. Its requirement is unchanged and is now met in full.

## 1. Stored membership shape (decision F1-D1, data minimization)

| Document | Before BC-DEL-02 | After BC-DEL-02 |
|---|---|---|
| `families/{familyId}/members/{uid}`, written by `invites.accept` | `{role, state, joinedAt, invitedBy: <inviter uid>}` | `{role, state, joinedAt}` |
| `users/{uid}/memberships/{familyId}` (reverse edge), written by `invites.accept` | same as above | `{role, state, joinedAt}` |

- **No consumer.** A repository-wide inventory found no reader of `invitedBy`. That covers backend commands, workers and responses, Android models and serialization, Firestore rules and indexes, operational tools, tests and fixtures, and the ratified API documents. `invites.preview` shows the inviter's name from the invite's `createdBy`, never from a membership.
- **No API change.** No request, response or error code changes. Clients can't read membership documents (`backend/firestore.rules`).
- **Historical documents.** Documents written before BC-DEL-02 may still carry `invitedBy`. Every reader tolerates its presence or absence; nothing reads it. It is removed by:
  - account deletion (§2);
  - the family purge (§2);
  - the one-time remediation of **both** documents, whatever the family's lifecycle state (§3; PL R02-D1, R02-D2).
- **Unchanged:** `invites/{codeHash}.createdBy` and `consumedBy`, and their existing deletion handling (A3-PLAY R2 §4).

## 2. A3-PLAY R2 §4: "Other members' `invitedBy` naming the account → Set to `null`"

Before BC-DEL-02 only the family member document was cleared. The reverse edge kept the deleted account's uid, including after the purge and after D-L1 retention removed the family. That did not conform to the ratified requirement.

| Path | Behaviour |
|---|---|
| **Account deletion** (`deleteAccountData`) | For each family the account belonged to, every member whose `invitedBy` names it has both documents cleared in one transaction. Residue anywhere is then found by uid through a `memberships` collection-group query and cleared, whether or not the family still exists. Each write re-reads its document and changes only `invitedBy`, only while it still names the account. An absent document is never recreated. |
| **Family purge** (`purgeFamily`) | Every member document, in any state: its reverse edge loses `invitedBy`, and an ACTIVE edge ends with `FAMILY_DELETED`. This happens before the members list is deleted. The purge job then records `edgesScrubbedAt` and `edgesScrubbed` (a count; no identifiers). |

**Failure mode.** The uid-wide query needs the `memberships.invitedBy` collection-group index (`backend/firestore.indexes.json`). If it is missing, the query fails, the cleanup step is retried, and the deletion reaches `FAILED_REVIEW`. It fails closed and never skips. The remediation (§3) also needs the `members.invitedBy` collection-group index.

## 3. Deployment sequence (decision F1-D2; each step separately authorized)

| Step | Action |
|---|---|
| **DS-1** | Deploy the indexes only. Confirm **both** collection-group indexes READY: `memberships.invitedBy` and `members.invitedBy` (hosted obligation O-5). No backend deployment before both are READY. |
| **DS-2** | Deploy the corrected backend. The RET-S7 deployment sequence remains binding. |
| **DS-3** | `scripts/ops/scrub-reverse-edges.mjs --mode dry-run`, then a separately approved `--mode apply`, then a **closing** `--mode dry-run` (obligation O-6, counts only). It clears `invitedBy` only, on every attributed reverse edge **and** family member document, whatever the family's lifecycle state (R02-D1, R02-D2). Each write re-reads its document and clears it only if the document still exists and still carries the value seen at selection; nothing is recreated. **Completion criterion:** the closing dry-run prints `"clean":true` (zero attributed documents in both collections) with exit status 0. Any non-zero exit, or no printed result, means *not verified*: a failed query is never a zero. |
| **DS-4** | Only then may WP-D tools be used on hosted data. |

**Rollback.** Revert the backend. The indexes can stay. Cleared attribution is not restored: it was never read.
