/**
 * BC-PLAY-READY-01 R2: opaque membership references (PL decision: members.remove never takes a uid).
 *
 * A memberRef is derived on the server from (familyId, uid, joinedAt) and never stored. It reveals
 * nothing about the uid, differs in every family, and changes when the same person joins again, so
 * a reference to an earlier membership never names a later one. Clients only echo it back.
 */
import { createHash } from "node:crypto";

export const MEMBER_REF_LENGTH = 22;

export function memberRefFor(familyId: string, uid: string, joinedAtMillis: number): string {
  return createHash("sha256")
    .update(`bc-member-ref:v1:${familyId}:${uid}:${joinedAtMillis}`)
    .digest("base64url")
    .slice(0, MEMBER_REF_LENGTH);
}
