/**
 * BC-DEL-02 C-6 (R2: PL ratified R02-D1 and R02-D2): one-time historical remediation of membership
 * attribution (`invitedBy`) written before BC-DEL-02 C-4. Covers both documents that invites.accept
 * wrote it to:
 *   - reverse edges         users/{uid}/memberships/{familyId}
 *   - family member docs    families/{familyId}/members/{uid}
 * Entry point: scripts/ops/scrub-reverse-edges.mjs (through ops/cli.ts). Hosted execution is
 * separately authorized (deployment step DS-3, after BOTH collection-group indexes are READY, DS-1,
 * and the corrected backend is deployed, DS-2).
 *
 * Attribution only (CipherMuse CM-F1-02). It never changes membership state, role, timestamps or any
 * other field, never reuses the purge's lifecycle ending, and never reads or writes anything else.
 *
 * - Eligibility (R02-D1): every attributed document, whatever its family's lifecycle state. Nothing
 *   reads `invitedBy` (consumer inventory) and C-4 stopped writing it, so clearing it is pure data
 *   minimization. The family's state is read only to REPORT counts by category.
 * - Selection: `collectionGroup(<collection>).where("invitedBy", "!=", null)`, paged by cursor.
 * - dry-run: reads only; reports counts.
 * - apply: per document, one transaction that re-reads it and clears `invitedBy` only if the document
 *   still exists and still carries the value seen at selection. Anything else is skipped and counted.
 *   An absent document is never recreated. Idempotent: a rerun selects only what still carries it.
 * - `clean` is true only when a COMPLETE traversal of both collections found no attributed document.
 *   A query or transaction failure rejects (the script exits non-zero and prints no result), so a
 *   failure can never be read as zero.
 *
 * The result holds counts only: no uid, path, family ID or attribution value.
 */
import type { DocumentReference, DocumentSnapshot, Firestore } from "firebase-admin/firestore";
import { FieldPath, Timestamp } from "firebase-admin/firestore";
import type { CleanupHooks } from "../persistence/accountDeletion.js";
import { ATTRIBUTION_PAGE, forEachPage, isReverseEdgePath } from "../persistence/accountDeletion.js";
import { paths } from "../persistence/paths.js";

export type RemediationMode = "dry-run" | "apply";
export type FamilyCategory = "absent" | "purged" | "deletionPending" | "live";

export interface CollectionCounts {
  /** Attributed documents found by the complete traversal (before any clearing). */
  readonly examined: number;
  /** apply only: attribution cleared. */
  readonly cleared: number;
  /** apply only: the document disappeared, or its attribution changed, between selection and execution. */
  readonly skippedChanged: number;
  /** Attributed documents in a same-named collection elsewhere (none expected); never written. */
  readonly skippedUnexpectedPath: number;
  /** `examined`, by the state of the family the document belongs to (reporting only). */
  readonly byFamily: Readonly<Record<FamilyCategory, number>>;
}

export interface RemediationResult {
  readonly mode: RemediationMode;
  readonly reverseEdges: CollectionCounts;
  readonly memberDocuments: CollectionCounts;
  /** True only when a complete traversal found no attributed document in either collection. */
  readonly clean: boolean;
}

/** True for `families/{familyId}/members/{uid}`. */
export function isFamilyMemberPath(path: string): boolean {
  return /^families\/[^/]+\/members\/[^/]+$/.test(path);
}

/** Reporting category of a family document. */
export function familyCategory(family: { readonly exists: boolean; readonly lifecycleState: unknown; readonly contentPurgedAt: unknown }): FamilyCategory {
  if (!family.exists) return "absent";
  if (family.contentPurgedAt instanceof Timestamp) return "purged";
  return family.lifecycleState === "DELETION_PENDING" ? "deletionPending" : "live";
}

/**
 * The apply decision, made inside the transaction on the re-read document: clear only if it still
 * exists and still carries exactly the (non-null) attribution seen at selection.
 */
export function shouldClearAttribution(current: { readonly exists: boolean; readonly invitedBy: unknown }, seen: unknown): boolean {
  return current.exists && seen !== null && seen !== undefined && current.invitedBy === seen;
}

interface Target {
  readonly key: "reverseEdges" | "memberDocuments";
  readonly collection: string;
  readonly isPath: (path: string) => boolean;
  readonly familyIdOf: (ref: DocumentReference) => string;
}

const EDGES: Target = { key: "reverseEdges", collection: "memberships", isPath: isReverseEdgePath, familyIdOf: (ref) => ref.id };
const MEMBERS: Target = { key: "memberDocuments", collection: "members", isPath: isFamilyMemberPath, familyIdOf: (ref) => ref.parent.parent?.id ?? "" };

async function remediate(db: Firestore, target: Target, mode: RemediationMode, hooks: CleanupHooks | undefined): Promise<CollectionCounts> {
  const c = { examined: 0, cleared: 0, skippedChanged: 0, skippedUnexpectedPath: 0 };
  const byFamily: Record<FamilyCategory, number> = { absent: 0, purged: 0, deletionPending: 0, live: 0 };
  await hooks?.at?.({ kind: "beforeSelect", collection: target.collection });
  const selection = db.collectionGroup(target.collection).where("invitedBy", "!=", null).orderBy("invitedBy").orderBy(FieldPath.documentId());
  await forEachPage(selection, hooks?.pageSize ?? ATTRIBUTION_PAGE, async (docs) => {
    const selected: DocumentSnapshot[] = [];
    const families = new Map<string, FamilyCategory>();
    for (const snap of docs) {
      if (!target.isPath(snap.ref.path)) {
        c.skippedUnexpectedPath += 1;
        continue;
      }
      c.examined += 1;
      const familyId = target.familyIdOf(snap.ref);
      let category = families.get(familyId);
      if (category === undefined) {
        const f = await db.doc(paths.family(familyId)).get();
        category = familyCategory({ exists: f.exists, lifecycleState: f.get("lifecycleState"), contentPurgedAt: f.get("contentPurgedAt") });
        families.set(familyId, category);
      }
      byFamily[category] += 1;
      selected.push(snap);
    }
    await hooks?.at?.({ kind: "residuePageSelected", refs: selected.map((s) => s.ref) });
    if (mode === "apply") {
      for (const snap of selected) {
        const seen = snap.get("invitedBy") as unknown;
        const cleared = await db.runTransaction(async (tx) => {
          const current = await tx.get(snap.ref);
          // CM-F1-02: re-read and revalidate the document and its attribution; attribution only.
          if (!shouldClearAttribution({ exists: current.exists, invitedBy: current.get("invitedBy") }, seen)) return false;
          tx.update(snap.ref, { invitedBy: null });
          return true;
        });
        if (cleared) c.cleared += 1;
        else c.skippedChanged += 1;
      }
    }
    await hooks?.at?.({ kind: "residuePageDone", count: selected.length });
  });
  return { ...c, byFamily };
}

export async function scrubReverseEdges(db: Firestore, mode: RemediationMode, hooks?: CleanupHooks): Promise<RemediationResult> {
  if (mode !== "dry-run" && mode !== "apply") throw new Error("mode must be dry-run or apply");
  const reverseEdges = await remediate(db, EDGES, mode, hooks);
  const memberDocuments = await remediate(db, MEMBERS, mode, hooks);
  const found = (x: CollectionCounts) => x.examined + x.skippedUnexpectedPath;
  return { mode, reverseEdges, memberDocuments, clean: found(reverseEdges) === 0 && found(memberDocuments) === 0 };
}
