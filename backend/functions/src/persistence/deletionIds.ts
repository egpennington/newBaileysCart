/**
 * WP-D (R5 §8.3): pure identifiers shared by account deletion and the read-only account-status
 * tool. Kept free of any Firestore write API so that the status tool's module graph never reaches
 * `deleteAccountData`. `accountDeletion.ts` re-exports these unchanged.
 */
import { createHash } from "node:crypto";

/** The value written in place of a former owner's uid on records that must survive (R-1/R-4). */
export const REDACTED_UID = "redacted";

/** Deterministic, non-reversible id of an account's deletion record: sha256("bc-account-deletion:v1:" + uid). */
export function deletionRecordId(uid: string): string {
  return createHash("sha256").update(`bc-account-deletion:v1:${uid}`).digest("hex");
}
