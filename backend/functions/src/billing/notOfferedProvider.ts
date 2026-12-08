/**
 * BC-PLAY-READY-01 R4a, PL decision P4 (2026-12-07): the "billing not offered" provider.
 *
 * Bailey's Cart sells nothing in this release (no Play Billing, no RTDN). Without this provider the
 * hosted runtime uses the fail-closed provider, whose liability is always UNRESOLVED, so every
 * owner's account deletion and family closure would be refused (ACCOUNT_DELETION_BLOCKED).
 *
 * This provider reports liability NONE only when ALL of the following hold, read fresh from
 * `familyBilling/{familyId}`; anything else is UNRESOLVED (fail closed):
 *  - the record EXISTS (families.create writes it; a missing record is not proof of no purchase);
 *  - its fields are exactly the expected set, with no unknown field;
 *  - purchaseState === "NONE", purchaseRef === null, billingMode === "NOT_OFFERED";
 *  - the caller's query carries no purchaseRef.
 * It never cancels anything and cannot inspect purchases. It is selected only in the approved
 * hosted project (selectProvider.ts); the emulator keeps the fake, every other runtime the
 * fail-closed provider.
 */
import type { Firestore } from "firebase-admin/firestore";
import { Timestamp } from "firebase-admin/firestore";
import type { ProviderLiability } from "../domain/lifecycle.js";
import { paths } from "../persistence/paths.js";
import type { BillingProvider, LiabilityQuery } from "./provider.js";
import { ProviderUnavailableError } from "./provider.js";

export const BILLING_MODE_NOT_OFFERED = "NOT_OFFERED";

const ALLOWED_FIELDS = new Set(["purchaseState", "purchaseRef", "billingMode", "createdAt", "schemaVersion"]);

/** The record families.create writes (R4a). */
export function notOfferedBillingRecord(now: Timestamp, schemaVersion: number): Record<string, unknown> {
  return { purchaseState: "NONE", purchaseRef: null, billingMode: BILLING_MODE_NOT_OFFERED, createdAt: now, schemaVersion };
}

/** Pure decision on a raw record (undefined = missing). Exported for unit tests. */
export function notOfferedLiability(record: Readonly<Record<string, unknown>> | undefined, query: LiabilityQuery): ProviderLiability {
  if (query.purchaseRef !== null) return "UNRESOLVED";
  if (record === undefined || record === null || typeof record !== "object") return "UNRESOLVED";
  for (const key of Object.keys(record)) if (!ALLOWED_FIELDS.has(key)) return "UNRESOLVED";
  if (!Object.prototype.hasOwnProperty.call(record, "purchaseRef")) return "UNRESOLVED";
  if (record["purchaseState"] !== "NONE") return "UNRESOLVED";
  if (record["purchaseRef"] !== null) return "UNRESOLVED";
  if (record["billingMode"] !== BILLING_MODE_NOT_OFFERED) return "UNRESOLVED";
  if (record["createdAt"] !== undefined && !(record["createdAt"] instanceof Timestamp)) return "UNRESOLVED";
  return "NONE";
}

export function notOfferedBillingProvider(db: Firestore): BillingProvider {
  return {
    source: "NOT_OFFERED",
    checkLiability: async (query) => {
      const snap = await db.doc(paths.familyBilling(query.familyId)).get();
      return notOfferedLiability(snap.exists ? (snap.data() as Record<string, unknown>) : undefined, query);
    },
    requestCancellation: async () => {
      throw new ProviderUnavailableError();
    },
  };
}
