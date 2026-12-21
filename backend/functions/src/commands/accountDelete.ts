/**
 * account.delete (BC-PLAY-READY-01 R2, A3-PLAY R2 amendment; PL decisions 2026-12-04).
 * `{apiVersion, opId}`: the caller deletes their own account.
 *
 * Order: authentication (adapter) -> schema -> recent sign-in (ID token auth_time within 5 minutes,
 * else RECENT_SIGN_IN_REQUIRED) -> [an existing deletion record: run its cleanup again and answer]
 * -> owner billing liability (provider call, outside any transaction; owner of an ACTIVE or
 * UNENTITLED family only) -> REVOCATION TRANSACTION -> cleanup (best effort; the worker finishes it).
 *
 * The revocation transaction is all-or-nothing and commits BEFORE any asynchronous cleanup:
 *   - every ACTIVE membership of the caller in another family becomes REVOKED (endReason
 *     ACCOUNT_DELETED) on both edges, so access ends at commit (rules and callables check it);
 *   - an owned family is closed and its recovery waived in the same transaction (PL: immediate close
 *     and waive), entering DELETION_PENDING through writeReleaseMilestone, which also enqueues the
 *     content purge. Every member loses access at once (any non-ACTIVE family has access NONE);
 *   - the durable deletion record is created (persistence/accountDeletion.ts).
 * A paid or unresolved billing obligation, a pending-billing closure or a blocked release refuses
 * with ACCOUNT_DELETION_BLOCKED and changes nothing (not reachable in the closed test: no billing).
 *
 * A verified email is not required: an account that never verified can still be deleted.
 *
 * WP-D (R5 §5.3-5.5, D-R2-1/D-R4-1/D-R4-2): an optional, operator-only `operatorBinding` makes the
 * revocation transaction compare the inspected scope's instance identity (membership edges with their
 * createTime/updateTime, the owned family's lifecycle revision and epoch, and the owner's other ACTIVE
 * members) against its own reads, after every read and before any decision or write, on every
 * attempt. Any difference throws ScopeChangedError (not a DomainError; non-retryable), so nothing is
 * written. It also reports which path the call took (pre-read exit, in-transaction exit and attempt,
 * or committed). Only operatorDeleteAccountBound sets it; the callable wiring never does, so the
 * public account.delete behaviour is unchanged.
 */
import type { Firestore, QueryDocumentSnapshot, Transaction } from "firebase-admin/firestore";
import { Timestamp } from "firebase-admin/firestore";
import { checkLiabilitySafely } from "../billing/provider.js";
import type { BillingProvider } from "../billing/provider.js";
import { successEnvelope } from "../contract/envelope.js";
import type { SuccessEnvelope } from "../contract/envelope.js";
import { DomainError } from "../contract/errors.js";
import { parseAccountDeleteRequest } from "../contract/validate.js";
import type { Clock } from "../domain/clock.js";
import { toRfc3339 } from "../domain/clock.js";
import { isRecentAuth } from "../domain/confirmation.js";
import { activeMembersIdentity, scopeDifference, timeRef } from "../domain/scopeIdentity.js";
import type { ExpectedScope, ScopeDifference } from "../domain/scopeIdentity.js";
import { combineLiability, decideCloseOutcome, decideRelease } from "../domain/lifecycle.js";
import type { ClosureCase, ProviderLiability } from "../domain/lifecycle.js";
import type { AccountAuthPort, CleanupHooks, DeletionStep } from "../persistence/accountDeletion.js";
import { deletionRecordRef, pendingRecordDoc } from "../persistence/accountDeletion.js";
import { caseFrom, familyLifecycleFrom, localBillingFrom, sameBilling, writeReleaseMilestone } from "../persistence/lifecycleStore.js";
import type { FamilyLifecycle, LocalBilling } from "../persistence/lifecycleStore.js";
import { loadEligibility } from "../persistence/eligibility.js";
import { paths } from "../persistence/paths.js";
import { processAccountDeletion } from "../workers/deletionWorkers.js";
import type { WorkLog } from "../workers/deletionWorkers.js";
import type { Actor } from "./familiesCreate.js";
import { MAX_TRANSACTION_ATTEMPTS } from "./lifecycleCommon.js";

export interface AccountDeleteData {
  /** COMPLETED: every cleanup step finished. IN_PROGRESS: access is revoked; the worker finishes. */
  readonly deletion: "COMPLETED" | "IN_PROGRESS";
}

export interface AccountDeleteDeps {
  readonly db: Firestore;
  readonly clock: Clock;
  readonly provider: BillingProvider;
  readonly auth: AccountAuthPort;
  readonly log?: WorkLog;
  readonly failBefore?: (step: DeletionStep | "finalize") => void;
  /** Test hook: runs between the liability check and the revocation transaction (race injection). */
  readonly afterLiabilityCheck?: () => Promise<void>;
  /** Test hook (BC-DEL-02): observation and failure points inside the attribution cleanup. */
  readonly cleanupHooks?: CleanupHooks;
  /** WP-D, operator-only (never set by the callable wiring): authoritative in-transaction scope binding. */
  readonly operatorBinding?: OperatorBinding;
  /** WP-D test hook: runs at the start of each revocation-transaction attempt (P-B2 injection). */
  readonly revocationAttemptHook?: (attempt: number) => Promise<void>;
}

/** Which path an operator-bound call took (R5 §5.4). Reported once, never from inside an attempt. */
export interface RevocationOutcome {
  readonly path: "PRE_READ" | "IN_TRANSACTION" | "COMMITTED";
  /** 0 for PRE_READ; otherwise the revocation-transaction attempt that ended the call. */
  readonly attempt: number;
}

export interface OperatorBinding {
  readonly expectedScope: ExpectedScope;
  readonly onOutcome: (o: RevocationOutcome) => void;
}

/** The inspected scope no longer matches (R5 §5.3). Thrown inside the transaction before any write. */
export class ScopeChangedError extends Error {
  readonly code = "SCOPE_CHANGED";
  constructor(readonly difference: ScopeDifference) {
    super("SCOPE_CHANGED");
  }
}

const CLOSABLE = new Set(["ACTIVE", "UNENTITLED_AWAITING_PAYMENT"]);

/** Close (zero liability only) and waive: the closure case as it is after the waiver. */
export function closedAndWaived(family: FamilyLifecycle, caseId: string, nowMillis: number): ClosureCase {
  const outcome = decideCloseOutcome("ZERO_VERIFIED", nowMillis);
  return {
    caseId,
    familyId: family.familyId,
    ownerUid: family.ownerUid,
    sourceEpoch: family.familyEpoch,
    cancellationStatus: outcome.cancellationStatus,
    closedAtMillis: nowMillis,
    closureConfirmedAtMillis: outcome.closureConfirmedAtMillis,
    recoverUntilAtMillis: outcome.recoverUntilAtMillis,
    waiverCommittedAtMillis: nowMillis,
    attempts: 0,
    nextAttemptAtMillis: null,
    lastProviderSequence: 0,
    releaseBlockedReason: null,
    deletionPendingAtMillis: null,
    ownershipReleasedAtMillis: null,
    restoredAtMillis: null,
    revision: 1,
  };
}

export function accountDeleteHandler(deps: AccountDeleteDeps) {
  const { db } = deps;
  return async (actor: Actor, data: unknown): Promise<SuccessEnvelope<AccountDeleteData>> => {
    const request = parseAccountDeleteRequest(data);
    if (!isRecentAuth(actor.authTimeSeconds, deps.clock.nowMillis())) throw new DomainError("RECENT_SIGN_IN_REQUIRED");
    const recordRef = deletionRecordRef(db, actor.uid);
    const answer = async (): Promise<SuccessEnvelope<AccountDeleteData>> => {
      let outcome: string;
      try {
        outcome = await processAccountDeletion(
          { db, clock: deps.clock, auth: deps.auth, ...(deps.log ? { log: deps.log } : {}), ...(deps.failBefore ? { failBefore: deps.failBefore } : {}), ...(deps.cleanupHooks ? { cleanupHooks: deps.cleanupHooks } : {}) },
          recordRef,
        );
      } catch {
        outcome = "RETRY_SCHEDULED"; // revocation is committed; the worker owns the rest
      }
      const done = outcome === "COMPLETED" || (await recordRef.get()).get("state") === "COMPLETED";
      return successEnvelope(request.opId, toRfc3339(deps.clock.nowMillis()), { deletion: done ? "COMPLETED" : "IN_PROGRESS" });
    };

    // Pre-read (read-only): an existing record, and the owned family's billing for the provider call.
    const pre = await db.runTransaction(
      async (tx) => {
        const [record, user] = await tx.getAll(recordRef, db.doc(paths.user(actor.uid)));
        if (record?.exists) return { existing: true } as const;
        const ownedFamilyId = user?.get("ownedFamilyId");
        if (typeof ownedFamilyId !== "string" || ownedFamilyId === "") return { existing: false, owned: null } as const;
        const [familySnap, billingSnap] = await tx.getAll(db.doc(paths.family(ownedFamilyId)), db.doc(paths.familyBilling(ownedFamilyId)));
        return { existing: false, owned: { family: familyLifecycleFrom(familySnap), billing: localBillingFrom(billingSnap) } } as const;
      },
      { readOnly: true },
    );
    if (pre.existing) {
      deps.operatorBinding?.onOutcome({ path: "PRE_READ", attempt: 0 });
      return answer();
    }

    let providerLiability: ProviderLiability | null = null;
    let billingSeen: LocalBilling | null = null;
    if (pre.owned?.family && CLOSABLE.has(pre.owned.family.lifecycleState)) {
      billingSeen = pre.owned.billing;
      providerLiability = await checkLiabilitySafely(deps.provider, {
        familyId: pre.owned.family.familyId,
        ownerUid: pre.owned.family.ownerUid,
        purchaseRef: billingSeen.purchaseRef,
      });
    }
    await deps.afterLiabilityCheck?.();

    let attempt = 0;
    let exitedEarly = false;
    await db.runTransaction(
      async (tx: Transaction) => {
        attempt += 1;
        exitedEarly = false;
        await deps.revocationAttemptHook?.(attempt);
        // ---- every read first ----
        const [record, user] = await tx.getAll(recordRef, db.doc(paths.user(actor.uid)));
        if (record?.exists) {
          exitedEarly = true; // a deletion record already exists: this attempt commits nothing
          return;
        }
        const edges = (await tx.get(db.collection(paths.userMemberships(actor.uid)))).docs;
        const ownedFamilyId = user?.get("ownedFamilyId");
        const owned = typeof ownedFamilyId === "string" && ownedFamilyId !== "" ? ownedFamilyId : null;
        const memberEdges = edges.filter((e) => e.id !== owned && e.get("state") === "ACTIVE");
        const memberDocs = memberEdges.length > 0 ? await tx.getAll(...memberEdges.map((e) => db.doc(paths.familyMember(e.id, actor.uid)))) : [];
        let ownedFacts: { family: FamilyLifecycle; billing: LocalBilling; closure: ClosureCase | null } | null = null;
        if (owned !== null) {
          const [familySnap, billingSnap] = await tx.getAll(db.doc(paths.family(owned)), db.doc(paths.familyBilling(owned)));
          const family = familyLifecycleFrom(familySnap);
          if (family === null || family.ownerUid !== actor.uid) throw new DomainError("INTERNAL");
          const caseSnap = family.closureCaseId !== null && !CLOSABLE.has(family.lifecycleState) ? await tx.get(db.doc(paths.closureCase(family.closureCaseId))) : undefined;
          ownedFacts = { family, billing: localBillingFrom(billingSnap), closure: caseSnap === undefined ? null : caseFrom(caseSnap) };
        }
        // BC-ELIG-01: this account's holds on its bound eligibility records (no key needed).
        const eligibility = await loadEligibility(tx, db, null, actor.uid, null, user, deps.clock.nowMillis());
        const nowMillis = deps.clock.nowMillis();
        const now = Timestamp.fromMillis(nowMillis);
        const userData = { ...(user?.exists ? user.data() : {}), accountDeletionRequestedAt: now };

        // ---- WP-D operator binding: after every read, before any decision or write (R5 §5.3) ----
        if (deps.operatorBinding !== undefined) {
          const others =
            owned !== null ? (await tx.get(db.collection(paths.familyMembers(owned)).where("state", "==", "ACTIVE"))).docs : [];
          const difference = scopeDifference(deps.operatorBinding.expectedScope, observedScope(edges, owned, ownedFacts?.family ?? null, others, actor.uid));
          if (difference !== null) throw new ScopeChangedError(difference);
        }

        // ---- decide the owned family (no write yet; a refusal changes nothing) ----
        let release: (() => void) | null = null;
        if (ownedFacts !== null) {
          const { family, billing, closure } = ownedFacts;
          if (CLOSABLE.has(family.lifecycleState)) {
            const liability =
              providerLiability !== null && billingSeen !== null && sameBilling(billingSeen, billing)
                ? combineLiability(providerLiability, billing.purchaseState)
                : "UNRESOLVED";
            if (liability !== "ZERO_VERIFIED") throw new DomainError("ACCOUNT_DELETION_BLOCKED");
            const caseId = db.collection(paths.closureCasesCollection).doc().id;
            const waived = closedAndWaived(family, caseId, nowMillis);
            const ok = decideRelease({ closure: waived, familyId: family.familyId, familyOwnerUid: family.ownerUid, claimedFamilyId: owned, reconciliationHold: billing.purchaseState === "PENDING", nowMillis });
            if (!ok.ok) throw new DomainError("ACCOUNT_DELETION_BLOCKED");
            release = () =>
              writeReleaseMilestone(db, tx, {
                family,
                closure: waived,
                userData,
                nowMillis,
                trigger: "ACCOUNT_DELETION",
                familyFields: { closureCaseId: caseId, closedAt: now },
                caseFields: { liabilitySource: deps.provider.source },
              });
          } else if (family.lifecycleState === "CLOSING") {
            if (closure === null || closure.familyId !== family.familyId) throw new DomainError("INTERNAL");
            const waived: ClosureCase = { ...closure, waiverCommittedAtMillis: closure.waiverCommittedAtMillis ?? nowMillis, revision: closure.revision + 1 };
            const ok = decideRelease({ closure: waived, familyId: family.familyId, familyOwnerUid: family.ownerUid, claimedFamilyId: owned, reconciliationHold: billing.purchaseState === "PENDING", nowMillis });
            if (!ok.ok) throw new DomainError("ACCOUNT_DELETION_BLOCKED");
            release = () => writeReleaseMilestone(db, tx, { family, closure: waived, userData, nowMillis, trigger: "ACCOUNT_DELETION" });
          } else {
            // CLOSURE_PENDING_BILLING: a billing cancellation is still open.
            throw new DomainError("ACCOUNT_DELETION_BLOCKED");
          }
        }

        // ---- writes ----
        const ended = { state: "REVOKED", endReason: "ACCOUNT_DELETED", revokedAt: now };
        memberEdges.forEach((edge, i) => {
          tx.update(edge.ref, ended);
          if (memberDocs[i]?.exists) tx.update(memberDocs[i].ref, ended);
        });
        if (release !== null) release();
        else tx.set(db.doc(paths.user(actor.uid)), userData);
        // D-E2: release only this account's tokens; a record with no holder left expires in 400 days.
        eligibility.releaseAll();
        eligibility.writeRecords(tx, db);
        tx.create(recordRef, pendingRecordDoc(actor.uid, edges.map((e) => e.id), owned, nowMillis));
      },
      { maxAttempts: MAX_TRANSACTION_ATTEMPTS },
    );
    deps.operatorBinding?.onOutcome({ path: exitedEarly ? "IN_TRANSACTION" : "COMMITTED", attempt });
    return answer();
  };
}

/** The scope as the revocation transaction sees it, in the shape the correlation file captured. */
function observedScope(
  edges: readonly QueryDocumentSnapshot[],
  owned: string | null,
  family: FamilyLifecycle | null,
  others: readonly QueryDocumentSnapshot[],
  subjectUid: string,
): ExpectedScope {
  const members = owned !== null ? activeMembersIdentity(others.map((m) => ({ id: m.id, updateTime: timeRef(m.updateTime) })), subjectUid) : null;
  return {
    families: edges.map((e) => ({
      familyId: e.id,
      edgeRole: String(e.get("role")),
      edgeState: String(e.get("state")),
      edgeCreateTime: timeRef(e.createTime),
      edgeUpdateTime: timeRef(e.updateTime),
    })),
    ownedFamilyId: owned,
    owned: family !== null ? { lifecycleState: family.lifecycleState, lifecycleRevision: family.lifecycleRevision, familyEpoch: family.familyEpoch } : null,
    otherActiveMembers: members?.count ?? 0,
    otherActiveMembersDigest: members?.digest ?? null,
  };
}
