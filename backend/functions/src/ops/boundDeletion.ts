/**
 * WP-D bound operator deletion (R5 §5; CM-DES-08; CM-WPD-FINAL-01), for scripts/ops/delete-account.mjs:
 *
 *   delete-account.mjs --project <id> --correlation <correlation file>     (email prompted twice)
 *
 * Runs exactly the in-app account.delete handler, bound to the inspected subject and scope:
 *  B-1 before the handler: destructive runtime identity (hosted), restricted storage, a valid and
 *      fresh correlation (MAX_INSPECT_AGE), its subject lock, no earlier intent or execution, the
 *      email prompted twice, and the uid it resolves equal to the correlation's subject;
 *  B-2 inside the revocation transaction: the operator-only binding compares the scope's instance
 *      identity and refuses (SCOPE_CHANGED) before any write;
 *  then a local receipt and a read-only server readback.
 *
 * Remote-write certainty (CM-WPD-FINAL-01): `remoteWrites` is OCCURRED only when this run's
 * revocation transaction is known to have committed; NONE only for refusals established before any
 * remote write; UNKNOWN otherwise (including pre-existing records, where the handler's cleanup may or
 * may not have changed anything, and any ambiguous failure). An UNKNOWN is never resolved to NONE by
 * the tool, and a correlation that recorded an intent can never run the destructive step again.
 * Local intent, receipt and readback writes are file writes only; they never imply a remote write.
 */
import { randomUUID } from "node:crypto";
import { selectBillingProvider } from "../billing/selectProvider.js";
import type { BillingProvider } from "../billing/provider.js";
import { ScopeChangedError, accountDeleteHandler } from "../commands/accountDelete.js";
import type { RevocationOutcome } from "../commands/accountDelete.js";
import { DomainError } from "../contract/errors.js";
import type { Clock } from "../domain/clock.js";
import { systemClock } from "../domain/clock.js";
import { firebaseAuthPort } from "../persistence/accountDeletion.js";
import { isoOf } from "./accountStatus.js";
import { MAX_INSPECT_AGE_MS } from "./correlationStore.js";
import type { Correlation, Execution, ServerObservedScope } from "./correlationStore.js";
import { DESTRUCTIVE_REQUIRED } from "./identityCheck.js";
import { CliExit, correlationIdFromPath, errorCode, mapCorrelationError, openSession, parseArgs, promptEmail, readOnly, toolCheckout } from "./statusCli.js";
import type { CliIo, Session } from "./statusCli.js";

/** Test seams only (emulator suites); the wrapper never passes any (FORGE structural test). */
export interface BoundDeletionTestSeams {
  readonly clock?: Clock;
  readonly provider?: BillingProvider;
  readonly afterLiabilityCheck?: () => Promise<void>;
  readonly revocationAttemptHook?: (attempt: number) => Promise<void>;
  readonly failAfterCommit?: boolean;
  readonly failReceipt?: boolean;
  readonly failReadback?: boolean;
  readonly failIntent?: boolean;
}

type Revocation = Execution["revocation"];

export async function runBoundDeletion(args: readonly string[], io: CliIo, seams: BoundDeletionTestSeams = {}): Promise<number> {
  const head = { tool: "delete-account" };
  try {
    return await boundDeletion(args, io, seams, head);
  } catch (err) {
    if (err instanceof CliExit) {
      io.out(JSON.stringify({ ...head, result: err.result, remoteWrites: "NONE", ...err.extra }));
      return err.exitCode;
    }
    io.out(JSON.stringify({ ...head, result: "ERROR", reason: errorCode(err), remoteWrites: "UNKNOWN" }));
    return 10; // unexpected failure outside the classified paths: never claim NONE
  }
}

async function boundDeletion(args: readonly string[], io: CliIo, seams: BoundDeletionTestSeams, head: Record<string, unknown>): Promise<number> {
  const a = parseArgs(["delete", ...args], "delete", ["--project", "--correlation"]);
  const s: Session = await openSession(a["--project"] ?? "", "DESTRUCTIVE", io, { required: DESTRUCTIVE_REQUIRED });
  const correlationId = correlationIdFromPath(s, a["--correlation"] ?? "", io);
  let corr: Correlation;
  try {
    corr = s.store.read(correlationId, s.projectId);
    s.store.assertSubjectLock(corr.subject.recordId, correlationId);
  } catch (err) {
    mapCorrelationError(err, true);
  }
  const clock = seams.clock ?? systemClock;
  const now = clock.nowMillis();
  // Replay first, then staleness (R5 §4.5)
  if (corr.execution !== null) throw new CliExit(2, "ALREADY_EXECUTED");
  if (corr.executionIntent !== null) throw new CliExit(2, corr.executionIntent.resolution === null ? "INTENT_UNRESOLVED" : "CORRELATION_SPENT");
  if (now - Date.parse(corr.capturedAt) > MAX_INSPECT_AGE_MS) throw new CliExit(2, "CORRELATION_STALE");
  // B-1: the email, twice, and the uid it resolves
  const email = await promptEmail(io, "Account email: ");
  const confirm = await promptEmail(io, "Repeat the email: ");
  if (confirm !== email) throw new CliExit(2, "EMAIL_CONFIRMATION_MISMATCH");
  let user;
  try {
    user = await s.auth.getUserByEmail(email);
  } catch (err) {
    if ((err as { code?: unknown })?.code === "auth/user-not-found") throw new CliExit(3, "NO_ACCOUNT");
    throw new CliExit(1, errorCode(err));
  }
  if (user.uid !== corr.subject.uid) throw new CliExit(2, "UID_MISMATCH");
  // Write-ahead intent (local). If it cannot be persisted, nothing executes.
  const nonce = randomUUID();
  const checkout = toolCheckout(io.repoRoot);
  try {
    if (seams.failIntent) throw new Error("injected");
    corr = s.store.update(corr, (c) => ({ ...c, executionIntent: { at: isoOf(now), writer: "delete-account", toolCommit: checkout.commit ?? "UNCLEAN", nonce, resolution: null } }));
  } catch {
    throw new CliExit(1, "INTENT_NOT_PERSISTED");
  }
  // The handler, bound in its revocation transaction
  let outcome: RevocationOutcome | null = null;
  const provider = seams.provider ?? selectBillingProvider(s.hosted ? { GCLOUD_PROJECT: s.projectId } : { FUNCTIONS_EMULATOR: "true", GCLOUD_PROJECT: s.projectId }, s.db);
  const handler = accountDeleteHandler({
    db: s.db,
    clock,
    provider,
    auth: firebaseAuthPort(s.auth),
    operatorBinding: { expectedScope: corr.scope, onOutcome: (o) => (outcome = o) },
    ...(seams.afterLiabilityCheck ? { afterLiabilityCheck: seams.afterLiabilityCheck } : {}),
    ...(seams.revocationAttemptHook ? { revocationAttemptHook: seams.revocationAttemptHook } : {}),
  });
  let processing: Execution["processing"] = null;
  let failure: string | null = null;
  try {
    const res = await handler({ uid: user.uid, emailVerified: user.emailVerified, authTimeSeconds: Math.floor(now / 1000) }, { apiVersion: "v0.4", opId: randomUUID() });
    if (seams.failAfterCommit) throw Object.assign(new Error("injected"), { code: "INJECTED_AFTER_HANDLER" });
    processing = res.data.deletion;
  } catch (err) {
    if (outcome === null && (err instanceof ScopeChangedError || err instanceof DomainError)) {
      // Thrown inside a revocation attempt before commit (or before it): no remote write (established).
      const code = err instanceof ScopeChangedError ? "SCOPE_CHANGED" : err.code;
      try {
        corr = s.store.update(corr, (c) => ({ ...c, executionIntent: { ...c.executionIntent!, resolution: { at: isoOf(clock.nowMillis()), remoteWrites: "NONE", code } } }));
      } catch {
        /* the intent stays unresolved (INTENT_UNRESOLVED): safe, never permits a retry */
      }
      throw new CliExit(err instanceof ScopeChangedError ? 2 : 1, code);
    }
    failure = errorCode(err);
  }
  const o = outcome as RevocationOutcome | null;
  const revocation: Revocation = o === null ? "UNDETERMINED" : o.path === "COMMITTED" ? "REVOKED" : o.path === "PRE_READ" || o.attempt === 1 ? "PREEXISTING" : "UNDETERMINED";
  const remoteWrites: Execution["remoteWrites"] = o?.path === "COMMITTED" ? "OCCURRED" : "UNKNOWN";
  const execution: Execution = { at: isoOf(clock.nowMillis()), nonce, revocation, processing, remoteWrites, failure, recordId: corr.subject.recordId };
  const printed = { correlationId, record: corr.subject.recordId, revocation, processing, remoteWrites };
  // Local receipt
  try {
    if (seams.failReceipt) throw new Error("injected");
    corr = s.store.update(corr, (c) => ({ ...c, execution }));
  } catch {
    io.out(JSON.stringify({ ...head, result: "RECEIPT_NOT_PERSISTED", ...printed }));
    return 8;
  }
  // Read-only server readback (server evidence, independent of the receipt)
  try {
    if (seams.failReadback) throw Object.assign(new Error("injected"), { code: "INJECTED_READBACK" });
    const rb = await readOnly(s.db, async (port) => {
      const doc = await port.doc(`accountDeletions/${corr.subject.recordId}`, null, ["state", "requestedAt", "familyIds", "ownedFamilyId", "schemaVersion"]);
      return { doc, readTime: port.readTimeMillis() };
    });
    const state = rb.doc.exists ? rb.doc.get("state") : "ABSENT";
    const reqRaw = rb.doc.exists ? rb.doc.get("requestedAt") : null;
    const requestedAt = reqRaw && typeof (reqRaw as { toMillis?: unknown }).toMillis === "function" ? isoOf((reqRaw as { toMillis(): number }).toMillis()) : null;
    const recordState = state === "PENDING" || state === "FAILED_REVIEW" || state === "COMPLETED" ? state : "ABSENT";
    const observedAt = isoOf(rb.readTime);
    const expansion: ServerObservedScope | null =
      (recordState === "PENDING" || recordState === "FAILED_REVIEW") && requestedAt !== null
        ? {
            observedAt,
            source: "delete-readback",
            recordRequestedAt: requestedAt,
            recordState,
            familyIds: Array.isArray(rb.doc.get("familyIds")) ? (rb.doc.get("familyIds") as unknown[]).filter((x): x is string => typeof x === "string") : [],
            ownedFamilyId: typeof rb.doc.get("ownedFamilyId") === "string" ? (rb.doc.get("ownedFamilyId") as string) : null,
          }
        : null;
    corr = s.store.update(corr, (c) => ({
      ...c,
      scope: { ...c.scope, serverObserved: expansion ? [...c.scope.serverObserved, expansion] : c.scope.serverObserved },
      observations: [...c.observations, { source: "delete-readback", observedAt, recordState, recordRequestedAt: requestedAt, classification: null, readinessAttestation: null }],
    }));
  } catch {
    io.out(JSON.stringify({ ...head, result: remoteWrites === "OCCURRED" ? "FAILED_AFTER_COMMIT" : "EXECUTION_AMBIGUOUS", failure: "READBACK_FAILED", ...printed }));
    return remoteWrites === "OCCURRED" ? 9 : 10;
  }
  if (failure !== null) {
    io.out(JSON.stringify({ ...head, result: remoteWrites === "OCCURRED" ? "FAILED_AFTER_COMMIT" : "EXECUTION_AMBIGUOUS", failure, ...printed }));
    return remoteWrites === "OCCURRED" ? 9 : 10;
  }
  if (revocation === "UNDETERMINED") {
    io.out(JSON.stringify({ ...head, result: "EXECUTION_AMBIGUOUS", ...printed }));
    return 10;
  }
  io.out(JSON.stringify({ ...head, result: revocation === "REVOKED" ? "EXECUTED" : "PREEXISTING_DELETION_OBSERVED", ...printed }));
  return 0;
}
