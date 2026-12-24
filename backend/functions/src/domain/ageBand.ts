/**
 * WP-A family participation Slice 1 (spec r3 §1.4, §3.7): an account's age band, held only in the
 * server's `users/{uid}` document (no custom claims; firestore.rules unchanged).
 *
 * - ADULT: registered through account.register (age screen passed) or released (future slice).
 * - CHILD_11_12 / TEEN_13_17: a child account created by children.redeem, as the guardian chose it.
 * - LEGACY: no `ageBand` field. Accounts created before server registration, under the earlier
 *   18-or-older terms. Treated as adult for restrictions; swept or attested by a later slice (RD-3).
 *
 * Anything else stored in `ageBand` is malformed and fails closed as a child account.
 */
import { DomainError } from "../contract/errors.js";

export const CHILD_BANDS = ["CHILD_11_12", "TEEN_13_17"] as const;
export type ChildBand = (typeof CHILD_BANDS)[number];
export type AgeBand = "ADULT" | ChildBand | "LEGACY";

export function isChildBand(value: unknown): value is ChildBand {
  return typeof value === "string" && (CHILD_BANDS as readonly string[]).includes(value);
}

/** Read from `users/{uid}` data (or undefined when the document does not exist). */
export function ageBandOf(userData: Readonly<Record<string, unknown>> | undefined): AgeBand {
  const v = userData?.["ageBand"];
  if (v === undefined || v === null) return "LEGACY";
  if (v === "ADULT") return "ADULT";
  if (isChildBand(v)) return v;
  return "CHILD_11_12"; // malformed: the most protected band
}

export function isChildAccount(userData: Readonly<Record<string, unknown>> | undefined): boolean {
  return isChildBand(ageBandOf(userData));
}

/**
 * Restriction for commands a child account may never run (spec r3 §3.7: families.create, invites.accept,
 * members.leave, invites.preview, account.setProfile, account.confirmEmail). Throws before any write.
 */
export function assertNotChildAccount(userData: Readonly<Record<string, unknown>> | undefined): void {
  if (isChildAccount(userData)) throw new DomainError("CHILD_ACCOUNT_RESTRICTED");
}
