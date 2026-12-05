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
 */
import type { DocumentReference, DocumentSnapshot, Firestore, Query } from "firebase-admin/firestore";
import { Timestamp } from "firebase-admin/firestore";
import { logger } from "firebase-functions";
import type { Clock } from "../domain/clock.js";
import { MAX_PROVIDER_ATTEMPTS, retryDelayMs } from "../domain/lifecycle.js";
import type { AccountAuthPort, DeletionStep } from "../persistence/accountDeletion.js";
import { DELETION_STEPS, REDACTED_UID, completedRecordDoc, deleteAccountData } from "../persistence/accountDeletion.js";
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
}

export type AccountDeletionOutcome = "COMPLETED" | "RETRY_SCHEDULED" | "FAILED_REVIEW" | "NOT_PENDING";

const errorCode = (err: unknown): string => {
  const code = (err as { code?: unknown })?.code;
  return typeof code === "string" && /^[A-Za-z0-9_/.-]{1,64}$/.test(code) ? code : "ERROR";
};

async function recordFailure(ref: DocumentReference, attempts: number, code: string, nowMillis: number, log: WorkLog, kind: string): Promise<"RETRY_SCHEDULED" | "FAILED_REVIEW"> {
  const next = attempts + 1;
  const review = next >= MAX_PROVIDER_ATTEMPTS;
  await ref.update({
    attempts: next,
    lastErrorCode: code,
    lastAttemptAt: Timestamp.fromMillis(nowMillis),
    nextAttemptAt: Timestamp.fromMillis(nowMillis + retryDelayMs(next)),
    ...(review ? { state: "FAILED_REVIEW" } : {}),
  });
  if (review) log(`${kind} needs operator review`, { record: ref.id, attempts: next, code });
  return review ? "FAILED_REVIEW" : "RETRY_SCHEDULED";
}

export async function processAccountDeletion(deps: DeletionWorkDeps, ref: DocumentReference): Promise<AccountDeletionOutcome> {
  const log = deps.log ?? defaultLog;
  const snap = await ref.get();
  if (!snap.exists || snap.get("state") !== "PENDING") return "NOT_PENDING";
  const uid = snap.get("uid");
  const familyIds = snap.get("familyIds");
  if (typeof uid !== "string" || uid === "" || !Array.isArray(familyIds)) {
    return recordFailure(ref, (snap.get("attempts") as number) ?? 0, "MALFORMED_RECORD", deps.clock.nowMillis(), log, "account deletion");
  }
  const steps = { ...(snap.get("steps") as Record<DeletionStep, boolean>) };
  try {
    for (const step of DELETION_STEPS) {
      if (steps[step] === true) continue;
      deps.failBefore?.(step);
      if (step === "authDisabled") await deps.auth.disable(uid);
      else if (step === "dataDeleted") await deleteAccountData(deps.db, uid, familyIds as string[]);
      else await deps.auth.remove(uid);
      steps[step] = true;
      await ref.update({ [`steps.${step}`]: true });
    }
    deps.failBefore?.("finalize");
    // Rewrite without the uid or family list (PL R-4): only non-identifying timestamps remain.
    await ref.set(completedRecordDoc(snap.get("requestedAt"), deps.clock.nowMillis()));
    return "COMPLETED";
  } catch (err) {
    return recordFailure(ref, (snap.get("attempts") as number) ?? 0, errorCode(err), deps.clock.nowMillis(), log, "account deletion");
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
}

export type PurgeOutcome = "PURGED" | "RETRY_SCHEDULED" | "FAILED_REVIEW" | "NOT_PENDING";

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
  const job = await jobRef.get();
  if (!job.exists || job.get("state") !== "PENDING") return "NOT_PENDING";
  const attempts = (job.get("attempts") as number | undefined) ?? 0;
  const familyId = jobRef.id;
  const familyRef = db.doc(paths.family(familyId));
  try {
    const family = await familyRef.get();
    // Fail closed: content is deleted only for a family that is DELETION_PENDING (never ACTIVE).
    if (!family.exists || family.get("lifecycleState") !== "DELETION_PENDING") {
      await jobRef.update({ state: "FAILED_REVIEW", lastErrorCode: "NOT_DELETION_PENDING", attempts: attempts + 1 });
      log("family purge refused: family is not DELETION_PENDING", { record: familyId });
      return "FAILED_REVIEW";
    }
    // Former members' reverse edges end, so their sessions no longer list the family.
    const members = await familyRef.collection("members").get();
    const ended = { state: "REVOKED", endReason: "FAMILY_DELETED", revokedAt: Timestamp.fromMillis(deps.clock.nowMillis()) };
    for (const m of members.docs) {
      const edge = db.doc(paths.userMembership(m.id, familyId));
      if (m.get("state") === "ACTIVE" && (await edge.get()).exists) await edge.update(ended);
    }
    for (const sub of ["items", "listItems", "listMeta", "members"]) await deleteQuery(db, familyRef.collection(sub));
    await deleteQuery(db, db.collection("invites").where("familyId", "==", familyId));
    await deleteQuery(db, db.collection("confirmationTokens").where("familyId", "==", familyId));
    await db.doc(paths.confirmationPointer(familyId)).delete();
    deps.failBeforeRecord?.();
    const nowMillis = deps.clock.nowMillis();
    await familyRef.set(minimalFamily(family, nowMillis));
    await jobRef.update({ state: "DONE", completedAt: Timestamp.fromMillis(nowMillis), attempts: attempts + 1, lastErrorCode: null });
    return "PURGED";
  } catch (err) {
    return recordFailure(jobRef, attempts, errorCode(err), deps.clock.nowMillis(), log, "family purge");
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
