/**
 * members.leave (BC-PLAY-READY-01 R2, A3-PLAY R2 amendment; PL-approved 2026-12-04).
 * `{apiVersion, opId, familyId, familyEpoch}`: the caller leaves ONE family.
 *
 * Order: authentication (adapter) -> schema -> [transaction: idempotency -> the family exists and the
 * caller has a membership in it (else NOT_FOUND, as for a missing family) -> the owner gets
 * OWNER_CANNOT_LEAVE -> a membership that already ended is a success (the goal is reached) -> epoch
 * (only while the family is ACTIVE) -> revoke].
 *
 * - A verified email is not required: leaving only removes access (the joiner was verified to join).
 * - Allowed during a read-only (expired) trial and in any lifecycle state (PL default 2026-12-04).
 * - Revocation is immediate and server-side: the family member document and the caller's reverse
 *   edge become REVOKED with endReason LEFT in one transaction. firestore.rules already require an
 *   ACTIVE membership to read the list, and every callable re-checks it, so access ends at commit.
 * - Only that family's membership changes; other families are untouched.
 */
import { Timestamp } from "firebase-admin/firestore";
import { successEnvelope } from "../contract/envelope.js";
import type { SuccessEnvelope } from "../contract/envelope.js";
import { DomainError } from "../contract/errors.js";
import { parseFamilyMutation } from "../contract/validate.js";
import { toRfc3339 } from "../domain/clock.js";
import { idempotencyKey, requestHash } from "../persistence/idempotency.js";
import { familyLifecycleFrom } from "../persistence/lifecycleStore.js";
import { paths } from "../persistence/paths.js";
import { assertNotChildInTx } from "../persistence/childRecords.js";
import type { Actor } from "./familiesCreate.js";
import type { SyncDeps } from "./familySync.js";
import { idempotencyRecord } from "./familySync.js";
import { MAX_TRANSACTION_ATTEMPTS } from "./lifecycleCommon.js";

export interface LeaveData {
  readonly familyId: string;
  readonly left: true;
}

export function membersLeaveHandler(deps: SyncDeps) {
  const command = "members.leave";
  return async (actor: Actor, data: unknown): Promise<SuccessEnvelope<LeaveData>> => {
    const { request, raw } = parseFamilyMutation(data);
    const hash = requestHash(command, raw);
    const db = deps.db;
    const idemRef = db.doc(paths.idempotency(idempotencyKey(actor.uid, request.opId)));
    const memberRef = db.doc(paths.familyMember(request.familyId, actor.uid));
    const edgeRef = db.doc(paths.userMembership(actor.uid, request.familyId));

    return db.runTransaction(
      async (tx) => {
        await assertNotChildInTx(tx, db, actor.uid); // WP-A S1: a child leaves only through the guardian
        const [idem, familySnap, member, edge] = await tx.getAll(idemRef, db.doc(paths.family(request.familyId)), memberRef, edgeRef);
        if (idem?.exists) {
          if (idem.get("command") !== command || idem.get("requestHash") !== hash) throw new DomainError("IDEMPOTENCY_KEY_REUSED");
          return JSON.parse(idem.get("responseJson") as string) as SuccessEnvelope<LeaveData>;
        }
        const family = familyLifecycleFrom(familySnap);
        if (family === null || !member?.exists) throw new DomainError("NOT_FOUND");
        if (family.ownerUid === actor.uid || member.get("role") === "OWNER") throw new DomainError("OWNER_CANNOT_LEAVE");

        const nowMillis = deps.clock.nowMillis();
        const response = successEnvelope(request.opId, toRfc3339(nowMillis), { familyId: request.familyId, left: true as const });
        if (member.get("state") === "ACTIVE") {
          if (family.lifecycleState === "ACTIVE" && request.familyEpoch !== family.familyEpoch) throw new DomainError("STALE_EPOCH_REJECTED");
          const ended = { state: "REVOKED", endReason: "LEFT", revokedAt: Timestamp.fromMillis(nowMillis) };
          tx.update(memberRef, ended);
          if (edge?.exists) tx.update(edgeRef, ended);
        }
        tx.set(idemRef, idempotencyRecord(actor, command, request.opId, hash, response, nowMillis));
        return response;
      },
      { maxAttempts: MAX_TRANSACTION_ATTEMPTS },
    );
  };
}
