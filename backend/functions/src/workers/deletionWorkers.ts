/**
 * BC-PLAY-READY-01 R2 deletion workers (PL decisions R-1 and R-4, 2026-12-04). Internal functions,
 * driven by emulator tests like the WP-03 lifecycle workers; nothing here is deployed or scheduled
 * (hosted scheduling is R4, Gate C).
 *
 * - processAccountDeletion: finish one account's cleanup from its durable record (no sign-in).
 * - runAccountDeletionWork: every PENDING record that is due; then remove COMPLETED records whose
 *   guard window has passed.
 * - purgeFamily / runPurgeWork: delete the content of a DELETION_PENDING family, leaving only the
 *   minimal lifecycle record. Refuses (FAILED_REVIEW) for a family in any other state.
 * - overdueDeletionWork: every job past its 24-hour target or in FAILED_REVIEW, for the operator.
 *
 * Failures: attempts + 1, backoff (retryDelayMs), the error code only (never the uid or a message
 * that could carry one), and FAILED_REVIEW with an error log after MAX_PROVIDER_ATTEMPTS.
 *
 * R4a (overlapping executions): account.delete runs processAccountDeletion inline while the hosted
 * scheduler (scheduledWork.ts) may pick up the same record. Each record is therefore CLAIMED in a
 * transaction (leaseId + leaseUntil) before any step runs; a second run that finds a live lease
 * returns IN_PROGRESS and touches nothing. A failure is recorded only while this run still holds
 * the lease, and only on a record that is still PENDING, so a run cannot mark a record another run
 * already finished. WORK_LEASE_MS is longer than the scheduled function's timeout, so a lease
 * outlives its holder only if that holder crashed; the next tick after expiry takes over, and every
 * step is idempotent (a step already recorded is skipped; Auth "user not found" counts as done).
 */
import type { DocumentReference, DocumentSnapshot, Firestore, Query } from "firebase-admin/firestore";
import { randomUUID } from "node:crypto";
import { FieldPath, FieldValue, Timestamp } from "firebase-admin/firestore";
import { logger } from "firebase-functions";
import type { Clock } from "../domain/clock.js";
import { MAX_PROVIDER_ATTEMPTS, retryDelayMs } from "../domain/lifecycle.js";
import type { AccountAuthPort, CleanupHooks, DeletionStep } from "../persistence/accountDeletion.js";
import { ATTRIBUTION_PAGE, DELETION_STEPS, REDACTED_UID, completedRecordDoc, deleteAccountData, forEachPage } from "../persistence/accountDeletion.js";
import { SCHEMA_VERSION, paths } from "../persistence/paths.js";

export type WorkLog = (message: string, fields: Readonly<Record<string, string | number>>) => void;
const defaultLog: WorkLog = (message, fields) => logger.error(message, fields);

export interface DeletionWorkDeps {
  readonly db: Firestore;
  readonly clock: Clock;
  readonly auth: AccountAuthPort;
  readonly log?: WorkLog;
  /** Test hook: throw before the named step (failure injection before and after Auth deletion). */
  readonly failBefore?: (step: DeletionStep | "finalize") => void;
  /** Test hook (BC-DEL-02): observation and failure points inside the attribution cleanup. */
  readonly cleanupHooks?: CleanupHooks;
}

export type AccountDeletionOutcome = "COMPLETED" | "RETRY_SCHEDULED" | "FAILED_REVIEW" | "NOT_PENDING" | "IN_PROGRESS";

/** R4a: a claim outlives the scheduled function's 300 s timeout, so it only expires if its holder died. */
export const WORK_LEASE_MS = 10 * 60 * 1000;

/**
 * Claim a PENDING record for this run. Returns the lease ID, "NOT_PENDING", or "IN_PROGRESS" when
 * another run holds a live lease. Transactional, so two concurrent runs cannot both win.
 */
export async function claimWork(db: Firestore, ref: DocumentReference, nowMillis: number): Promise<string> {
  const leaseId = randomUUID();
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists || snap.get("state") !== "PENDING") return "NOT_PENDING";
    const until = snap.get("leaseUntil");
    if (until instanceof Timestamp && until.toMillis() > nowMillis) return "IN_PROGRESS";
    tx.update(ref, { leaseId, leaseUntil: Timestamp.fromMillis(nowMillis + WORK_LEASE_MS) });
    return leaseId;
  });
}

const RELEASE_LEASE = { leaseId: FieldValue.delete(), leaseUntil: FieldValue.delete() };

const errorCode = (err: unknown): string => {
  const code = (err as { code?: unknown })?.code;
  return typeof code === "string" && /^[A-Za-z0-9_/.-]{1,64}$/.test(code) ? code : "ERROR";
};

/**
 * Record a failure, but only while `leaseId` still holds the claim on a PENDING record (R4a): a run
 * whose lease was taken over, or whose record another run already finished, writes nothing.
 */
async function recordFailure(db: Firestore, ref: DocumentReference, leaseId: string, code: string, nowMillis: number, log: WorkLog, kind: string): Promise<"RETRY_SCHEDULED" | "FAILED_REVIEW" | "IN_PROGRESS"> {
  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists || snap.get("state") !== "PENDING" || snap.get("leaseId") !== leaseId) return null;
    const attempts = snap.get("attempts");
    const next = (typeof attempts === "number" && Number.isInteger(attempts) && attempts >= 0 ? attempts : 0) + 1;
    const review = next >= MAX_PROVIDER_ATTEMPTS;
    tx.update(ref, {
      attempts: next,
      lastErrorCode: code,
      lastAttemptAt: Timestamp.fromMillis(nowMillis),
      nextAttemptAt: Timestamp.fromMillis(nowMillis + retryDelayMs(next)),
      ...RELEASE_LEASE,
      ...(review ? { state: "FAILED_REVIEW" } : {}),
    });
    return { next, review };
  });
  if (result === null) return "IN_PROGRESS";
  if (result.review) log(`${kind} needs operator review`, { record: ref.id, attempts: result.next, code });
  return result.review ? "FAILED_REVIEW" : "RETRY_SCHEDULED";
}

export async function processAccountDeletion(deps: DeletionWorkDeps, ref: DocumentReference): Promise<AccountDeletionOutcome> {
  const log = deps.log ?? defaultLog;
  const leaseId = await claimWork(deps.db, ref, deps.clock.nowMillis());
  if (leaseId === "NOT_PENDING" || leaseId === "IN_PROGRESS") return leaseId;
  const snap = await ref.get();
  const uid = snap.get("uid");
  const familyIds = snap.get("familyIds");
  if (typeof uid !== "string" || uid === "" || !Array.isArray(familyIds)) {
    return recordFailure(deps.db, ref, leaseId, "MALFORMED_RECORD", deps.clock.nowMillis(), log, "account deletion");
  }
  const steps = { ...(snap.get("steps") as Record<DeletionStep, boolean>) };
  try {
    for (const step of DELETION_STEPS) {
      if (steps[step] === true) continue;
      deps.failBefore?.(step);
      if (step === "authDisabled") await deps.auth.disable(uid);
      else if (step === "dataDeleted") await deleteAccountData(deps.db, uid, familyIds as string[], deps.cleanupHooks);
      else await deps.auth.remove(uid);
      steps[step] = true;
      await ref.update({ [`steps.${step}`]: true });
    }
    deps.failBefore?.("finalize");
    // Rewrite without the uid or family list (PL R-4): only non-identifying timestamps remain.
    await ref.set(completedRecordDoc(snap.get("requestedAt"), deps.clock.nowMillis()));
    return "COMPLETED";
  } catch (err) {
    return recordFailure(deps.db, ref, leaseId, errorCode(err), deps.clock.nowMillis(), log, "account deletion");
  }
}

const due = (db: Firestore, collection: string, nowMillis: number, limit: number): Query =>
  db.collection(collection).where("state", "==", "PENDING").where("nextAttemptAt", "<=", Timestamp.fromMillis(nowMillis)).limit(limit);

export interface AccountWorkResult {
  readonly outcomes: readonly AccountDeletionOutcome[];
  readonly guardsRemoved: number;
}

export async function runAccountDeletionWork(deps: DeletionWorkDeps, limit = 25): Promise<AccountWorkResult> {
  const nowMillis = deps.clock.nowMillis();
  const pending = await due(deps.db, paths.accountDeletionsCollection, nowMillis, limit).get();
  const outcomes: AccountDeletionOutcome[] = [];
  for (const d of pending.docs) outcomes.push(await processAccountDeletion(deps, d.ref));
  const expired = await deps.db
    .collection(paths.accountDeletionsCollection)
    .where("state", "==", "COMPLETED")
    .where("guardUntil", "<=", Timestamp.fromMillis(nowMillis))
    .limit(limit)
    .get();
  for (const d of expired.docs) await d.ref.delete();
  return { outcomes, guardsRemoved: expired.size };
}

// ---------------------------------------------------------------------------------------------
// Family content purge (R-1)
// ---------------------------------------------------------------------------------------------

export interface PurgeDeps {
  readonly db: Firestore;
  readonly clock: Clock;
  readonly log?: WorkLog;
  /** Test hook: throw after the subcollections are gone but before the family record is rewritten. */
  readonly failBeforeRecord?: () => void;
  /** Test hook (BC-DEL-02): observation and failure points in the reverse-edge scrub (C-1). */
  readonly cleanupHooks?: CleanupHooks;
}

export type PurgeOutcome = "PURGED" | "RETRY_SCHEDULED" | "FAILED_REVIEW" | "NOT_PENDING" | "IN_PROGRESS";

const BATCH = 400;

async function deleteQuery(db: Firestore, query: Query): Promise<void> {
  for (;;) {
    const page = await query.limit(BATCH).get();
    if (page.empty) return;
    const batch = db.batch();
    page.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
    if (page.size < BATCH) return;
  }
}

/**
 * BC-DEL-02 C-1: the change one reverse edge needs when its family is purged, or null when it needs
 * none. Attribution is removed whatever the edge's state; an ACTIVE edge also ends (FAMILY_DELETED).
 */
export function purgeEdgeUpdate(edge: { readonly state: unknown; readonly invitedBy: unknown }, ended: Readonly<Record<string, unknown>>): Record<string, unknown> | null {
  const update: Record<string, unknown> = {};
  if (edge.invitedBy !== undefined && edge.invitedBy !== null) update["invitedBy"] = null;
  if (edge.state === "ACTIVE") Object.assign(update, ended);
  return Object.keys(update).length > 0 ? update : null;
}

/**
 * C-1: every member document of the family, in any state, page by page: its reverse edge is
 * re-read in its own transaction and, if present, cleared (purgeEdgeUpdate). An absent edge (for
 * example, deleted by that member's concurrent account deletion) is skipped and never recreated.
 * The members list itself is NOT touched here: it is deleted only after this returns, so a failure
 * part-way leaves it intact and the retry walks it again. Returns the number of reverse edges that
 * exist and are now clean.
 */
async function scrubReverseEdges(db: Firestore, familyId: string, nowMillis: number, hooks: CleanupHooks | undefined): Promise<number> {
  const ended = { state: "REVOKED", endReason: "FAMILY_DELETED", revokedAt: Timestamp.fromMillis(nowMillis) };
  let clean = 0;
  const members = db.collection(paths.familyMembers(familyId)).orderBy(FieldPath.documentId());
  await forEachPage(members, hooks?.pageSize ?? ATTRIBUTION_PAGE, async (docs) => {
    await hooks?.at?.({ kind: "membersPageRead", ids: docs.map((m) => m.id) });
    for (const m of docs) {
      const edgeRef = db.doc(paths.userMembership(m.id, familyId));
      const present = await db.runTransaction(async (tx) => {
        const edge = await tx.get(edgeRef);
        if (!edge.exists) return false;
        const update = purgeEdgeUpdate({ state: edge.get("state"), invitedBy: edge.get("invitedBy") }, ended);
        if (update !== null) tx.update(edgeRef, update);
        return true;
      });
      if (present) clean += 1;
    }
  });
  return clean;
}

/**
 * C-1 attestation on the purge job, written only after the whole scrub committed and only while this
 * run still holds the lease on a PENDING job. The first attestation is kept on a retry: it was true
 * when written, before any content (the members list included) was deleted. No identifiers.
 */
async function attestScrub(db: Firestore, jobRef: DocumentReference, leaseId: string, edgesScrubbed: number, nowMillis: number): Promise<void> {
  await db.runTransaction(async (tx) => {
    const job = await tx.get(jobRef);
    if (!job.exists || job.get("state") !== "PENDING" || job.get("leaseId") !== leaseId) {
      throw Object.assign(new Error("purge lease lost"), { code: "LEASE_LOST" });
    }
    if (job.get("edgesScrubbedAt") instanceof Timestamp) return;
    tx.update(jobRef, { edgesScrubbedAt: Timestamp.fromMillis(nowMillis), edgesScrubbed });
  });
}

/** The minimal lifecycle record kept after a purge: no name, no trial dates, no owner identity. */
function minimalFamily(family: DocumentSnapshot, nowMillis: number): Record<string, unknown> {
  return {
    ownerUid: REDACTED_UID,
    lifecycleState: "DELETION_PENDING",
    familyEpoch: family.get("familyEpoch"),
    lifecycleRevision: ((family.get("lifecycleRevision") as number | undefined) ?? 0) + 1,
    closureCaseId: family.get("closureCaseId") ?? null,
    contentPurgedAt: Timestamp.fromMillis(nowMillis),
    schemaVersion: SCHEMA_VERSION,
  };
}

export async function purgeFamily(deps: PurgeDeps, jobRef: DocumentReference): Promise<PurgeOutcome> {
  const { db } = deps;
  const log = deps.log ?? defaultLog;
  const leaseId = await claimWork(db, jobRef, deps.clock.nowMillis());
  if (leaseId === "NOT_PENDING" || leaseId === "IN_PROGRESS") return leaseId;
  const job = await jobRef.get();
  const attempts = (job.get("attempts") as number | undefined) ?? 0;
  const familyId = jobRef.id;
  const familyRef = db.doc(paths.family(familyId));
  try {
    const family = await familyRef.get();
    // Fail closed: content is deleted only for a family that is DELETION_PENDING (never ACTIVE).
    if (!family.exists || family.get("lifecycleState") !== "DELETION_PENDING") {
      await jobRef.update({ state: "FAILED_REVIEW", lastErrorCode: "NOT_DELETION_PENDING", attempts: attempts + 1, ...RELEASE_LEASE });
      log("family purge refused: family is not DELETION_PENDING", { record: familyId });
      return "FAILED_REVIEW";
    }
    // Former members' reverse edges end, so their sessions no longer list the family, and lose their
    // attribution (BC-DEL-02 C-1). Must complete before the members list, their only index, is deleted.
    const edgesScrubbed = await scrubReverseEdges(db, familyId, deps.clock.nowMillis(), deps.cleanupHooks);
    await attestScrub(db, jobRef, leaseId, edgesScrubbed, deps.clock.nowMillis());
    await deps.cleanupHooks?.at?.({ kind: "beforeContentDelete" });
    for (const sub of ["items", "listItems", "listMeta", "members"]) await deleteQuery(db, familyRef.collection(sub));
    await deleteQuery(db, db.collection("invites").where("familyId", "==", familyId));
    await deleteQuery(db, db.collection("confirmationTokens").where("familyId", "==", familyId));
    await db.doc(paths.confirmationPointer(familyId)).delete();
    // BC-RET-01 D-3: once the content is gone, the lifecycle records that remain keep no former-owner
    // identity. Idempotent (a rerun rewrites the same value); nothing reads these uids after a purge.
    await redactFormerOwner(db, familyId, family.get("closureCaseId"));
    deps.failBeforeRecord?.();
    const nowMillis = deps.clock.nowMillis();
    await familyRef.set(minimalFamily(family, nowMillis));
    await jobRef.update({ state: "DONE", completedAt: Timestamp.fromMillis(nowMillis), attempts: attempts + 1, lastErrorCode: null, ...RELEASE_LEASE });
    return "PURGED";
  } catch (err) {
    return recordFailure(db, jobRef, leaseId, errorCode(err), deps.clock.nowMillis(), log, "family purge");
  }
}

/** D-3: `closureCases`, `ownershipReleaseAudits` and (test-only writer) `reservationCases` lose the owner uid. */
async function redactFormerOwner(db: Firestore, familyId: string, closureCaseId: unknown): Promise<void> {
  const refs: DocumentReference[] = [db.doc(paths.reservationCase(familyId))];
  if (typeof closureCaseId === "string" && closureCaseId !== "") {
    refs.push(db.doc(paths.closureCase(closureCaseId)), db.doc(paths.ownershipReleaseAudit(closureCaseId)));
  }
  for (const ref of refs) {
    const snap = await ref.get();
    if (snap.exists && snap.get("ownerUid") !== REDACTED_UID) await ref.update({ ownerUid: REDACTED_UID });
  }
}

export async function runPurgeWork(deps: PurgeDeps, limit = 25): Promise<PurgeOutcome[]> {
  const jobs = await due(deps.db, paths.purgeJobsCollection, deps.clock.nowMillis(), limit).get();
  const outcomes: PurgeOutcome[] = [];
  for (const d of jobs.docs) outcomes.push(await purgeFamily(deps, d.ref));
  return outcomes;
}

export interface OverdueReport {
  readonly purgeJobs: readonly string[];
  readonly accountDeletions: readonly string[];
}

/** Jobs past their 24-hour target that are not finished, plus every FAILED_REVIEW job. Logged. */
export async function overdueDeletionWork(deps: { readonly db: Firestore; readonly clock: Clock; readonly log?: WorkLog }): Promise<OverdueReport> {
  const log = deps.log ?? defaultLog;
  const now = Timestamp.fromMillis(deps.clock.nowMillis());
  const find = async (collection: string) => {
    const late = await deps.db.collection(collection).where("state", "in", ["PENDING", "FAILED_REVIEW"]).where("dueBy", "<=", now).get();
    const review = await deps.db.collection(collection).where("state", "==", "FAILED_REVIEW").get();
    return [...new Set([...late.docs, ...review.docs].map((d) => d.id))].sort();
  };
  const report = { purgeJobs: await find(paths.purgeJobsCollection), accountDeletions: await find(paths.accountDeletionsCollection) };
  if (report.purgeJobs.length + report.accountDeletions.length > 0) {
    log("deletion work overdue or in review", { purgeJobs: report.purgeJobs.length, accountDeletions: report.accountDeletions.length });
  }
  return report;
}
