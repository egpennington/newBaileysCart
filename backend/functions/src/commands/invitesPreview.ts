/**
 * invites.preview (BC-PLAY-READY-01 R1b, A3-PLAY; PL-approved 2026-12-03; product P10). Lets a
 * signed-in holder of an invite code see "Join The Parks? (invited by Mom)" before joining.
 *
 * - Signed in; a verified email is NOT required (verification is required at join, AC-1).
 * - Returns only the family's name, the inviter's display name and the expiry. No family ID, uid or
 *   email is returned, so the preview is not an oracle for family IDs (AC-8).
 * - Every failure (unknown, used, expired, stale-epoch, closed or full family) is the same
 *   INVITE_INVALID (AC-4), indistinguishable to the caller.
 * - Never consumes or changes the invite (AC-4). Its only write is the caller's own rate-limit
 *   record: at most PREVIEW_LIMIT attempts per PREVIEW_WINDOW_MS per account, counted before the
 *   code is evaluated so valid and invalid attempts cost the same (WP03-D4-THROTTLE pattern).
 */
import { Timestamp } from "firebase-admin/firestore";
import type { Firestore } from "firebase-admin/firestore";
import { successEnvelope } from "../contract/envelope.js";
import type { SuccessEnvelope } from "../contract/envelope.js";
import { DomainError } from "../contract/errors.js";
import { parseInvitePreviewRequest } from "../contract/validate.js";
import type { Clock } from "../domain/clock.js";
import { toRfc3339 } from "../domain/clock.js";
import { familyLifecycleFrom } from "../persistence/lifecycleStore.js";
import { paths } from "../persistence/paths.js";
import { assertAccountNotDeleted } from "../persistence/accountDeletion.js";
import { assertNotChildInTx } from "../persistence/childRecords.js";
import type { Actor } from "./familiesCreate.js";
import { FAMILY_MEMBER_CAPACITY, inviteCodeHash } from "./familySync.js";
import { MAX_TRANSACTION_ATTEMPTS } from "./lifecycleCommon.js";
import { shownName } from "./membersList.js";

export const PREVIEW_LIMIT = 10;
export const PREVIEW_WINDOW_MS = 3_600_000;

export interface InvitePreviewData {
  readonly familyName: string | null;
  readonly inviterName: string | null;
  readonly expiresAt: string;
}

type Outcome = { readonly kind: "OK"; readonly data: InvitePreviewData } | { readonly kind: "INVALID" } | { readonly kind: "LIMITED" };

/** Attempt instants still inside the window; malformed stored values are dropped (they never extend the limit). */
export function attemptsInWindow(stored: unknown, nowMillis: number): number[] {
  if (!Array.isArray(stored)) return [];
  return stored.filter((t): t is number => typeof t === "number" && Number.isSafeInteger(t) && t <= nowMillis && nowMillis - t < PREVIEW_WINDOW_MS);
}

export function invitesPreviewHandler(deps: { readonly db: Firestore; readonly clock: Clock }) {
  return async (actor: Actor, data: unknown): Promise<SuccessEnvelope<InvitePreviewData>> => {
    const request = parseInvitePreviewRequest(data);
    const db = deps.db;
    const throttleRef = db.doc(paths.invitePreviewThrottle(actor.uid));
    const inviteRef = db.doc(paths.invite(inviteCodeHash(request.code)));

    const { outcome, nowMillis } = await db.runTransaction(
      async (tx) => {
        await assertAccountNotDeleted(tx, db, actor.uid); // R2: no new data for an account being deleted
        await assertNotChildInTx(tx, db, actor.uid); // WP-A S1: children join only through children.redeem
        const nowMillis = deps.clock.nowMillis();
        // Every read happens before the single write (Firestore transaction rule).
        const [throttle, invite] = await tx.getAll(throttleRef, inviteRef);
        const recent = attemptsInWindow(throttle?.get("attemptsAtMillis"), nowMillis);
        if (recent.length >= PREVIEW_LIMIT) return { outcome: { kind: "LIMITED" } as Outcome, nowMillis };

        let outcome: Outcome = { kind: "INVALID" };
        const expiresAt = invite?.exists ? invite.get("expiresAt") : null;
        if (invite?.exists && invite.get("consumedBy") === null && expiresAt instanceof Timestamp && nowMillis < expiresAt.toMillis()) {
          const familyId = invite.get("familyId");
          const createdBy = invite.get("createdBy");
          if (typeof familyId === "string" && familyId !== "" && typeof createdBy === "string" && createdBy !== "") {
            const [familySnap, inviter] = await tx.getAll(db.doc(paths.family(familyId)), db.doc(paths.user(createdBy)));
            const family = familyLifecycleFrom(familySnap);
            if (family !== null && family.lifecycleState === "ACTIVE" && invite.get("familyEpoch") === family.familyEpoch) {
              const members = await tx.get(db.collection(paths.familyMembers(familyId)));
              if (members.docs.filter((m) => m.get("state") === "ACTIVE").length < FAMILY_MEMBER_CAPACITY) {
                outcome = {
                  kind: "OK",
                  data: {
                    familyName: shownName(familySnap?.get("displayName")),
                    inviterName: shownName(inviter?.get("displayName")),
                    expiresAt: toRfc3339(expiresAt.toMillis()),
                  },
                };
              }
            }
          }
        }
        // The only write: this caller's attempt is counted, whatever the outcome. The invite is untouched.
        tx.set(throttleRef, { attemptsAtMillis: [...recent, nowMillis], updatedAt: Timestamp.fromMillis(nowMillis) });
        return { outcome, nowMillis };
      },
      { maxAttempts: MAX_TRANSACTION_ATTEMPTS },
    );

    if (outcome.kind === "LIMITED") throw new DomainError("RATE_LIMITED");
    if (outcome.kind === "INVALID") throw new DomainError("INVITE_INVALID");
    return successEnvelope(null, toRfc3339(nowMillis), outcome.data);
  };
}
