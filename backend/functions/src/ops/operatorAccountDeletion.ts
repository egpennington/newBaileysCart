/**
 * BC-PLAY-READY-01 R4a, PL requirement 2: the account-deletion request pathway that works WITHOUT
 * the app installed. The public page (backend/hosting/public/delete-account.html) asks the person to
 * email the PL-approved contact address FROM the address of their Bailey's Cart account. After the
 * operator has confirmed the request by replying to that same address (docs/R4_HOSTED_RUNBOOK.md),
 * the operator ran scripts/ops/delete-account.mjs, which called this function. Since WP-D, the script runs
 * the bound flow (ops/boundDeletion.ts: inspected subject and scope bound inside the revocation
 * transaction); this unbound function is unchanged and kept for its existing tests.
 *
 * It runs exactly the in-app path: account.delete's handler (same billing check, same revocation
 * transaction, same durable record, same worker), with an operator actor in place of the person's
 * ID token. The 5-minute recent-sign-in check is satisfied by the operator's out-of-band
 * confirmation, which is the only difference. Nothing here is exported as a Cloud Function.
 *
 * Output never contains the uid or email: only the hashed deletion-record ID.
 */
import { randomUUID } from "node:crypto";
import { accountDeleteHandler } from "../commands/accountDelete.js";
import type { AccountDeleteDeps } from "../commands/accountDelete.js";
import { deletionRecordId } from "../persistence/accountDeletion.js";

export interface OperatorUserLookup {
  /** Resolves to null when no account has this email. */
  byEmail(email: string): Promise<{ readonly uid: string; readonly emailVerified: boolean } | null>;
}

export interface OperatorDeletionDeps extends AccountDeleteDeps {
  readonly users: OperatorUserLookup;
}

export type OperatorDeletionResult =
  | { readonly outcome: "NO_ACCOUNT" }
  | { readonly outcome: "COMPLETED" | "IN_PROGRESS"; readonly record: string };

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/;

export const normalizeEmail = (raw: string): string => raw.trim().toLowerCase();

/**
 * Delete the account registered to `email`. `confirmEmail` must repeat it exactly (after
 * normalization): a typed confirmation against running this on the wrong address.
 */
export async function operatorDeleteAccount(deps: OperatorDeletionDeps, email: string, confirmEmail: string): Promise<OperatorDeletionResult> {
  const target = normalizeEmail(email);
  if (!EMAIL.test(target)) throw new Error("not an email address");
  if (normalizeEmail(confirmEmail) !== target) throw new Error("the confirmation does not repeat the email address");
  const user = await deps.users.byEmail(target);
  if (user === null) return { outcome: "NO_ACCOUNT" };
  const actor = { uid: user.uid, emailVerified: user.emailVerified, authTimeSeconds: Math.floor(deps.clock.nowMillis() / 1000) };
  const res = await accountDeleteHandler(deps)(actor, { apiVersion: "v0.4", opId: randomUUID() });
  return { outcome: res.data.deletion, record: deletionRecordId(user.uid) };
}
