/**
 * WP-A Slice 5, MR-RT-1 (spec r9 §13.3; CM-WPA-SLICE5-IMPL-01): starvation-free selection for the seven child
 * retention categories.
 *
 * Each category scans one ordered query: its selection field (if any), then the document ID. A persisted
 * cursor per category (`childRetentionCursors/{category}`) records where the previous page ended, so each
 * tick reads the NEXT page instead of the same first page. A short page ends the cycle and the cursor is
 * removed, so the next tick starts again from the beginning. Hence every document the scan selects is
 * visited within ceil(N / page) + 1 ticks, however many documents ahead of it are permanently skipped.
 *
 * Bounded: one page per enabled category per tick. Interruption: the cursor moves only after its whole page
 * has been judged; an interrupted tick re-reads the same page, and every write is revalidated (update-time
 * preconditions, the durable deletion record's create), so nothing is applied twice.
 *
 * Privacy: for the three categories that scan `users`, the cursor's document ID is an account uid. It is
 * set only to a page document whose users document still exists (read in the cursor transaction), and
 * account deletion replaces it, after the users document is gone, with the preceding document's key
 * (`scrubRetentionCursors`), so the scan keeps its position and the deleted account leaves no reference.
 * remainingReferences and WP-D verify (V5q) look for it.
 */
import { FieldPath } from "firebase-admin/firestore";
import type { DocumentSnapshot, Firestore, Query } from "firebase-admin/firestore";
import { Timestamp } from "firebase-admin/firestore";
import { paths } from "./paths.js";

export type ChildRetentionCategory =
  | "expiredPendingConsents"
  | "deadSetupCodes"
  | "consentSkeletons"
  | "inertRegistrations"
  | "unactivatedChildAccounts"
  | "teensWithoutFamily"
  | "under13Cascade";

export const RETENTION_CURSORS_COLLECTION = "childRetentionCursors";
/** The cursor field that can hold an account uid (users scans). WP-D V5q and remainingReferences query it. */
export const CURSOR_ID_FIELD = "afterId";

interface ScanSpec {
  readonly collection: string;
  /** Range categories: the Timestamp selection field (`<= cutoff`). Equality categories: null. */
  readonly field: string | null;
  readonly equals?: { readonly field: string; readonly value: string };
  /** The document IDs are account uids. */
  readonly userKeyed: boolean;
}

export const SCANS: Readonly<Record<ChildRetentionCategory, ScanSpec>> = Object.freeze({
  expiredPendingConsents: { collection: paths.consentsCollection, field: "expiresAt", userKeyed: false },
  deadSetupCodes: { collection: paths.childSetupCodesCollection, field: "expiresAt", userKeyed: false },
  consentSkeletons: { collection: paths.consentsCollection, field: "createdAt", userKeyed: false },
  inertRegistrations: { collection: paths.usersCollection, field: "registeringUntil", userKeyed: true },
  unactivatedChildAccounts: { collection: paths.childSetupCodesCollection, field: "consumedAt", userKeyed: false },
  teensWithoutFamily: { collection: paths.usersCollection, field: null, equals: { field: "ageBand", value: "TEEN_13_17" }, userKeyed: true },
  under13Cascade: { collection: paths.usersCollection, field: null, equals: { field: "ageBand", value: "CHILD_11_12" }, userKeyed: true },
});

export interface CursorKey {
  readonly value: Timestamp | null;
  readonly id: string;
}

export const cursorPath = (category: ChildRetentionCategory) => `${RETENTION_CURSORS_COLLECTION}/${category}`;

/** The category's ordered scan without a cutoff (also used to find a predecessor). */
function ordered(db: Firestore, spec: ScanSpec): Query {
  let q: Query = db.collection(spec.collection);
  if (spec.equals) q = q.where(spec.equals.field, "==", spec.equals.value);
  if (spec.field) q = q.orderBy(spec.field);
  return q.orderBy(FieldPath.documentId());
}

const keyArgs = (spec: ScanSpec, key: CursorKey): unknown[] => (spec.field ? [key.value, key.id] : [key.id]);

/** One page of the category's scan after the cursor (single-field queries only: no composite index). */
export function pageQuery(db: Firestore, category: ChildRetentionCategory, cutoff: Timestamp, cursor: CursorKey | null, limit: number): Query {
  const spec = SCANS[category];
  let q: Query = db.collection(spec.collection);
  if (spec.equals) q = q.where(spec.equals.field, "==", spec.equals.value);
  if (spec.field) q = q.where(spec.field, "<=", cutoff).orderBy(spec.field);
  q = q.orderBy(FieldPath.documentId());
  if (cursor !== null) q = q.startAfter(...keyArgs(spec, cursor));
  return q.limit(limit);
}

export function keyOf(category: ChildRetentionCategory, d: DocumentSnapshot): CursorKey {
  const spec = SCANS[category];
  const v = spec.field ? d.get(spec.field) : null;
  return { value: v instanceof Timestamp ? v : null, id: d.id };
}

export async function readCursor(db: Firestore, category: ChildRetentionCategory): Promise<CursorKey | null> {
  const c = await db.doc(cursorPath(category)).get();
  const id = c.get(CURSOR_ID_FIELD);
  if (!c.exists || typeof id !== "string") return null;
  const v = c.get("afterValue");
  if (SCANS[category].field && !(v instanceof Timestamp)) return null; // malformed: start again (never skip)
  return { value: v instanceof Timestamp ? v : null, id };
}

/**
 * After a page has been judged: a full page moves the cursor to its last document (for users scans, the last
 * one whose users document still exists, checked in the same transaction); a short page ends the cycle.
 */
export async function advanceCursor(db: Firestore, category: ChildRetentionCategory, page: readonly DocumentSnapshot[], limit: number, nowMillis: number): Promise<"ADVANCED" | "CYCLE_COMPLETE" | "UNCHANGED"> {
  const ref = db.doc(cursorPath(category));
  const spec = SCANS[category];
  if (page.length < limit) {
    await ref.delete();
    return "CYCLE_COMPLETE";
  }
  return db.runTransaction(async (tx) => {
    for (let i = page.length - 1; i >= 0; i--) {
      const d = page[i]!;
      if (spec.userKeyed && !(await tx.get(db.doc(paths.user(d.id)))).exists) continue;
      const key = keyOf(category, d);
      tx.set(ref, { afterValue: key.value, [CURSOR_ID_FIELD]: key.id, updatedAt: Timestamp.fromMillis(nowMillis) });
      return "ADVANCED" as const;
    }
    // Every account on the page is gone: keep the cursor; the next tick reads past them.
    return "UNCHANGED" as const;
  });
}

/**
 * Account deletion (after the users document is deleted): any cursor naming the uid moves back to the
 * preceding document of its scan, or is removed if there is none (the same position: the scan start).
 * Idempotent; re-selected by the uid.
 */
export async function scrubRetentionCursors(db: Firestore, uid: string): Promise<void> {
  const named = await db.collection(RETENTION_CURSORS_COLLECTION).where(CURSOR_ID_FIELD, "==", uid).get();
  for (const c of named.docs) {
    const category = c.id as ChildRetentionCategory;
    const spec = SCANS[category];
    await db.runTransaction(async (tx) => {
      const cur = await tx.get(c.ref);
      if (!cur.exists || cur.get(CURSOR_ID_FIELD) !== uid) return;
      if (!spec) {
        tx.delete(c.ref);
        return;
      }
      const v = cur.get("afterValue");
      const key: CursorKey = { value: v instanceof Timestamp ? v : null, id: uid };
      const prev = (await tx.get(ordered(db, spec).endBefore(...keyArgs(spec, key)).limitToLast(1))).docs[0];
      if (prev === undefined) tx.delete(c.ref);
      else tx.set(c.ref, { afterValue: keyOf(category, prev).value, [CURSOR_ID_FIELD]: prev.id, updatedAt: cur.get("updatedAt") ?? null });
    });
  }
}
