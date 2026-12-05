/**
 * members.remove (BC-PLAY-READY-01 R2, A3-PLAY R2 amendment; PL-approved 2026-12-04).
 * `{apiVersion, opId, familyId, familyEpoch, memberRef}`: the owner removes one member.
 *
 * Order: authentication (adapter) -> verified email -> schema -> [transaction: idempotency -> the
 * family exists and the caller has a membership (else NOT_FOUND) that is ACTIVE (else
 * MEMBERSHIP_REVOKED) -> the caller owns the family (else OWNER_REQUIRED) -> epoch -> the family is
 * ACTIVE (lifecycle rejections as for the list commands; a read-only trial is allowed) -> the
 * memberRef names an ACTIVE membership of this family (else MEMBER_NOT_FOUND) that is not the owner
 * (else CANNOT_REMOVE_OWNER) -> revoke].
 *
 * The memberRef is opaque (domain/memberRef.ts); no uid ever crosses the wire. Revocation is
 * immediate and server-side (REVOKED, endReason REMOVED, on both edges in one transaction). The
 * removed person's devices learn of it at their next contact and purge their local copy key-first.
 * Items they added stay on the list (PL R-2).
 */
import { Timestamp } from "firebase-admin/firestore";
import { successEnvelope } from "../contract/envelope.js";
import type { SuccessEnvelope } from "../contract/envelope.js";
import { DomainError } from "../contract/errors.js";
import { parseMemberRemoveRequest } from "../contract/validate.js";
import { toRfc3339 } from "../domain/clock.js";
import { memberRefFor } from "../domain/memberRef.js";
import { idempotencyKey, requestHash } from "../persistence/idempotency.js";
import { familyLifecycleFrom } from "../persistence/lifecycleStore.js";
import { paths } from "../persistence/paths.js";
import type { Actor } from "./familiesCreate.js";
import type { SyncDeps } from "./familySync.js";
import { LIFECYCLE_REJECTIONS, idempotencyRecord, requireVerifiedEmail } from "./familySync.js";
import { MAX_TRANSACTION_ATTEMPTS } from "./lifecycleCommon.js";

export interface RemoveData {
  readonly familyId: string;
  readonly removed: true;
}

export function joinedMillis(value: unknown): number | null {
  return value instanceof Timestamp ? value.toMillis() : null;
}

export function membersRemoveHandler(deps: SyncDeps) {
  const command = "members.remove";
  return async (actor: Actor, data: unknown): Promise<SuccessEnvelope<RemoveData>> => {
    requireVerifiedEmail(actor);
    const { request, raw } = parseMemberRemoveRequest(data);
    const hash = requestHash(command, raw);
    const db = deps.db;
    const idemRef = db.doc(paths.idempotency(idempotencyKey(actor.uid, request.opId)));

    return db.runTransaction(
      async (tx) => {
        const [idem, familySnap, me] = await tx.getAll(
          idemRef,
          db.doc(paths.family(request.familyId)),
          db.doc(paths.familyMember(request.familyId, actor.uid)),
        );
        if (idem?.exists && (idem.get("command") !== command || idem.get("requestHash") !== hash)) {
          throw new DomainError("IDEMPOTENCY_KEY_REUSED");
        }
        const family = familyLifecycleFrom(familySnap);
        if (family === null || !me?.exists) throw new DomainError("NOT_FOUND");
        if (me.get("state") !== "ACTIVE") throw new DomainError("MEMBERSHIP_REVOKED");
        if (family.ownerUid !== actor.uid || me.get("role") !== "OWNER") throw new DomainError("OWNER_REQUIRED");
        if (idem?.exists) return JSON.parse(idem.get("responseJson") as string) as SuccessEnvelope<RemoveData>;
        if (request.familyEpoch !== family.familyEpoch) throw new DomainError("STALE_EPOCH_REJECTED");
        const rejection = LIFECYCLE_REJECTIONS[family.lifecycleState];
        if (rejection !== undefined) throw new DomainError(rejection);

        const members = await tx.get(db.collection(paths.familyMembers(request.familyId)));
        const target = members.docs.find((m) => {
          const joined = joinedMillis(m.get("joinedAt"));
          return joined !== null && m.get("state") === "ACTIVE" && memberRefFor(request.familyId, m.id, joined) === request.memberRef;
        });
        if (target === undefined) throw new DomainError("MEMBER_NOT_FOUND");
        if (target.id === family.ownerUid || target.get("role") === "OWNER") throw new DomainError("CANNOT_REMOVE_OWNER");

        const edgeRef = db.doc(paths.userMembership(target.id, request.familyId));
        const edge = await tx.get(edgeRef); // every read before the first write
        const nowMillis = deps.clock.nowMillis();
        const ended = { state: "REVOKED", endReason: "REMOVED", revokedAt: Timestamp.fromMillis(nowMillis) };
        tx.update(target.ref, ended);
        if (edge.exists) tx.update(edgeRef, ended);
        const response = successEnvelope(request.opId, toRfc3339(nowMillis), { familyId: request.familyId, removed: true as const });
        tx.set(idemRef, idempotencyRecord(actor, command, request.opId, hash, response, nowMillis));
        return response;
      },
      { maxAttempts: MAX_TRANSACTION_ATTEMPTS },
    );
  };
}
