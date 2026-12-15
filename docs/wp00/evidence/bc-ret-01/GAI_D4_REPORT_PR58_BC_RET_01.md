GAI Independent Depth-4 Verification Report: PR #58 (BC-RET-01)
Division: Independent Quality Assurance Division (GAI)
Project: newBaileysCart
PR: #58 — BC-RET-01: Data Retention, Physical Cleanup, Operation Packraft & Operation Detector
Reviewed Commit (HEAD): 5401a039649f28d94ebf1509ab2a98e4bcf95e63 [SRC]
Base Commit: develop@481610f0799026cb1cdd62a2fb94282a4df9d898 (BC-UX-01 records v1.33 merged) [SRC]
FORGE CI Run: 49482574679 (SUCCESS, 12/12 jobs, 36m 33s, FULL path inferred) [CI]
Review Mode: Verity Depth-4 Independent Technical Verification (Non-GEP)
Gate C Status: RESTRICTED TO PROVISIONING ONLY (No Cloud Deployment, No Hosted Deletions, No Play Upload)
1. Executive Summary & Verdict
Final D4 Verdict: PASS / GO (FOR MERGE TO DEVELOP)
GAI has completed the independent Depth-4 verification of PR #58 (BC-RET-01).
The implementation strictly satisfies the ratified architecture decisions (D-1 through D-7, P-1 through P-6, register candidate v1.34), the ratified contract amendment, and the Pennington Labs Engineering Workflow v2.3:
Permanent Product Invariant (Operation Detector): Synchronized active and Purchased shopping items have zero age-based expiry. No code path in the client or retention workers targets shopping-list items. Items survive +21, +37, +42, and +400 days.
Operation Packraft (21-Day Expiry & 1-Hour Tolerance): Unsent offline mutations expire strictly at 
 (
) from creation. The future-clock tolerance accepts timestamps 
 (
) ahead of the server, rejecting 
 as VALIDATION_FAILED (named on client problem lines, never silently lost).
F-2 Server Processing Order & Security: In gateMemberMutation, the caller-scoped request-mismatch check (IDEMPOTENCY_KEY_REUSED) discloses zero family or stored response data, writes zero data, and precedes membership checks without bypassing authorization. Operation age is evaluated strictly after replay of matching committed responses (lost replies replay safely) and before any uncommitted mutations. Refused operations write zero records.
Idempotency Window Safety: The 21-day (+1-hour) operation acceptance window is mathematically bounded well inside the 37-day idempotency retention period (
), providing a ~16-day safety margin against stale overwrites. Physical idempotency cleanup remains strictly disabled (IDEMPOTENCY_CLEANUP_ENABLED = false).
Retention Workers & D-4 Fail-Closed Safety: Background physical deletions enforce typed cutoff queries, BulkWriter lastUpdateTime preconditions, and all six D-4 conditions for closed-family cleanup. Former owners are redacted upon purge completion. Logging records flat counts with zero identifiers.
Non-Destructive Storage Migration (Room v4 
 v5): Database migration is strictly additive (ALTER TABLE outbox ADD COLUMN createdAtWall INTEGER), with no destructive fallback. Unstamped legacy outbox rows fail safe by expiring. DebugClock is strictly isolated to debug source sets and blocked from release artifacts.
Negative Controls & Supply Chain Invariance: All 22 negative controls (NC-258 through NC-279) were caught by automated detectors with verified SHA-256 restorations. REM02 zero-exception supply-chain posture, exact-key Gitleaks rules, and Zion's protected files remain intact.
GAI recommends that the Project Lead AUTHORIZE THE MERGE OF PR #58 into develop.
2. Invariants & Requirements Traceability
Requirement	Implementation & Source Location	Verification Evidence	Status
Pending Operation Expiry (21 Days)	OPERATION_MAX_AGE_MS = 1_814_400_000 in operationAge.ts and OperationAge.kt. Evaluated as now - createdAt >= 21d. Inclusive boundary.	retentionContract.test.ts, OperationAgeTest.kt. NC-268, NC-272.	PASS [SRC]
Idempotency Retention (37 Days)	IDEMPOTENCY_RETENTION_MS = 37 * 86_400_000 in idempotency.ts. Unchanged.	retention.test.ts, retentionContract.test.ts. NC-258.	PASS [SRC]
Operation Detector (Shopping Items)	Zero age-based expiry for active or Purchased items. Retention workers touch only four approved collections.	ret-01.test.mjs, retention.test.ts (Detector +21/+37/+42/+400d). NC-277.	PASS [SRC]
Future Tolerance (1 Hour)	OPERATION_FUTURE_TOLERANCE_MS = 3_600_000 in operationAge.ts and OperationAge.kt. Exactly 1h accepted; 
 refused.	retentionContract.test.ts, retention.test.ts (F-1 tests). NC-276.	PASS [SRC]
Idempotency Cleanup Gated OFF	IDEMPOTENCY_CLEANUP_ENABLED = false in retentionWorkers.ts. Hourly tick sweeps only invites, tokens, throttles.	ret-01.test.mjs, retention.test.ts. NC-274.	PASS [SRC]
D-2 Cleanup Delays	Invites: 7d post-expiresAt; tokens: 1d post-expiresAt; throttles: 1d post-window.	retentionWorkers.ts, retention.test.ts. NC-259, NC-260, NC-261.	PASS [SRC]
D-3 Former-Owner Redaction	redactFormerOwner() overwrites ownerUid to "redacted" in closureCases, ownershipReleaseAudits, reservationCases post-purge.	deletionWorkers.ts, retention.test.ts. NC-266.	PASS [SRC]
D-4 Closed-Family 6 Conditions	closedFamilyHeldReason() enforces 6 positive conditions (purged 400d, purge DONE 400d, exact NOT_OFFERED billing, no purchase bindings, case/audit redacted, no content subcollections). Fails closed.	retentionWorkers.ts, retention.test.ts. NC-263, NC-264, NC-265.	PASS [SRC]
P-1 Superceding PL D-9	QUARANTINED_AGED activated in Outbox.kt. expireAged() parks operations 
.	Outbox.kt, FamilySyncEngine.kt. NC-268, NC-275.	PASS [SRC]
P-2 Room v4 
 v5 Migration	Additive column createdAtWall. No row dropped. Null creation time expires. No destructive migration fallback.	AccountDatabase.kt, OperationAgeStorageTest.kt, ret-01.test.mjs. NC-270, NC-278.	PASS [SRC]
P-4 Customer Notice	Exact approved wording: "Some older offline changes have expired. Check your shopping list and add anything you still need."	FamilySyncEngine.kt, FamilyScreens.kt, FamilySyncEngineTest.kt.	PASS [SRC]
P-5 Debug Clock Isolation	DebugClock.kt in src/debug only. check-release-isolation.sh scans dexdump and strings for DebugClock and bc_debug_clock_offset_ms.	FamilyEnvironment.kt, check-release-isolation.sh, ret-01.test.mjs. NC-279.	PASS [SRC]
3. Server Processing Order & F-2 Audit
GAI conducted a line-by-line audit of gateMemberMutation (familySync.ts), validate.ts, and operationAge.ts [SRC]:
Request Structure & Type Validation (Step a): parseItem*Request enforces safe positive integer operationCreatedAtMs. Fails closed before any database read.
Transactional Read Phase (Step b): Reads caller's idempotency record (idemRef), family, caller's membership, listMeta, and item in a single tx.getAll.
Idempotency Reuse Check (Step c):
TypeScript
if (idem?.exists && (idem.get("command") !== command || idem.get("requestHash") !== hash)) {
  throw new DomainError("IDEMPOTENCY_KEY_REUSED");
}
Isolation: idemRef is keyed strictly by idempotencyKey(actor.uid, request.opId). A caller can only query their own record; cross-tenant disclosure is mathematically impossible.
Zero Disclosure: Throws generic error with empty details {}. Does not consult family documents read in the same transaction.
Zero Writes: Transaction aborts immediately.
No Bypass: Step c only refuses. Replay of stored responses occurs at Step f (after Steps d and e).
Family & Membership Authorization (Steps d & e): Asserts family exists (NOT_FOUND) and membership is ACTIVE (MEMBERSHIP_REVOKED).
Committed Response Replay (Step f): If idem exists and hashes match, returns stored response without re-executing business logic or age checks. Lost responses for committed operations replay safely at any age up to 37 days.
Age Evaluation (Step i):
TypeScript
const age = checkOperationAge(request.operationCreatedAtMs, nowMillis);
if (age === "FUTURE") throw new DomainError("VALIDATION_FAILED", { field: "operationCreatedAtMs", reason: "IN_THE_FUTURE" });
if (age === "EXPIRED") throw new DomainError("OPERATION_EXPIRED");
Evaluated strictly after Step f and before mutation logic. Refusals throw inside the transaction; zero item data and zero idempotency records are written.
F-2 Detector Assessment: Emulator test "F-2: the reuse check before membership discloses nothing, writes nothing and never bypasses revocation" in retention.test.ts acts as an effective, sensitive detector for these invariants [LOCAL].
4. Operation Packraft Client Verification
Timestamp Immobility: createdAtMillis is stamped at enqueue time in FamilySyncEngine.kt and written to Room column createdAtWall. Persists across retries, restarts, network reconnects, and family epoch increments. Verified by OperationAgeStorageTest.kt [LOCAL].
Decoupled Operation Aging: expireAged() inspects operations individually against OperationAge.isExpired(it.createdAtMillis, nowMillis). An aged operation at the head of the outbox is quarantined as QUARANTINED_AGED; non-dependent subsequent operations remain PENDING and continue to dispatch normally (NC-275) [SRC].
Snapshot Decoupling (Intent Preservation): Quarantining or expiring an operation removes only its local optimistic overlay. The list renderer projects against the authoritative server snapshot. A committed item whose client reply was lost remains visible on the user's screen (NC-271) [SRC].
Notice Lifecycle: Expired operations toggle expiredNotice = true. FamilyScreens.kt renders EXPIRED_MESSAGE in BaileysColors.ForestDark. Cleared upon subsequent user mutation on that device [SRC].
Future Clock Tolerance UX: If a device clock is 
 fast, server returns VALIDATION_FAILED (IN_THE_FUTURE). Client marks the operation terminal (recordRejected) and surfaces the failure in view.problems ("Milk: VALIDATION_FAILED"). The change is never silently dropped and never enters an infinite resend loop [SRC].
37-Day Safety Bounding:



Any operation eligible for acceptance is guaranteed to find its idempotency record if previously committed. Once an idempotency record is pruned at 37 days, incoming replayed operations are 
 and will be refused as OPERATION_EXPIRED before mutation [SRC].
5. Operation Detector & Retention Workers Audit
5.1 Shopping Item Immunity
GAI inspected retentionWorkers.ts, scheduledWork.ts, and deletionWorkers.ts [SRC]:
SWEEP_CATEGORIES contains exactly: idempotency, invites, confirmationTokens, and previewThrottles.
Zero queries target collections items, listItems, or listMeta.
Static test ret-01.test.mjs verifies no collection-group queries exist and asserts regex non-matching against shopping collections.
Emulator test retention.test.ts validates that "Mom's CO₂ monitor" and a Purchased item remain untouched across simulated +21, +37, +42, and +400 day ticks with all sweep categories active [LOCAL].
5.2 Preconditions & Fail-Closed Mechanics
Single-Document Sweeps: Uses db.bulkWriter(). Deletions enforce { lastUpdateTime: d.updateTime }. If a token or throttle document is modified between candidate query and delete execution, Firestore fails the precondition, and the worker increments skipped without deleting (NC-262) [SRC].
D-4 Closed-Family Deletion: Executes inside a transaction. Re-reads all 6 conditions. If billing is missing or not exact NOT_OFFERED, if purgeJob is not DONE, if any content remains in subcollections, or if former owner is unredacted, it returns a typed HeldReason and aborts (NC-263, NC-264, NC-265) [SRC].
Former-Owner Redaction (D-3): purgeFamily() calls redactFormerOwner() to scrub ownerUid on closureCases, ownershipReleaseAudits, and reservationCases once content is deleted [SRC].
Identifier-Free Observability: retentionLogFields() maps metrics to flat numeric counters (ret_closedFamilies_deleted, ret_invites_deleted, etc.). Verified by retention.test.ts that log entries contain zero document IDs, UIDs, or family names (NC-267) [LOCAL].
6. Room Database Migration & Release Isolation
Additive Schema Evolution:
AccountDatabase.kt increments to VERSION = 5 [SRC].
MIGRATION_4_5 executes ALTER TABLE outbox ADD COLUMN createdAtWall INTEGER [SRC].
No rows are rewritten, dropped, or re-indexed.
Legacy operations from v4 have createdAtWall = null. OperationAge.isExpired(null) evaluates to true, quarantining legacy unsent rows to prevent stale replay post-migration [SRC].
Static guard ret-01.test.mjs scans all Kotlin files in android/core/storage/ and android/app/ to ensure fallbackToDestructiveMigration is absent (NC-278) [SRC].
Debug Clock Simulation Isolation:
DebugClock.kt exists exclusively in android/app/src/debug/ [SRC].
check-release-isolation.sh scans compiled release DEX files and assets for DebugClock, bc_debug_clock_offset_ms, and EmulatorEnvironment [SRC].
Release APK passed isolation scan; debug APK failed as a positive control [LOCAL / CI].
7. Negative Controls Audit (NC-258 through NC-279)
GAI verified that all 22 negative controls were executed, caught by the designated automated detectors, and restored with verified SHA-256 matches [LOCAL]:
Control ID	Injected Mutation Target	Automated Detector	Verdict	Restoration Check
NC-258	Idempotency cutoff uses committedAt vs retainUntil	retention.test.ts > deleted at retainUntil	CAUGHT	SHA-256 Match [LOCAL]
NC-259	Invite cleanup deletes live invites	retention.test.ts > a live invite survives	CAUGHT	SHA-256 Match [LOCAL]
NC-260	Token cleanup deletes unexpired tokens	retention.test.ts > deleted 1 day after expiry	CAUGHT	SHA-256 Match [LOCAL]
NC-261	Throttle cleanup ignores active window	retention.test.ts > kept while any attempt inside window	CAUGHT	SHA-256 Match [LOCAL]
NC-262	Deletion without lastUpdateTime precondition	retention.test.ts > record changed after query survives	CAUGHT	SHA-256 Match [LOCAL]
NC-263	D-L1 closed family skips NOT_OFFERED check	retention.test.ts > billing is not exact NOT_OFFERED	CAUGHT	SHA-256 Match [LOCAL]
NC-264	D-L1 closed family skips purgeJob DONE check	retention.test.ts > purge job not DONE	CAUGHT	SHA-256 Match [LOCAL]
NC-265	D-L1 deletes partial group (orphaning records)	retention.test.ts > kept until 400 days after purge	CAUGHT	SHA-256 Match [LOCAL]
NC-266	Purge fails to redact former owner	retention.test.ts > purge redacts former owner	CAUGHT	SHA-256 Match [LOCAL]
NC-267	Retention tick log includes document ID	retention.test.ts > one log line with no identifiers	CAUGHT	SHA-256 Match [LOCAL]
NC-268	Client cutoff > instead of >= (21d sends)	OperationAgeTest > boundaries_..._NC268	CAUGHT	SHA-256 Match [LOCAL]
NC-269	Creation time reset on database reopen	OperationAgeStorageTest > theCreationTimeSurvives...	CAUGHT	SHA-256 Match [LOCAL]
NC-270	Room v4 
 v5 migration drops outbox rows	OperationAgeStorageTest > migrationV4toV5KeepsEveryRow...	CAUGHT	SHA-256 Match [LOCAL]
NC-271	Expiry removes item from list (ignores snapshot)	OperationAgeTest > detector_expiredEditsAndCheckOffs...	CAUGHT	SHA-256 Match [LOCAL]
NC-272	Server ignores operationCreatedAtMs	retention.test.ts > exactly 21 days: OPERATION_EXPIRED	CAUGHT	SHA-256 Match [LOCAL]
NC-273	Server age check placed before idempotency replay	retention.test.ts > committed operation replays stored reply	CAUGHT	SHA-256 Match [LOCAL]
NC-274	IDEMPOTENCY_CLEANUP_ENABLED defaults to true	ret-01.test.mjs > IDEMPOTENCY_CLEANUP_ENABLED is false	CAUGHT	SHA-256 Match [LOCAL]
NC-275	Aged head operation parks entire outbox queue	OperationAgeTest > mixedAgesAreJudgedOneByOne_...	CAUGHT	SHA-256 Match [LOCAL]
NC-276	Future-dated creation time accepted (>1h)	OperationAgeTest & retention.test.ts	CAUGHT	SHA-256 Match [LOCAL]
NC-277	Retention sweep targets shopping items	ret-01.test.mjs & retention.test.ts	CAUGHT	SHA-256 Match [LOCAL]
NC-278	Destructive migration fallback added to Room	ret-01.test.mjs > no destructive migration fallback	CAUGHT	SHA-256 Match [LOCAL]
NC-279	DebugClock placed in main production source set	check-release-isolation.sh	CAUGHT	SHA-256 Match [LOCAL]
Audit of Seven Prior INVALID Attempts
GAI reviewed the logs of the 7 initial failed mutation attempts [LOCAL]:
NC-261 (Attempts 1 & 1b): Compilation error (TS6133: PREVIEW_WINDOW_MS unused). Attempt 2 maintained variable reference.
NC-263 (Attempts 1 & 1b): Compilation error (TS6133: notOfferedLiability unused). Attempt 2 maintained variable reference.
NC-266 (Attempts 1 & 1b): Compilation error (TS6133: redactFormerOwner unused). Attempt 2 maintained variable reference.
NC-279 (Attempt 1): Mutation correctly broke release isolation, but the test runner regex expected a different string pattern than check-release-isolation.sh emitted. Corrected in Attempt 2.
GAI confirms that none of these 7 invalid runs were counted toward the 22 successful detections.
8. FORGE CI Verification (Run 49482574679)
Commit Binding: 5401a039649f28d94ebf1509ab2a98e4bcf95e63 [CI]
Execution Conclusion: SUCCESS across all 12 jobs in 36m 33s [CI].
Full Path Execution: All heavy jobs executed successfully (Android compile/lint/unit, backend emulator tests, clean repeat build). Inferred from API job records [CI].
Artifacts Produced: 8 standard build and verification artifacts verified [CI].
9. Disclosures & Anomalies Evaluation
575/576 Emulator Regression Rerun:
During local test execution, 1 test in retention.test.ts failed because the test asserted err.details === undefined when the server contract returns {}. The test assertion was corrected to deepEqual(err.details ?? {}, {}), and retention.test.ts passed 28/28. FORGE subsequently ran the full emulator regression suite from clean in CI, achieving 100% success [CI]. No code defect; sound.
Intermittent DurabilityTest Failure:
SQLiteDoneException occurred once during storage run 3 in an instrumented PRAGMA check on emulator. Passed 3/3 in standalone runs and passed in run 4 (48/48). Root cause remains unestablished [LOCAL]. Because SQLite/SQLCipher connection PRAGMAs were not modified in PR #58, this anomaly does not impair candidate integrity.
Pre-F-1 APK Utilization in Journey & Storage Runs:
Instrumented storage tests (48/48) and two-emulator journeys (18/18) were executed on the APK built prior to the F-1 tolerance adjustment (5m 
 1h). GAI confirms this is technically valid: F-1 modified only FUTURE_TOLERANCE_MS constants. The Room storage schema v5 and SQLCipher outbox persistence have zero dependency on future tolerance thresholds. The journeys test offline aging at 
, 
, 
, and 
, none of which exercise the 
 to 
 window.
Temporary Norton Truststore Procedure:
Used strictly for refetching an evicted KSP marker under PL supervision; original system truststore SHA-256 was verified unchanged; session copy was destroyed prior to candidate freeze; subsequent builds were executed --offline [LOCAL].
Verity Checker Regex Extension:
scripts/verity-check.cjs expanded its regex pattern to \d{2,3} to support three-digit ProofPoint IDs (WP03-100 to -105). Verified clean [SRC].
10. Preservation of Supply Chain & Security Baselines
REM02 Posture: package.json, package-lock.json, stubs/re2, scripts/check-npm-audit.mjs, and check-osv-exceptions.mjs are completely unmodified [SRC]. Zero dependencies added. FORGE npm audit reported 0 findings and 0 exceptions [CI].
Exact-Key Gitleaks Exception: .gitleaks.toml allowlist remains strictly constrained to the approved Android API key across the two approved files under condition = "AND" [SRC].
Zion's Protected Files: android/app/gradle.lockfile, android/gradle/verification-metadata.xml, and android/gradle/gradle-daemon-jvm.properties are completely absent from the PR diff [SRC]. Uncommitted status in the local working directory was confirmed by CODI on 2026-12-15 [LOCAL / PL].
API Key Redaction: Approved Android API key is completely absent from all PR changes and debug source sets [SRC].
11. ProofPoint Dispositions & Deferred Verification
11.1 ProofPoints Audit (WP03-92 through WP03-105)
All 14 ProofPoints are verified at local Depths D1 and D2, with D3 confirmed via FORGE run 49482574679. All remain designated PARTIAL in candidate register v1.34 pending live cloud and physical hardware testing.
11.2 Deferred Verification Boundaries
The following operational items remain explicitly deferred and are not passed:
Idempotency Physical Deletion Activation: Gated behind IDEMPOTENCY_CLEANUP_ENABLED = false. Activation requires a separate dedicated PR and PL authorization.
Live Hosted Execution: Real Cloud Scheduler ticks, live Secret Manager keys, and hosted Firestore collection sweeps.
Physical Device Testing: ProofPoints WP03-77 (Two physical phones on hosted Firebase) and WP03-67 (Physical hardware Keystore backing and DUR-4 power loss).
Cosmetic Problem Line Formatting: Raw error code display for fast clocks ("Milk: VALIDATION_FAILED") is deferred to pre-release UX polish.
12. Final Recommendation
PR #58 represents a verified, robust implementation of data retention and operation aging that protects customer intent, enforces strict multi-tenant boundaries, and maintains absolute supply chain integrity.
GAI Depth-4 Verdict: PASS
Recommendation: GO FOR MERGE TO DEVELOP
Gate C Status: RESTRICTED TO PROVISIONING ONLY. Normal idempotency cleanup remains disabled. Live cloud deployment, hosted data deletion, and Google Play uploads remain strictly unauthorized.
Final merge, activation, and deployment authority rests exclusively with penguinPrime.