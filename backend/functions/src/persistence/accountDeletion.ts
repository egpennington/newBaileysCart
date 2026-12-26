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
import type { DocumentReference, DocumentSnapshot, Firestore, Query, Transaction, WriteBatch } from "firebase-admin/firestore";
import { FieldPath, FieldValue, Timestamp } from "firebase-admin/firestore";
import { DomainError } from "../contract/errors.js";
import { REDACTED_UID, deletionRecordId } from "./deletionIds.js";
import { CURSOR_ID_FIELD, RETENTION_CURSORS_COLLECTION, scrubRetentionCursors } from "./retentionCursors.js";
import { SCHEMA_VERSION, SUPPORT_REQUEST_CHILD_UID, SUPPORT_REQUEST_FIELD, paths } from "./paths.js";

/** PL R-1/R-4: account cleanup is targeted within 24 hours (not a verified guarantee before deployment). */
export const ACCOUNT_CLEANUP_TARGET_MS = 24 * 3_600_000;
/** Longer than an ID token's 1-hour life: no token issued before the deletion can still be used. */
export const DELETED_ACCOUNT_GUARD_MS = 2 * 3_600_000;
// REDACTED_UID (stored in place of a deleted owner's uid on lifecycle records that must survive, PL R-1)
// and deletionRecordId live in deletionIds.ts (WP-D: no write API there); re-exported unchanged.
export { REDACTED_UID, deletionRecordId } from "./deletionIds.js";
/** Firestore allows 500 writes per batch; stay well below it. */
const BATCH = 400;

export type DeletionStep = "authDisabled" | "dataDeleted" | "authDeleted";
export const DELETION_STEPS: readonly DeletionStep[] = ["authDisabled", "dataDeleted", "authDeleted"];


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

// ---------------------------------------------------------------------------------------------
// BC-DEL-02: reverse-membership attribution (`invitedBy`) cleanup. A3-PLAY R2 §4 requires every
// other member's `invitedBy` naming the account to become null. Until BC-DEL-02, invites.accept
// wrote it to BOTH membership documents (families/{fid}/members/{m} and the reverse edge
// users/{m}/memberships/{fid}); only the first was cleared. Nothing reads the field.
//
// Every write below is a per-document transaction that re-reads the document first and changes
// only `invitedBy`, only while it still names the subject. An absent document is skipped and never
// recreated (update, never set or merge). Queries are paged by document cursor, so documents whose
// field has just been nulled cannot cause a later one to be skipped.
// ---------------------------------------------------------------------------------------------

/** Documents per page in the transactional attribution passes (each document is its own transaction). */
export const ATTRIBUTION_PAGE = 100;

/** Test-only observation and failure points. Never set in production wiring (structural FORGE test). */
export type CleanupPoint =
  | { readonly kind: "familyAttributionDone" } // C-2 finished for every family; C-3 not started
  | { readonly kind: "residuePageSelected"; readonly refs: readonly DocumentReference[] } // C-3 / C-6: page read, no transaction yet
  | { readonly kind: "residuePageDone"; readonly count: number } // C-3 / C-6: that page's transactions committed
  | { readonly kind: "membersPageRead"; readonly ids: readonly string[] } // C-1: members page read, no edge transaction yet
  | { readonly kind: "beforeContentDelete" } // C-1: scrub and attestation done; content deletion not started
  | { readonly kind: "beforeSelect"; readonly collection: string }; // C-6: before a collection's selection query

export interface CleanupHooks {
  /** Overrides ATTRIBUTION_PAGE (pagination tests). */
  readonly pageSize?: number;
  readonly at?: (point: CleanupPoint) => void | Promise<void>;
}

/** True for `users/{uid}/memberships/{familyId}`: the only collection named "memberships". */
export function isReverseEdgePath(path: string): boolean {
  return /^users\/[^/]+\/memberships\/[^/]+$/.test(path);
}

/** Page through `query` by document cursor; `visit` runs once per document, in order. */
export async function forEachPage(
  query: Query,
  pageSize: number,
  visit: (docs: readonly DocumentSnapshot[]) => Promise<void>,
): Promise<number> {
  let last: DocumentSnapshot | null = null;
  let total = 0;
  for (;;) {
    const page = await (last === null ? query : query.startAfter(last)).limit(pageSize).get();
    if (page.empty) return total;
    await visit(page.docs);
    total += page.size;
    last = page.docs[page.docs.length - 1] ?? null;
    if (page.size < pageSize) return total;
  }
}

/**
 * C-2: for one family, every member whose `invitedBy` names the uid has BOTH documents cleared in
 * one transaction: the family's member document and that member's reverse edge.
 */
async function clearFamilyAttribution(db: Firestore, familyId: string, uid: string, pageSize: number): Promise<void> {
  const members = db.collection(paths.familyMembers(familyId)).where("invitedBy", "==", uid).orderBy(FieldPath.documentId());
  await forEachPage(members, pageSize, async (docs) => {
    for (const m of docs) {
      const memberRef = db.doc(paths.familyMember(familyId, m.id));
      const edgeRef = db.doc(paths.userMembership(m.id, familyId));
      await db.runTransaction(async (tx) => {
        const [member, edge] = await tx.getAll(memberRef, edgeRef);
        if (member?.exists && member.get("invitedBy") === uid) tx.update(memberRef, { invitedBy: null });
        if (edge?.exists && edge.get("invitedBy") === uid) tx.update(edgeRef, { invitedBy: null });
      });
    }
  });
}

/**
 * C-3: residue anywhere, found by uid alone (independent of whether the family, its members list
 * or its purge still exist). Needs the `memberships.invitedBy` collection-group index in hosted
 * (backend/firestore.indexes.json); without it the query fails, the step fails and is retried, and
 * the record reaches FAILED_REVIEW: fail closed, never skipped.
 */
async function clearResidueByUid(db: Firestore, uid: string, hooks: CleanupHooks | undefined): Promise<void> {
  const residue = db.collectionGroup("memberships").where("invitedBy", "==", uid).orderBy(FieldPath.documentId());
  await forEachPage(residue, hooks?.pageSize ?? ATTRIBUTION_PAGE, async (docs) => {
    const refs = docs.map((d) => d.ref).filter((ref) => isReverseEdgePath(ref.path));
    await hooks?.at?.({ kind: "residuePageSelected", refs });
    for (const ref of refs) {
      await db.runTransaction(async (tx) => {
        const edge = await tx.get(ref);
        // CM-F1-01: re-read and revalidate; attribution only.
        if (edge.exists && edge.get("invitedBy") === uid) tx.update(ref, { invitedBy: null });
      });
    }
    await hooks?.at?.({ kind: "residuePageDone", count: refs.length });
  });
}

/**
 * WP-A family participation Slice 1 (spec r3 §3.8): consent and setup-code records that name the uid.
 * - As guardian: the consent and its codes keep no guardian identity; a live consent becomes WITHDRAWN and
 *   a live code DEAD (the guardian's family is already closed by the revocation transaction).
 * - As child: the consent keeps no child identity, no email hash and no name; its codes keep no child uid
 *   and no claim. The skeleton (method, dates, policy version, state) remains until the retention rule for
 *   consent records is decided (legal L-5); it names nobody.
 * Each page is re-selected by the uid, so a rerun finishes what a failure left and changes nothing else.
 */
async function scrubChildRecords(db: Firestore, uid: string): Promise<void> {
  const nowTs = Timestamp.now();
  const scrub = async (query: Query, change: (d: DocumentSnapshot) => Record<string, unknown>) => {
    for (;;) {
      const page = await query.limit(BATCH).get();
      if (page.empty) return;
      const batch = db.batch();
      page.docs.forEach((d) => batch.update(d.ref, change(d)));
      await batch.commit();
      if (page.size < BATCH) return;
    }
  };
  const live = (d: DocumentSnapshot) => ["GRANTED", "PENDING_VERIFICATION"].includes(String(d.get("state")));
  const consents = db.collection(paths.consentsCollection);
  const codes = db.collection(paths.childSetupCodesCollection);
  await scrub(consents.where("guardianUid", "==", uid), (d) => ({
    guardianUid: REDACTED_UID,
    ...(live(d) ? { state: "WITHDRAWN", withdrawnAt: nowTs } : {}),
  }));
  await scrub(consents.where("childUid", "==", uid), (d) => ({
    childUid: REDACTED_UID,
    emailHash: null,
    childDisplayName: null,
    ...(live(d) ? { state: "WITHDRAWN", withdrawnAt: nowTs } : {}),
  }));
  await scrub(codes.where("guardianUid", "==", uid), (d) => ({ guardianUid: REDACTED_UID, claim: null, ...(d.get("state") !== "DEAD" ? { state: "DEAD", deadReason: "GUARDIAN_DELETED" } : {}) }));
  await scrub(codes.where("childUid", "==", uid), (d) => ({ childUid: REDACTED_UID, claim: null, ...(d.get("state") !== "DEAD" ? { state: "DEAD", deadReason: "CHILD_DELETED" } : {}) }));
  await scrub(codes.where("claim.uid", "==", uid), () => ({ claim: null }));
  // WP-A Slice 4 (spec r7 criterion 41): a child account's users document names its guardian. When the guardian
  // is deleted the child account stays a child account (its cascade is legal L-5/L-6, disabled) but keeps no
  // guardian identity. Found before Slice 4 by neither the scrub nor remainingReferences nor verify.
  await scrub(db.collection(paths.usersCollection).where("guardianUid", "==", uid), () => ({ guardianUid: REDACTED_UID }));
  // WP-A Slice 5 (CM-S5-04): a guardian's support export request for this child goes entirely, so it can never be
  // fulfilled. (A guardian's own request goes with the guardian's users document.)
  await scrub(db.collection(paths.usersCollection).where(SUPPORT_REQUEST_CHILD_UID, "==", uid), () => ({ [SUPPORT_REQUEST_FIELD]: FieldValue.delete() }));
}

/**
 * Idempotent: every query selects only documents that still name the uid, so a rerun after a
 * partial failure finishes the rest and changes nothing already done.
 */
export async function deleteAccountData(db: Firestore, uid: string, familyIds: readonly string[], hooks?: CleanupHooks): Promise<void> {
  const pageSize = hooks?.pageSize ?? ATTRIBUTION_PAGE;
  for (const familyId of familyIds) {
    const family = db.doc(paths.family(familyId));
    // Shared list items stay with the family (R-2); only the attribution goes.
    await setNull(db, family.collection("items").where("createdBy", "==", uid), "createdBy");
    await setNull(db, family.collection("items").where("lastActorUid", "==", uid), "lastActorUid");
    await clearFamilyAttribution(db, familyId, uid, pageSize);
    // The account's own membership record goes entirely (rules deny a missing membership).
    await db.doc(paths.familyMember(familyId, uid)).delete();
  }
  await hooks?.at?.({ kind: "familyAttributionDone" });
  await clearResidueByUid(db, uid, hooks);
  await deleteAll(db, db.collection("invites").where("createdBy", "==", uid));
  await setNull(db, db.collection("invites").where("consumedBy", "==", uid), "consumedBy");
  await deleteAll(db, db.collection("idempotency").where("actorUid", "==", uid));
  await deleteAll(db, db.collection("confirmationTokens").where("uid", "==", uid));
  // Lifecycle records that must survive keep no owner identity (R-1/R-4).
  await redact(db, db.collection(paths.familiesCollection).where("ownerUid", "==", uid), "ownerUid");
  await redact(db, db.collection(paths.closureCasesCollection).where("ownerUid", "==", uid), "ownerUid");
  await redact(db, db.collection("ownershipReleaseAudits").where("ownerUid", "==", uid), "ownerUid");
  await scrubChildRecords(db, uid);
  await deleteAll(db, db.collection(paths.userMemberships(uid)));
  for (const path of [paths.user(uid), paths.trialLedger(uid), paths.invitePreviewThrottle(uid)]) await db.doc(path).delete();
  // WP-A Slice 5 (MR-RT-1): a retention cursor may name the account; after the users document is gone it moves
  // to the preceding document of its scan (position kept, no reference left).
  await scrubRetentionCursors(db, uid);
}

/** For tests and the overdue report: the number of documents that still name the uid. */
export async function remainingReferences(db: Firestore, uid: string): Promise<string[]> {
  const found: string[] = [];
  const add = async (q: Query) => (await q.get()).docs.forEach((d) => found.push(d.ref.path));
  await add(db.collectionGroup("items").where("createdBy", "==", uid));
  await add(db.collectionGroup("items").where("lastActorUid", "==", uid));
  await add(db.collectionGroup("members").where("invitedBy", "==", uid));
  // BC-DEL-02 C-7: reverse-edge attribution anywhere, and the lifecycle-confirmation pointer (WP-D F-2).
  await add(db.collectionGroup("memberships").where("invitedBy", "==", uid));
  await add(db.collection("lifecycleConfirmations").where("ownerUid", "==", uid));
  await add(db.collection("invites").where("createdBy", "==", uid));
  await add(db.collection("invites").where("consumedBy", "==", uid));
  await add(db.collection("idempotency").where("actorUid", "==", uid));
  await add(db.collection("confirmationTokens").where("uid", "==", uid));
  await add(db.collection(paths.familiesCollection).where("ownerUid", "==", uid));
  await add(db.collection(paths.closureCasesCollection).where("ownerUid", "==", uid));
  await add(db.collection("ownershipReleaseAudits").where("ownerUid", "==", uid));
  // WP-A Slice 1 (spec r3 §3.8): consent and setup-code records, as guardian, as child and as claimant.
  await add(db.collection(paths.consentsCollection).where("guardianUid", "==", uid));
  await add(db.collection(paths.consentsCollection).where("childUid", "==", uid));
  await add(db.collection(paths.childSetupCodesCollection).where("guardianUid", "==", uid));
  await add(db.collection(paths.childSetupCodesCollection).where("childUid", "==", uid));
  await add(db.collection(paths.childSetupCodesCollection).where("claim.uid", "==", uid));
  // WP-A Slice 4 (criterion 41): child accounts naming the uid as their guardian.
  await add(db.collection(paths.usersCollection).where("guardianUid", "==", uid));
  // WP-A Slice 5 (CM-S5-04): a guardian's support export request naming the child account.
  await add(db.collection(paths.usersCollection).where(SUPPORT_REQUEST_CHILD_UID, "==", uid));
  // WP-A Slice 5 (MR-RT-1): a child retention cursor naming the account.
  await add(db.collection(RETENTION_CURSORS_COLLECTION).where(CURSOR_ID_FIELD, "==", uid));
  await add(db.collection(paths.userMemberships(uid)));
  for (const path of [paths.user(uid), paths.trialLedger(uid), paths.invitePreviewThrottle(uid)]) {
    if ((await db.doc(path).get()).exists) found.push(path);
  }
  const families = await db.collection(paths.familiesCollection).get();
  for (const f of families.docs) if ((await f.ref.collection("members").doc(uid).get()).exists) found.push(`${f.ref.path}/members/${uid}`);
  return found.sort();
}

