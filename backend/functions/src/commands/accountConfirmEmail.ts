/**
 * account.confirmEmail (BC-ELIG-01, A3-PLAY ELIG amendment §5; D-NAME-1). `{apiVersion, opId}`; the
 * account is always the caller. Response `{bound}`: the number of eligibility records adopted or
 * bound by this call (no identifiers).
 *
 * This command BINDS eligibility information using an email address that Firebase Authentication has
 * ALREADY VERIFIED (read from the Auth record, never from the ID token). It does not verify email
 * ownership itself. It adopts every counting record for that address (adds this account's holder
 * token, clears the expiry, copies the facts to the account) so a re-registration before expiry keeps
 * the history (D-ELIG-G1). Idempotent. The app calls it when it first sees a verified email, after
 * signing in with one, and on each resume while verified.
 */
import type { Firestore } from "firebase-admin/firestore";
import { successEnvelope } from "../contract/envelope.js";
import type { SuccessEnvelope } from "../contract/envelope.js";
import { DomainError } from "../contract/errors.js";
import { parseConfirmEmailRequest } from "../contract/validate.js";
import type { Clock } from "../domain/clock.js";
import { toRfc3339 } from "../domain/clock.js";
import { assertAccountNotDeleted } from "../persistence/accountDeletion.js";
import { assertNotChildAccount } from "../domain/ageBand.js";
import { loadEligibility, loadKeys, verifiedEmailOf } from "../persistence/eligibility.js";
import type { EligibilityDeps } from "../persistence/eligibility.js";
import { paths } from "../persistence/paths.js";
import type { Actor } from "./familiesCreate.js";
import { MAX_TRANSACTION_ATTEMPTS } from "./lifecycleCommon.js";

export interface ConfirmEmailData {
  readonly bound: number;
}

export interface ConfirmEmailDeps {
  readonly db: Firestore;
  readonly clock: Clock;
  readonly eligibility: EligibilityDeps;
}

export function accountConfirmEmailHandler(deps: ConfirmEmailDeps) {
  const { db } = deps;
  return async (actor: Actor, data: unknown): Promise<SuccessEnvelope<ConfirmEmailData>> => {
    const request = parseConfirmEmailRequest(data);
    const email = await verifiedEmailOf(deps.eligibility, actor.uid);
    if (email === null) throw new DomainError("EMAIL_VERIFICATION_REQUIRED");
    const ring = loadKeys(deps.eligibility);
    const userRef = db.doc(paths.user(actor.uid));
    const bound = await db.runTransaction(
      async (tx) => {
        await assertAccountNotDeleted(tx, db, actor.uid);
        const user = await tx.get(userRef);
        assertNotChildAccount(user.exists ? user.data() : undefined); // WP-A S1: no eligibility record for a child
        const plan = await loadEligibility(tx, db, ring, actor.uid, email, user, deps.clock.nowMillis());
        await deps.eligibility.afterRead?.();
        plan.adoptCounting();
        plan.writeRecords(tx, db);
        if (plan.hasUserChanges()) tx.set(userRef, plan.userFields(), { merge: true });
        return plan.bound;
      },
      { maxAttempts: MAX_TRANSACTION_ATTEMPTS },
    );
    return successEnvelope(request.opId, toRfc3339(deps.clock.nowMillis()), { bound });
  };
}
