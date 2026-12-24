/**
 * account.setProfile (BC-PLAY-READY-01 R1b, A3-PLAY; PL-approved 2026-12-03). Sets the caller's own
 * display name: 1-50 characters, plain text, PL-5 character rules, duplicates allowed (AC-2). It is
 * separate from the sign-in email and is the only thing other members see of this account.
 *
 * Signed in; a verified email is NOT required, so a new account can name itself before verifying.
 * Writes only `users/{uid}.displayName` (and its timestamp), with an idempotency record: a replayed
 * opId returns its original result and never overwrites a later name.
 */
import { Timestamp } from "firebase-admin/firestore";
import type { Firestore } from "firebase-admin/firestore";
import { successEnvelope } from "../contract/envelope.js";
import type { SuccessEnvelope } from "../contract/envelope.js";
import { DomainError } from "../contract/errors.js";
import { parseSetProfileRequest } from "../contract/validate.js";
import type { Clock } from "../domain/clock.js";
import { toRfc3339 } from "../domain/clock.js";
import { idempotencyKey, requestHash } from "../persistence/idempotency.js";
import { paths } from "../persistence/paths.js";
import { assertAccountNotDeleted } from "../persistence/accountDeletion.js";
import { assertNotChildInTx } from "../persistence/childRecords.js";
import type { Actor } from "./familiesCreate.js";
import { idempotencyRecord } from "./familySync.js";
import { MAX_TRANSACTION_ATTEMPTS } from "./lifecycleCommon.js";

export interface ProfileData {
  readonly displayName: string;
}

export function accountSetProfileHandler(deps: { readonly db: Firestore; readonly clock: Clock }) {
  const command = "account.setProfile";
  return async (actor: Actor, data: unknown): Promise<SuccessEnvelope<ProfileData>> => {
    const { request, raw } = parseSetProfileRequest(data);
    const hash = requestHash(command, raw);
    const db = deps.db;
    const idemRef = db.doc(paths.idempotency(idempotencyKey(actor.uid, request.opId)));
    return db.runTransaction(
      async (tx) => {
        await assertAccountNotDeleted(tx, db, actor.uid); // R2: no new data for an account being deleted
        await assertNotChildInTx(tx, db, actor.uid); // WP-A S1: the guardian names the child
        const idem = await tx.get(idemRef);
        if (idem.exists) {
          if (idem.get("command") !== command || idem.get("requestHash") !== hash) throw new DomainError("IDEMPOTENCY_KEY_REUSED");
          return JSON.parse(idem.get("responseJson") as string) as SuccessEnvelope<ProfileData>;
        }
        const nowMillis = deps.clock.nowMillis();
        const response = successEnvelope(request.opId, toRfc3339(nowMillis), { displayName: request.payload.displayName });
        tx.set(
          db.doc(paths.user(actor.uid)),
          { displayName: request.payload.displayName, profileUpdatedAt: Timestamp.fromMillis(nowMillis) },
          { merge: true },
        );
        tx.set(idemRef, idempotencyRecord(actor, command, request.opId, hash, response, nowMillis));
        return response;
      },
      { maxAttempts: MAX_TRANSACTION_ATTEMPTS },
    );
  };
}
