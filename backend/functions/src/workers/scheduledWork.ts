/**
 * BC-PLAY-READY-01 R4a: the work the hosted scheduler runs (index.ts wires two onSchedule functions;
 * PL requirement 3: safe retries, overlapping executions, measurable cleanup evidence).
 *
 * - runDeletionTick (every 15 minutes): due account deletions, then due family purges, then expired
 *   deleted-account guards (all from deletionWorkers.ts).
 * - runLifecycleTick (hourly): recovery deadlines of CLOSING families (processRecoveryDeadline, one
 *   transaction per family), then the overdue / operator-review report.
 *
 * Safety:
 * - Retries: nothing here is retried by Cloud Scheduler (retryCount 0 in index.ts). A failed record
 *   keeps its own backoff (nextAttemptAt) and is picked up by a later tick; FAILED_REVIEW after
 *   MAX_PROVIDER_ATTEMPTS. A tick that throws part-way loses nothing: every record is durable.
 * - Overlap: account deletions and purges are claimed with a transactional lease (claimWork), so
 *   two ticks, or a tick and account.delete's inline run, never process one record at once. Each
 *   recovery deadline is a single transaction and idempotent (NO_CHANGE once released).
 * - Evidence: each tick returns and logs one structured "scheduled-work" line with counts only (no
 *   uid, family ID or name), queryable in Cloud Logging, so cleanup latency and backlog are measured,
 *   not assumed. The 24-hour target is evidenced by the overdue report staying empty (PL-PP-WP03-64).
 */

import { logger } from "firebase-functions";
import { paths } from "../persistence/paths.js";
import type { DeletionWorkDeps, WorkLog } from "./deletionWorkers.js";
import { overdueDeletionWork, runAccountDeletionWork, runPurgeWork } from "./deletionWorkers.js";
import type { WorkerDeps } from "./lifecycleWorkers.js";
import { processRecoveryDeadline } from "./lifecycleWorkers.js";
import { expireEligibilityRecords, recoverUnpayableReservations } from "./eligibilityWorkers.js";
import type { RetentionReport } from "./retentionWorkers.js";
import { retentionLogFields, runRetentionWork } from "./retentionWorkers.js";
import { childRetentionLogFields, runChildRetention } from "./childRetention.js";
import type { ChildRetentionReport } from "./childRetention.js";

/** Records per collection per tick. 4 ticks an hour x 50 = 200 an hour, far above closed-test volume. */
export const TICK_LIMIT = 50;

export type TickLog = (message: string, fields: Readonly<Record<string, string | number>>) => void;
const infoLog: TickLog = (message, fields) => logger.info(message, fields);

const tally = (values: readonly string[]): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const v of values) out[v] = (out[v] ?? 0) + 1;
  return out;
};

const flatten = (prefix: string, counts: Readonly<Record<string, number>>): Record<string, number> =>
  Object.fromEntries(Object.entries(counts).map(([k, v]) => [`${prefix}_${k}`, v]));

export interface DeletionTickReport {
  readonly accountDeletions: Readonly<Record<string, number>>;
  readonly guardsRemoved: number;
  readonly purges: Readonly<Record<string, number>>;
  readonly durationMs: number;
}

export interface DeletionTickDeps extends DeletionWorkDeps {
  readonly tickLog?: TickLog;
}

export async function runDeletionTick(deps: DeletionTickDeps): Promise<DeletionTickReport> {
  const started = deps.clock.nowMillis();
  const accounts = await runAccountDeletionWork(deps, TICK_LIMIT);
  const purges = await runPurgeWork({ db: deps.db, clock: deps.clock, ...(deps.log ? { log: deps.log } : {}) }, TICK_LIMIT);
  const report: DeletionTickReport = {
    accountDeletions: tally(accounts.outcomes),
    guardsRemoved: accounts.guardsRemoved,
    purges: tally(purges),
    durationMs: Math.max(0, deps.clock.nowMillis() - started),
  };
  (deps.tickLog ?? infoLog)("scheduled-work", {
    job: "deletion",
    ...flatten("account", report.accountDeletions),
    ...flatten("purge", report.purges),
    guardsRemoved: report.guardsRemoved,
    durationMs: report.durationMs,
  });
  return report;
}

export interface LifecycleTickReport {
  readonly recovery: Readonly<Record<string, number>>;
  readonly overduePurgeJobs: number;
  readonly overdueAccountDeletions: number;
  /** BC-ELIG-01: eligibility records deleted / still present a day past expiry / failed. */
  readonly eligibilityDeleted: number;
  readonly eligibilityOverdue: number;
  readonly eligibilityFailed: number;
  /** BC-ELIG-01 G-02: unpayable NOT_OFFERED reservation recovery outcomes. */
  readonly reservations: Readonly<Record<string, number>>;
  /** BC-RET-01: physical retention cleanup (G-08 categories and D-L1 closed-family records). */
  readonly retention: RetentionReport;
  /** WP-A Slice 4: child-account retention (every category OFF in production: CHILD_RETENTION_POLICY). */
  readonly childRetention: ChildRetentionReport;
  readonly durationMs: number;
}

export interface LifecycleTickDeps extends WorkerDeps {
  readonly log?: WorkLog;
  readonly tickLog?: TickLog;
}

export async function runLifecycleTick(deps: LifecycleTickDeps): Promise<LifecycleTickReport> {
  const started = deps.clock.nowMillis();
  const closing = await deps.db.collection(paths.familiesCollection).where("lifecycleState", "==", "CLOSING").limit(TICK_LIMIT).get();
  const outcomes: string[] = [];
  for (const f of closing.docs) {
    try {
      outcomes.push(await processRecoveryDeadline(deps, f.id));
    } catch {
      outcomes.push("ERROR"); // durable state is unchanged; the next tick retries this family
    }
  }
  const overdue = await overdueDeletionWork({ db: deps.db, clock: deps.clock, ...(deps.log ? { log: deps.log } : {}) });
  const reservations = await recoverUnpayableReservations({ db: deps.db, clock: deps.clock });
  const eligibility = await expireEligibilityRecords({ db: deps.db, clock: deps.clock });
  const retention = await runRetentionWork({ db: deps.db, clock: deps.clock });
  // No policy or feature override: production values only (FORGE-pinned).
  const childRetention = await runChildRetention({ db: deps.db, clock: deps.clock });
  const report: LifecycleTickReport = {
    recovery: tally(outcomes),
    overduePurgeJobs: overdue.purgeJobs.length,
    overdueAccountDeletions: overdue.accountDeletions.length,
    eligibilityDeleted: eligibility.deleted,
    eligibilityOverdue: eligibility.overdue,
    eligibilityFailed: eligibility.failed,
    reservations: tally(reservations),
    retention,
    childRetention,
    durationMs: Math.max(0, deps.clock.nowMillis() - started),
  };
  (deps.tickLog ?? infoLog)("scheduled-work", {
    job: "lifecycle",
    ...flatten("recovery", report.recovery),
    overduePurgeJobs: report.overduePurgeJobs,
    overdueAccountDeletions: report.overdueAccountDeletions,
    eligibilityDeleted: report.eligibilityDeleted,
    eligibilityOverdue: report.eligibilityOverdue,
    eligibilityFailed: report.eligibilityFailed,
    ...flatten("reservations", report.reservations),
    ...retentionLogFields(report.retention),
    ...childRetentionLogFields(report.childRetention),
    durationMs: report.durationMs,
  });
  return report;
}

