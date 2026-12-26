/**
 * BC-RET-01 physical retention cleanup (register: D-RET-1, G-08, D-L1/D-L1-X; PL architecture approval
 * 2026-12-14, decisions D-2, D-4, D-6, D-7, P-6). Run by the existing hourly lifecycle tick.
 *
 * What it deletes, and when (server-written timestamps only; clients can't write these collections):
 * - invites:               7 days after `expiresAt` (used or not: an accept needs now < expiresAt)
 * - confirmationTokens:    1 day after `expiresAt` (used or not: consuming needs an unexpired token)
 * - invitePreviewThrottles: 1 day after the window that follows the newest attempt (`updatedAt`)
 * - publicThrottles (WP-A Slice 1): the same rule for the account.register / children.redeem windows
 * - idempotency:           at `retainUntil` (commit + 37 days). ON since RET-S7 (P-6 activation, PL
 *                          authorization 2026-12-16): see IDEMPOTENCY_CLEANUP_ENABLED.
 * - closed-family records: 400 days after the completed purge, only when all six D-4 conditions hold.
 *
 * What it never deletes: shopping-list items (Operation Detector: a synchronized item never expires by
 * age). No category below reads or writes `items`, `listItems` or `listMeta` except the D-L1 check that
 * they are already empty; nothing here uses a collection-group query.
 *
 * Safety:
 * - Revalidation (RET-I5): each single-document category is judged from the document as read and deleted
 *   with a `lastUpdateTime` precondition, so a document changed (or re-created) after the read is never
 *   deleted; that write fails and is counted `skipped`. The D-L1 group is one transaction that re-reads
 *   every document and query it depends on.
 * - Repeats and overlap (RET-I6): no lease is needed; a second delete of the same document is a no-op
 *   (`skipped`). Every run is bounded (batch size and a time budget); leftovers go to the next tick.
 * - Fail closed (RET-I8): candidates come only from typed range queries, so a missing or non-Timestamp
 *   field is never selected; anything that doesn't pass its check is kept and counted (`skipped`/`held`).
 * - Evidence (RET-I10): counts only, never a document ID, uid or family ID.
 */
import type { BulkWriter, DocumentSnapshot, Firestore } from "firebase-admin/firestore";
import { Timestamp } from "firebase-admin/firestore";
import { notOfferedLiability } from "../billing/notOfferedProvider.js";
import { PREVIEW_WINDOW_MS } from "../commands/invitesPreview.js";
import { PUBLIC_WINDOW_MS } from "../persistence/childRecords.js";
import type { Clock } from "../domain/clock.js";
import { REDACTED_UID } from "../persistence/accountDeletion.js";
import { paths } from "../persistence/paths.js";

const DAY_MS = 86_400_000;

/**
 * P-6: physical idempotency cleanup. ON since RET-S7 (PL authorization 2026-12-16), after NC-INTEGRITY-01.
 * Safe only while every item command enforces the 21-day operation age (an operation that could still be
 * accepted is younger than its record's 37-day retention). In a hosted environment the item functions
 * must carry that enforcement before this scheduled cleanup runs: see
 * docs/specs/RET-S7_DEPLOYMENT_SEQUENCE.md. Pinned by unit and FORGE tests (NC-288 detector).
 */
export const IDEMPOTENCY_CLEANUP_ENABLED = true;

/** D-2. */
export const INVITE_DELETE_AFTER_EXPIRY_MS = 7 * DAY_MS;
export const TOKEN_DELETE_AFTER_EXPIRY_MS = DAY_MS;
export const THROTTLE_DELETE_AFTER_WINDOW_MS = DAY_MS;
/** D-L1 / D-L1-X: closed-family lifecycle records, counted from the completed purge. */
export const LIFECYCLE_RECORD_RETENTION_MS = 400 * DAY_MS;
/** A record still present this long past its deletion time is reported overdue. */
export const RETENTION_OVERDUE_MS = DAY_MS;

export const RETENTION_BATCH = 100;
export const LIFECYCLE_CLEANUP_BATCH = 25;
/** Well inside the scheduled function's 300 s timeout, which the other tick steps share. */
export const RETENTION_TIME_BUDGET_MS = 120_000;

export type SweepCategory = "idempotency" | "invites" | "confirmationTokens" | "previewThrottles" | "publicThrottles";

/**
 * Every single-document category: the collection, its retention field and the delay after that field's
 * value. Exported so a structural test can prove no category targets shopping-list items (NC-277).
 */
export const SWEEP_CATEGORIES: Readonly<Record<SweepCategory, { readonly collection: string; readonly field: string; readonly afterMs: number }>> = {
  idempotency: { collection: "idempotency", field: "retainUntil", afterMs: 0 },
  invites: { collection: "invites", field: "expiresAt", afterMs: INVITE_DELETE_AFTER_EXPIRY_MS },
  confirmationTokens: { collection: "confirmationTokens", field: "expiresAt", afterMs: TOKEN_DELETE_AFTER_EXPIRY_MS },
  previewThrottles: { collection: "invitePreviewThrottles", field: "updatedAt", afterMs: PREVIEW_WINDOW_MS + THROTTLE_DELETE_AFTER_WINDOW_MS },
  publicThrottles: { collection: "publicThrottles", field: "updatedAt", afterMs: PUBLIC_WINDOW_MS + THROTTLE_DELETE_AFTER_WINDOW_MS },
};

export interface SweepReport {
  /** Returned by the cutoff query. */
  readonly selected: number;
  /** Delete committed (Firestore confirmed the write). */
  readonly deleted: number;
  /** Not eligible on its own read, or changed/removed before the conditional delete. */
  readonly skipped: number;
  readonly failed: number;
  /** Still present more than RETENTION_OVERDUE_MS past its deletion time after this run. */
  readonly overdue: number;
}

export interface RetentionDeps {
  readonly db: Firestore;
  readonly clock: Clock;
  /** Test seam (NC-262 detector): runs after the candidate query and before any delete. Never set in production wiring. */
  readonly afterQuery?: (category: SweepCategory | "closedFamilies") => Promise<void>;
  /** Wall-clock source for the time budget only (tests may replace it). */
  readonly elapsed?: () => number;
}

const isTimestamp = (v: unknown): v is Timestamp => v instanceof Timestamp;

/** Per-category eligibility, judged on the document as read (the query alone is never trusted). */
function eligible(category: SweepCategory, snap: DocumentSnapshot, nowMillis: number): boolean {
  const spec = SWEEP_CATEGORIES[category];
  const at = snap.get(spec.field);
  if (!isTimestamp(at) || at.toMillis() + spec.afterMs > nowMillis) return false;
  if (category === "previewThrottles") {
    // Every stored attempt must be outside the window (a malformed list is kept).
    const attempts = snap.get("attemptsAtMillis");
    if (!Array.isArray(attempts)) return false;
    return attempts.every((t) => typeof t === "number" && Number.isSafeInteger(t) && t <= at.toMillis() && nowMillis - t >= PREVIEW_WINDOW_MS);
  }
  return true;
}

const FAILED_PRECONDITION = 9;
const NOT_FOUND = 5;
const UNAVAILABLE = 14;

function newWriter(db: Firestore): BulkWriter {
  const writer = db.bulkWriter();
  // Only a transient outage is retried (a few times); a failed precondition is final for this run.
  writer.onWriteError((err) => err.code === UNAVAILABLE && err.failedAttempts < 3);
  return writer;
}

/** One bounded pass over one single-document category. */
export async function sweepCategory(deps: RetentionDeps, category: SweepCategory, limit = RETENTION_BATCH): Promise<SweepReport> {
  const { db } = deps;
  const spec = SWEEP_CATEGORIES[category];
  const nowMillis = deps.clock.nowMillis();
  const cutoff = Timestamp.fromMillis(nowMillis - spec.afterMs);
  const candidates = await db.collection(spec.collection).where(spec.field, "<=", cutoff).limit(limit).get();
  await deps.afterQuery?.(category);
  let deleted = 0;
  let skipped = 0;
  let failed = 0;
  const writer = newWriter(db);
  const pending: Promise<void>[] = [];
  for (const d of candidates.docs) {
    if (!eligible(category, d, nowMillis)) {
      skipped += 1;
      continue;
    }
    pending.push(
      writer.delete(d.ref, { lastUpdateTime: d.updateTime }).then(
        () => {
          deleted += 1;
        },
        (err: { code?: number }) => {
          if (err.code === FAILED_PRECONDITION || err.code === NOT_FOUND) skipped += 1;
          else failed += 1;
        },
      ),
    );
  }
  await writer.close();
  await Promise.all(pending);
  const overdueBefore = Timestamp.fromMillis(nowMillis - spec.afterMs - RETENTION_OVERDUE_MS);
  const overdue = (await db.collection(spec.collection).where(spec.field, "<=", overdueBefore).count().get()).data().count;
  return { selected: candidates.size, deleted, skipped, failed, overdue };
}

// ---------------------------------------------------------------------------------------------
// D-L1 / D-L1-X: closed-family lifecycle records (D-4: six positive conditions, fail closed)
// ---------------------------------------------------------------------------------------------

export type HeldReason =
  | "NOT_PLACEHOLDER"
  | "NOT_REDACTED"
  | "NOT_YET_DUE"
  | "PURGE_NOT_DONE"
  | "BILLING_NOT_NOT_OFFERED"
  | "PURCHASE_BOUND"
  | "CASE_OR_AUDIT_MISSING_OR_UNREDACTED"
  | "CONTENT_REMAINS";

export interface ClosedFamilyReport {
  readonly selected: number;
  readonly deleted: number;
  /** Kept because a D-4 condition failed (fail closed), by reason. */
  readonly held: Readonly<Partial<Record<HeldReason, number>>>;
  readonly failed: number;
  readonly overdue: number;
}

/**
 * The D-4 decision for one family, from reads made inside the deleting transaction. Pure, so each
 * condition has its own unit test. Returns null when every condition holds.
 */
export function closedFamilyHeldReason(input: {
  readonly family: DocumentSnapshot;
  readonly purgeJob: DocumentSnapshot;
  readonly billing: DocumentSnapshot;
  readonly closureCase: DocumentSnapshot | null;
  readonly audit: DocumentSnapshot | null;
  readonly purchaseBound: boolean;
  readonly contentRemains: boolean;
  readonly nowMillis: number;
}): HeldReason | null {
  const { family, purgeJob, billing, nowMillis } = input;
  const cutoff = nowMillis - LIFECYCLE_RECORD_RETENTION_MS;
  // 1. A purged placeholder, redacted, purged at least 400 days ago.
  const purgedAt = family.get("contentPurgedAt");
  if (!family.exists || family.get("lifecycleState") !== "DELETION_PENDING" || !isTimestamp(purgedAt)) return "NOT_PLACEHOLDER";
  if (family.get("ownerUid") !== REDACTED_UID) return "NOT_REDACTED";
  if (purgedAt.toMillis() > cutoff) return "NOT_YET_DUE";
  // 2. Positive evidence of the completed purge, also at least 400 days ago.
  const completedAt = purgeJob.get("completedAt");
  if (!purgeJob.exists || purgeJob.get("state") !== "DONE" || !isTimestamp(completedAt) || completedAt.toMillis() > cutoff) return "PURGE_NOT_DONE";
  // 3. Exactly the NOT_OFFERED billing record (field allow-list); missing or anything else is held.
  const billingData = billing.exists ? (billing.data() as Record<string, unknown>) : undefined;
  if (notOfferedLiability(billingData, { familyId: family.id, ownerUid: REDACTED_UID, purchaseRef: null }) !== "NONE") return "BILLING_NOT_NOT_OFFERED";
  // 4. No purchase binding names the family (no possible paid obligation).
  if (input.purchaseBound) return "PURCHASE_BOUND";
  // 5. The closure case and release audit exist and are redacted (D-3).
  if (
    input.closureCase === null ||
    input.audit === null ||
    !input.closureCase.exists ||
    !input.audit.exists ||
    input.closureCase.get("ownerUid") !== REDACTED_UID ||
    input.audit.get("ownerUid") !== REDACTED_UID
  ) {
    return "CASE_OR_AUDIT_MISSING_OR_UNREDACTED";
  }
  // 6. No family content remains.
  if (input.contentRemains) return "CONTENT_REMAINS";
  return null;
}

const CONTENT_SUBCOLLECTIONS = ["items", "listItems", "listMeta", "members"] as const;

export async function cleanupClosedFamilies(deps: RetentionDeps, limit = LIFECYCLE_CLEANUP_BATCH): Promise<ClosedFamilyReport> {
  const { db } = deps;
  const nowMillis = deps.clock.nowMillis();
  const due = Timestamp.fromMillis(nowMillis - LIFECYCLE_RECORD_RETENTION_MS);
  // Only purged placeholders carry `contentPurgedAt` (single-field index; no composite index needed).
  const candidates = await db.collection(paths.familiesCollection).where("contentPurgedAt", "<=", due).limit(limit).get();
  await deps.afterQuery?.("closedFamilies");
  let deleted = 0;
  let failed = 0;
  const held: Partial<Record<HeldReason, number>> = {};
  for (const c of candidates.docs) {
    try {
      const outcome = await db.runTransaction(async (tx) => {
        const familyRef = db.doc(paths.family(c.id));
        const family = await tx.get(familyRef);
        const caseId = family.get("closureCaseId");
        const caseRefs = typeof caseId === "string" && caseId !== "" ? [db.doc(paths.closureCase(caseId)), db.doc(paths.ownershipReleaseAudit(caseId))] : [];
        const [purgeJob, billing, reservation, ...caseDocs] = await tx.getAll(
          db.doc(paths.purgeJob(c.id)),
          db.doc(paths.familyBilling(c.id)),
          db.doc(paths.reservationCase(c.id)),
          ...caseRefs,
        );
        const bound = await tx.get(db.collection("purchaseBindings").where("familyId", "==", c.id).limit(1));
        let contentRemains = false;
        for (const sub of CONTENT_SUBCOLLECTIONS) {
          if (!(await tx.get(familyRef.collection(sub).limit(1))).empty) contentRemains = true;
        }
        const reason = closedFamilyHeldReason({
          family,
          purgeJob: purgeJob as DocumentSnapshot,
          billing: billing as DocumentSnapshot,
          closureCase: caseDocs[0] ?? null,
          audit: caseDocs[1] ?? null,
          purchaseBound: !bound.empty,
          contentRemains,
          nowMillis,
        });
        if (reason !== null) return reason;
        tx.delete(familyRef);
        tx.delete(db.doc(paths.familyBilling(c.id)));
        tx.delete(db.doc(paths.purgeJob(c.id)));
        for (const ref of caseRefs) tx.delete(ref);
        if (reservation?.exists) tx.delete(db.doc(paths.reservationCase(c.id)));
        return "DELETED" as const;
      });
      if (outcome === "DELETED") deleted += 1;
      else held[outcome] = (held[outcome] ?? 0) + 1;
    } catch {
      failed += 1;
    }
  }
  const overdueBefore = Timestamp.fromMillis(nowMillis - LIFECYCLE_RECORD_RETENTION_MS - RETENTION_OVERDUE_MS);
  const overdue = (await db.collection(paths.familiesCollection).where("contentPurgedAt", "<=", overdueBefore).count().get()).data().count;
  return { selected: candidates.size, deleted, held, failed, overdue };
}

// ---------------------------------------------------------------------------------------------
// The tick step
// ---------------------------------------------------------------------------------------------

export interface RetentionReport {
  readonly sweeps: Readonly<Partial<Record<SweepCategory, SweepReport>>>;
  readonly closedFamilies: ClosedFamilyReport | null;
  /** True when the time budget stopped the run early (the rest waits for the next tick). */
  readonly budgetExhausted: boolean;
}

/** The categories the hourly tick runs. Idempotency is included while IDEMPOTENCY_CLEANUP_ENABLED (P-6) is on. */
export function activeSweepCategories(idempotencyEnabled: boolean = IDEMPOTENCY_CLEANUP_ENABLED): SweepCategory[] {
  return [...(idempotencyEnabled ? (["idempotency"] as const) : []), "invites", "confirmationTokens", "previewThrottles", "publicThrottles"];
}

export async function runRetentionWork(deps: RetentionDeps): Promise<RetentionReport> {
  const elapsed = deps.elapsed ?? (() => Date.now());
  const started = elapsed();
  const overBudget = () => elapsed() - started > RETENTION_TIME_BUDGET_MS;
  const sweeps: Partial<Record<SweepCategory, SweepReport>> = {};
  for (const category of activeSweepCategories()) {
    if (overBudget()) return { sweeps, closedFamilies: null, budgetExhausted: true };
    sweeps[category] = await sweepCategory(deps, category);
  }
  if (overBudget()) return { sweeps, closedFamilies: null, budgetExhausted: true };
  return { sweeps, closedFamilies: await cleanupClosedFamilies(deps), budgetExhausted: false };
}

/** Flat counts for the structured "scheduled-work" log line (no identifiers). */
export function retentionLogFields(report: RetentionReport): Record<string, number> {
  const out: Record<string, number> = { ret_budgetExhausted: report.budgetExhausted ? 1 : 0 };
  for (const [category, r] of Object.entries(report.sweeps)) {
    for (const [k, v] of Object.entries(r as SweepReport)) out[`ret_${category}_${k}`] = v;
  }
  const cf = report.closedFamilies;
  if (cf !== null) {
    out["ret_closedFamilies_selected"] = cf.selected;
    out["ret_closedFamilies_deleted"] = cf.deleted;
    out["ret_closedFamilies_failed"] = cf.failed;
    out["ret_closedFamilies_overdue"] = cf.overdue;
    for (const [reason, n] of Object.entries(cf.held)) out[`ret_closedFamilies_held_${reason}`] = n as number;
  }
  return out;
}

/** Every collection the single-document sweeps touch (structural NC-277 support). */
export const SWEEP_COLLECTIONS: readonly string[] = Object.values(SWEEP_CATEGORIES).map((s) => s.collection);
