/**
 * BC-ELIG-01 scheduled work (D-E4, D-ELIG-G1, D-G02-1), run by the hourly lifecycle tick.
 *
 * 1. Eligibility expiry: delete trialEligibility records with no holder whose expiresAt has passed.
 *    Each delete re-reads the record in a transaction, so a record re-held (adopted) at the same time
 *    is never deleted. Decisions use expiresAt, so a delayed run never extends ineligibility.
 * 2. Reservation recovery (G-02): an EXPIRED `UNENTITLED_AWAITING_PAYMENT` reservation whose billing
 *    record is the explicit NOT_OFFERED record (verified zero liability) is closed, waived and released
 *    through the existing release milestone. Any other billing state is left alone (PL-2 unchanged).
 * Logs carry counts only.
 */
import { Timestamp } from "firebase-admin/firestore";
import type { Firestore } from "firebase-admin/firestore";
import { notOfferedLiability } from "../billing/notOfferedProvider.js";
import { closedAndWaived } from "../commands/accountDelete.js";
import type { Clock } from "../domain/clock.js";
import { combineLiability, decideRelease } from "../domain/lifecycle.js";
import { familyLifecycleFrom, localBillingFrom, writeReleaseMilestone } from "../persistence/lifecycleStore.js";
import { paths } from "../persistence/paths.js";

export const ELIGIBILITY_EXPIRY_BATCH = 100;
export const RESERVATION_RECOVERY_BATCH = 25;
/** A record still present this long after expiresAt is reported overdue. */
export const ELIGIBILITY_OVERDUE_MS = 86_400_000;

export interface EligibilityWorkDeps {
  readonly db: Firestore;
  readonly clock: Clock;
  /** Test seam (NC-240 detector): runs after the expiry query and before the per-record transactions. */
  readonly afterQuery?: () => Promise<void>;
}

export interface EligibilityExpiryReport {
  readonly deleted: number;
  readonly skipped: number;
  readonly failed: number;
  /** Records past expiresAt + 1 day still present after this run (cleanup failure signal). */
  readonly overdue: number;
}

export async function expireEligibilityRecords(deps: EligibilityWorkDeps, limit = ELIGIBILITY_EXPIRY_BATCH): Promise<EligibilityExpiryReport> {
  const { db } = deps;
  const now = Timestamp.fromMillis(deps.clock.nowMillis());
  const due = await db.collection(paths.trialEligibilityCollection).where("expiresAt", "<=", now).limit(limit).get();
  let deleted = 0;
  let skipped = 0;
  let failed = 0;
  await deps.afterQuery?.();
  for (const d of due.docs) {
    try {
      const done = await db.runTransaction(async (tx) => {
        const snap = await tx.get(d.ref);
        if (!snap.exists) return false;
        const holders = snap.get("holders");
        const expiresAt = snap.get("expiresAt");
        const unheld = Array.isArray(holders) && holders.length === 0;
        const expired = expiresAt instanceof Timestamp && expiresAt.toMillis() <= deps.clock.nowMillis();
        if (!unheld || !expired) return false; // adopted meanwhile, or not yet expired
        tx.delete(d.ref);
        return true;
      });
      if (done) deleted += 1;
      else skipped += 1;
    } catch {
      failed += 1;
    }
  }
  const overdueBefore = Timestamp.fromMillis(deps.clock.nowMillis() - ELIGIBILITY_OVERDUE_MS);
  const overdue = (await db.collection(paths.trialEligibilityCollection).where("expiresAt", "<=", overdueBefore).count().get()).data().count;
  return { deleted, skipped, failed, overdue };
}

export type ReservationOutcome = "RELEASED" | "NOT_EXPIRED" | "NOT_NOT_OFFERED" | "BLOCKED" | "GONE" | "ERROR";

export async function recoverUnpayableReservations(deps: EligibilityWorkDeps, limit = RESERVATION_RECOVERY_BATCH): Promise<ReservationOutcome[]> {
  const { db } = deps;
  const candidates = await db.collection(paths.familiesCollection).where("lifecycleState", "==", "UNENTITLED_AWAITING_PAYMENT").limit(limit).get();
  const outcomes: ReservationOutcome[] = [];
  for (const c of candidates.docs) {
    try {
      outcomes.push(
        await db.runTransaction(async (tx) => {
          const familyRef = db.doc(paths.family(c.id));
          const [familySnap, billingSnap] = await tx.getAll(familyRef, db.doc(paths.familyBilling(c.id)));
          const family = familyLifecycleFrom(familySnap);
          if (family === null || family.lifecycleState !== "UNENTITLED_AWAITING_PAYMENT") return "GONE";
          const expiresAt = familySnap?.get("reservationExpiresAt");
          const nowMillis = deps.clock.nowMillis();
          if (!(expiresAt instanceof Timestamp) || expiresAt.toMillis() > nowMillis) return "NOT_EXPIRED";
          const billingData = billingSnap?.exists ? (billingSnap.data() as Record<string, unknown>) : undefined;
          const billing = localBillingFrom(billingSnap);
          const liability = combineLiability(
            notOfferedLiability(billingData, { familyId: family.familyId, ownerUid: family.ownerUid, purchaseRef: billing.purchaseRef }),
            billing.purchaseState,
          );
          if (liability !== "ZERO_VERIFIED") return "NOT_NOT_OFFERED"; // PL-2 still applies
          const userSnap = await tx.get(db.doc(paths.user(family.ownerUid)));
          const caseId = db.collection(paths.closureCasesCollection).doc().id;
          const waived = closedAndWaived(family, caseId, nowMillis);
          const ok = decideRelease({
            closure: waived,
            familyId: family.familyId,
            familyOwnerUid: family.ownerUid,
            claimedFamilyId: (userSnap.get("ownedFamilyId") as string | undefined) ?? null,
            reconciliationHold: billing.purchaseState === "PENDING",
            nowMillis,
          });
          if (!ok.ok) return "BLOCKED";
          writeReleaseMilestone(db, tx, {
            family,
            closure: waived,
            userData: userSnap.exists ? (userSnap.data() ?? {}) : {},
            nowMillis,
            trigger: "RESERVATION_VOID_NOT_OFFERED",
            familyFields: { closureCaseId: caseId, closedAt: Timestamp.fromMillis(nowMillis) },
            caseFields: { liabilitySource: "NOT_OFFERED" },
          });
          return "RELEASED";
        }),
      );
    } catch {
      outcomes.push("ERROR");
    }
  }
  return outcomes;
}
