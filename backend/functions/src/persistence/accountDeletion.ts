/**
 * BC-PLAY-READY-01 R2: durable account deletion (PL decisions R-2, R-3, R-4; 2026-12-04).
 *
 * One record per account at `accountDeletions/{SHA-256("bc-account-deletion:v1:" + uid)}`:
 *   - PENDING: revocation is committed; cleanup is incomplete. The record holds the uid (needed to
 *     finish cleanup WITHOUT the deleted user signing in again) and the families the account touched.
 *   - FAILED_REVIEW: retries exhausted; kept, identifying fields included, for operator review.
 *   - COMPLETED: every step done. The record is REWRITTEN without the uid or family list; only
 *     timestamps and `guardUntil` remain, and the worker deletes it once `guardUntil` passes.
 *
 * Cleanup steps, in order, each idempotent and recorded in `steps` (a retry skips finished steps):
 *   1. authDisabled: disable the Auth user and revoke refresh tokens (no new ID tokens).
 *   2. dataDeleted:  delete or anonymize every server document that names the uid (below).
 *   3. authDeleted:  delete the Auth user ("not found" counts as done).
 * A failure before OR after Auth deletion leaves the record PENDING with the uid, so the worker
 * finishes the remaining steps; nothing depends on the user being able to sign in.
 *
 * While any record exists (PENDING, FAILED_REVIEW or COMPLETED within `guardUntil`), the commands
 * that could create new data for the uid without a membership (families.create, invites.accept,
 * account.setProfile, invites.preview) refuse it with UNAUTHENTICATED. ID tokens already issued stay
 * valid for up to 1 hour after refresh-token revocation, so the guard outlives them (2 hours).
 */
import { createHash } from "node:crypto";
import type { DocumentReference, Firestore, Query, Transaction, WriteBatch } from "firebase-admin/firestore";
import { Timestamp } from "firebase-admin/firestore";
import { DomainError } from "../contract/errors.js";
import { SCHEMA_VERSION, paths } from "./paths.js";

/** PL R-1/R-4: account cleanup is targeted within 24 hours (not a verified guarantee before deployment). */
export const ACCOUNT_CLEANUP_TARGET_MS = 24 * 3_600_000;
/** Longer than an ID token's 1-hour life: no token issued before the deletion can still be used. */
export const DELETED_ACCOUNT_GUARD_MS = 2 * 3_600_000;
/** Stored in place of a deleted owner's uid on lifecycle records that must survive (PL R-1). */
export const REDACTED_UID = "redacted";
/** Firestore allows 500 writes per batch; stay well below it. */
const BATCH = 400;

export type DeletionStep = "authDisabled" | "dataDeleted" | "authDeleted";
export const DELETION_STEPS: readonly DeletionStep[] = ["authDisabled", "dataDeleted", "authDeleted"];

export function deletionRecordId(uid: string): string {
  return createHash("sha256").update(`bc-account-deletion:v1:${uid}`).digest("hex");
}

export function deletionRecordRef(db: Firestore, uid: string): DocumentReference {
  return db.doc(paths.accountDeletion(deletionRecordId(uid)));
}

/**
 * Read inside the caller's transaction, before any write. Any deletion record means the account is
 * being, or was just, deleted: the request is treated as unauthenticated and writes nothing.
 */
export async function assertAccountNotDeleted(tx: Transaction, db: Firestore, uid: string): Promise<void> {
  const record = await tx.get(deletionRecordRef(db, uid));
  if (record.exists) throw new DomainError("UNAUTHENTICATED");
}

/** The PENDING record, written in the revocation transaction. */
export function pendingRecordDoc(uid: string, familyIds: readonly string[], ownedFamilyId: string | null, nowMillis: number): Record<string, unknown> {
  return {
    uid,
    state: "PENDING",
    familyIds: [...familyIds].sort(),
    ownedFamilyId,
    requestedAt: Timestamp.fromMillis(nowMillis),
    dueBy: Timestamp.fromMillis(nowMillis + ACCOUNT_CLEANUP_TARGET_MS),
    nextAttemptAt: Timestamp.fromMillis(nowMillis),
    attempts: 0,
    lastErrorCode: null,
    steps: { authDisabled: false, dataDeleted: false, authDeleted: false },
    schemaVersion: SCHEMA_VERSION,
  };
}

/** COMPLETED: no uid, no family list, nothing identifying; removed by the worker after guardUntil. */
export function completedRecordDoc(requestedAt: unknown, nowMillis: number): Record<string, unknown> {
  return {
    state: "COMPLETED",
    requestedAt: requestedAt instanceof Timestamp ? requestedAt : null,
    completedAt: Timestamp.fromMillis(nowMillis),
    guardUntil: Timestamp.fromMillis(nowMillis + DELETED_ACCOUNT_GUARD_MS),
    schemaVersion: SCHEMA_VERSION,
  };
}

// ---------------------------------------------------------------------------------------------
// Auth (port, so tests can inject failures; the real adapter talks to the Auth emulator in tests)
// ---------------------------------------------------------------------------------------------

export interface AccountAuthPort {
  /** Disable the user and revoke refresh tokens. A missing user is success. */
  disable(uid: string): Promise<void>;
  /** Delete the user. A missing user is success. */
  remove(uid: string): Promise<void>;
}

interface AdminAuthLike {
  updateUser(uid: string, props: { disabled: boolean }): Promise<unknown>;
  revokeRefreshTokens(uid: string): Promise<void>;
  deleteUser(uid: string): Promise<void>;
}

const notFound = (err: unknown) => (err as { code?: unknown })?.code === "auth/user-not-found";

export function firebaseAuthPort(auth: AdminAuthLike): AccountAuthPort {
  return {
    async disable(uid) {
      try {
        await auth.updateUser(uid, { disabled: true });
        await auth.revokeRefreshTokens(uid);
      } catch (err) {
        if (!notFound(err)) throw err;
      }
    },
    async remove(uid) {
      try {
        await auth.deleteUser(uid);
      } catch (err) {
        if (!notFound(err)) throw err;
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Step 2: server data that names the uid (PL R-2: shared items stay; attribution is anonymized)
// ---------------------------------------------------------------------------------------------

async function forEachChunk(query: Query, apply: (batch: WriteBatch, ref: DocumentReference) => void, db: Firestore): Promise<number> {
  let total = 0;
  for (;;) {
    const page = await query.limit(BATCH).get();
    if (page.empty) return total;
    const batch = db.batch();
    page.docs.forEach((d) => apply(batch, d.ref));
    await batch.commit();
    total += page.size;
    if (page.size < BATCH) return total;
  }
}

const deleteAll = (db: Firestore, query: Query) => forEachChunk(query, (b, ref) => b.delete(ref), db);
const setNull = (db: Firestore, query: Query, field: string) => forEachChunk(query, (b, ref) => b.update(ref, { [field]: null }), db);
const redact = (db: Firestore, query: Query, field: string) => forEachChunk(query, (b, ref) => b.update(ref, { [field]: REDACTED_UID }), db);

/**
 * Idempotent: every query selects only documents that still name the uid, so a rerun after a
 * partial failure finishes the rest and changes nothing already done.
 */
export async function deleteAccountData(db: Firestore, uid: string, familyIds: readonly string[]): Promise<void> {
  for (const familyId of familyIds) {
    const family = db.doc(paths.family(familyId));
    // Shared list items stay with the family (R-2); only the attribution goes.
    await setNull(db, family.collection("items").where("createdBy", "==", uid), "createdBy");
    await setNull(db, family.collection("items").where("lastActorUid", "==", uid), "lastActorUid");
    await setNull(db, family.collection("members").where("invitedBy", "==", uid), "invitedBy");
    // The account's own membership record goes entirely (rules deny a missing membership).
    await db.doc(paths.familyMember(familyId, uid)).delete();
  }
  await deleteAll(db, db.collection("invites").where("createdBy", "==", uid));
  await setNull(db, db.collection("invites").where("consumedBy", "==", uid), "consumedBy");
  await deleteAll(db, db.collection("idempotency").where("actorUid", "==", uid));
  await deleteAll(db, db.collection("confirmationTokens").where("uid", "==", uid));
  // Lifecycle records that must survive keep no owner identity (R-1/R-4).
  await redact(db, db.collection(paths.familiesCollection).where("ownerUid", "==", uid), "ownerUid");
  await redact(db, db.collection(paths.closureCasesCollection).where("ownerUid", "==", uid), "ownerUid");
  await redact(db, db.collection("ownershipReleaseAudits").where("ownerUid", "==", uid), "ownerUid");
  await deleteAll(db, db.collection(paths.userMemberships(uid)));
  for (const path of [paths.user(uid), paths.trialLedger(uid), paths.invitePreviewThrottle(uid)]) await db.doc(path).delete();
}

/** For tests and the overdue report: the number of documents that still name the uid. */
export async function remainingReferences(db: Firestore, uid: string): Promise<string[]> {
  const found: string[] = [];
  const add = async (q: Query) => (await q.get()).docs.forEach((d) => found.push(d.ref.path));
  await add(db.collectionGroup("items").where("createdBy", "==", uid));
  await add(db.collectionGroup("items").where("lastActorUid", "==", uid));
  await add(db.collectionGroup("members").where("invitedBy", "==", uid));
  await add(db.collection("invites").where("createdBy", "==", uid));
  await add(db.collection("invites").where("consumedBy", "==", uid));
  await add(db.collection("idempotency").where("actorUid", "==", uid));
  await add(db.collection("confirmationTokens").where("uid", "==", uid));
  await add(db.collection(paths.familiesCollection).where("ownerUid", "==", uid));
  await add(db.collection(paths.closureCasesCollection).where("ownerUid", "==", uid));
  await add(db.collection("ownershipReleaseAudits").where("ownerUid", "==", uid));
  await add(db.collection(paths.userMemberships(uid)));
  for (const path of [paths.user(uid), paths.trialLedger(uid), paths.invitePreviewThrottle(uid)]) {
    if ((await db.doc(path).get()).exists) found.push(path);
  }
  const families = await db.collection(paths.familiesCollection).get();
  for (const f of families.docs) if ((await f.ref.collection("members").doc(uid).get()).exists) found.push(`${f.ref.path}/members/${uid}`);
  return found.sort();
}

