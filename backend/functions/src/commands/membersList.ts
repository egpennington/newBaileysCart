/**
 * members.list (BC-PLAY-READY-01 R1b, A3-PLAY; PL-approved 2026-12-03). The ACTIVE members of one
 * family, for a caller who is an ACTIVE member of it (AC-2, AC-8).
 *
 * Returns each member's display name, role and whether it is the caller, owner first, then by join
 * time. It never returns a uid, an email or any other account field. R2: an owner caller also gets
 * an opaque memberRef on each MEMBER row (for members.remove). A member without a usable
 * name is returned with `displayName: null` (the app shows a neutral label).
 *
 * Order: authentication (adapter) -> verified email -> schema -> [one read-only snapshot: the family
 * exists, is ACTIVE and the caller's membership exists (else NOT_FOUND, the same answer as a missing
 * family, so a non-member learns nothing) and is ACTIVE (else MEMBERSHIP_REVOKED)]. Writes nothing.
 */
import type { Firestore } from "firebase-admin/firestore";
import { successEnvelope } from "../contract/envelope.js";
import type { SuccessEnvelope } from "../contract/envelope.js";
import { DomainError } from "../contract/errors.js";
import { checkDisplayName, parseMembersListRequest } from "../contract/validate.js";
import type { Clock } from "../domain/clock.js";
import { toRfc3339 } from "../domain/clock.js";
import { familyLifecycleFrom } from "../persistence/lifecycleStore.js";
import { paths } from "../persistence/paths.js";
import type { Actor } from "./familiesCreate.js";
import { requireVerifiedEmail } from "./familySync.js";
import { memberRefFor } from "../domain/memberRef.js";
import { joinedMillis } from "./membersRemove.js";

export interface MemberSummary {
  readonly displayName: string | null;
  readonly role: "OWNER" | "MEMBER";
  readonly isSelf: boolean;
  /**
   * R2: the opaque reference members.remove takes (domain/memberRef.ts). Present only when the
   * caller is the owner and only on MEMBER rows; null otherwise. Never a uid.
   */
  readonly memberRef: string | null;
}

export interface MembersListData {
  readonly members: readonly MemberSummary[];
}

/** A stored display name passes the PL-5 rules or is not shown (fail closed to the neutral label). */
export function shownName(value: unknown): string | null {
  const checked = checkDisplayName(value);
  return checked.ok ? checked.value : null;
}

export function membersListHandler(deps: { readonly db: Firestore; readonly clock: Clock }) {
  return async (actor: Actor, data: unknown): Promise<SuccessEnvelope<MembersListData>> => {
    requireVerifiedEmail(actor);
    const request = parseMembersListRequest(data);
    const db = deps.db;
    const { members, nowMillis } = await db.runTransaction(
      async (tx) => {
        const [familySnap, me] = await tx.getAll(db.doc(paths.family(request.familyId)), db.doc(paths.familyMember(request.familyId, actor.uid)));
        const family = familyLifecycleFrom(familySnap);
        if (family === null || !me?.exists) throw new DomainError("NOT_FOUND");
        if (me.get("state") !== "ACTIVE") throw new DomainError("MEMBERSHIP_REVOKED");
        if (family.lifecycleState !== "ACTIVE") throw new DomainError("NOT_FOUND");

        const edges = (await tx.get(db.collection(paths.familyMembers(request.familyId)))).docs.filter((d) => d.get("state") === "ACTIVE");
        const users = edges.length > 0 ? await tx.getAll(...edges.map((d) => db.doc(paths.user(d.id)))) : [];
        const callerIsOwner = family.ownerUid === actor.uid && me.get("role") === "OWNER";
        const rows = edges.map((edge, i) => {
          const role = edge.get("role");
          if (role !== "OWNER" && role !== "MEMBER") throw new DomainError("INTERNAL");
          const joined = edge.get("joinedAt");
          const joinedAt = joinedMillis(joined);
          const memberRef = callerIsOwner && role === "MEMBER" && joinedAt !== null ? memberRefFor(request.familyId, edge.id, joinedAt) : null;
          return {
            summary: { displayName: shownName(users[i]?.get("displayName")), role, isSelf: edge.id === actor.uid, memberRef } as MemberSummary,
            joinedMillis: typeof joined?.toMillis === "function" ? (joined.toMillis() as number) : Number.MAX_SAFE_INTEGER,
          };
        });
        rows.sort((a, b) => (a.summary.role === b.summary.role ? a.joinedMillis - b.joinedMillis : a.summary.role === "OWNER" ? -1 : 1));
        return { members: rows.map((r) => r.summary), nowMillis: deps.clock.nowMillis() };
      },
      { readOnly: true },
    );
    return successEnvelope(null, toRfc3339(nowMillis), { members });
  };
}
