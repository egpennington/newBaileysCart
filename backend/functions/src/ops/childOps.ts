/**
 * WP-A Slice 5 (spec r9 §13.4; CM-WPA-SLICE5-IMPL-01): the minimum operator tools for the whole-family beta,
 * on the WP-D operator pattern (statusCli.ts): approved project, hosted runtime identity (impersonated service
 * account, never a person's own or key-file credentials), the PL-selected restricted storage root with its
 * ACL/EFS checks, prompted emails (never on argv, never printed), sanitized output (codes and opaque
 * references only), and exit codes.
 *
 *   record-consent.mjs     --project <id> --consent <consent ref> --method <method> --evidence <evidence ref>
 *   record-consent.mjs     reconcile --project <id> --operation <operation file>
 *   child-export.mjs       --project <id> --request <request ref> --evidence <evidence ref> --out <restricted root>
 *                          (the guardian's and then the child's account email are prompted)
 *   adulthood-support.mjs  list      --project <id>
 *   adulthood-support.mjs  resolve   --project <id> --decision RELEASE|DECLINE --evidence <evidence ref>
 *                          (the young adult's account email is prompted twice)
 *   adulthood-support.mjs  reconcile --project <id> --operation <operation file>
 *
 * T-1 record-consent: records verified parental consent through the existing core (recordConsentGrant). The
 *   operator first stores the evidence (the signed form) in the restricted root as `<ref>.bc-evidence`; only
 *   its opaque reference reaches Firestore. Refused before any SDK call unless the method is enabled: in
 *   production no method is (NO_CONSENT_METHODS), so the tool always refuses (L-1, L-3, L-6).
 * T-2 child-export (CM-S5-02): answers only a request the guardian made in the app (children.requestSupportExport:
 *   verified email, recent sign-in, current guardian of that child), quoted from the account's email address and
 *   stored as evidence. The tool requires the request on the guardian's account, unexpired, naming this child,
 *   checks guardian authority again in the export transaction, and answers each request once. Exactly the
 *   in-app export (buildChildExport), read-only identity, written only as a protected file in the restricted
 *   root. Refused unless PARENTAL_EXPORT_SUPPORT_ENABLED (L-10): off. Delivery to the guardian stays an L-10 step.
 * T-3 adulthood-support: lists the SUPPORT_REVIEW queue (counts and hashed references) and resolves one
 *   request with the operator's own verification record (resolveAdulthoodSupport). A self-declared date of
 *   birth or an elapsed waiting period is never accepted as verification: RELEASE needs the evidence file.
 *   Refused unless ADULTHOOD_SELF_RELEASE_ENABLED (L-11): off.
 *
 * Operation journal (CM-S5-01; the WP-D intent and readback pattern of boundDeletion.ts): before any remote
 * write, T-1 and T-3 take a subject lock (`<subject>.childops.lock`, exclusive create) and write the operation's
 * intent (`<operationId>.bc-childops.json`, exclusive create, protected, resolution null). The remote write
 * carries the operationId. Afterwards the tool reads the document back. CM-S5-03: the journal is resolved, and the
 * lock released, only when the outcome is conclusive: OCCURRED (the readback shows this operation's id) or NONE
 * (the write's transaction returned an outcome that changes nothing, or `reconcile` finds the subject still in
 * its pre-write state after SETTLE_MS, when no write of this run can still commit). An inconclusive run
 * (ERROR, READBACK_MISMATCH: the readback did not show the write) appends an observation and keeps the
 * journal unresolved and the lock held: a new run on the subject is refused SUBJECT_BUSY, so no further remote
 * write happens until `reconcile` (read-only in Firestore, append-only in the journal) establishes the outcome.
 * If even the observation cannot be persisted (or the run is interrupted), the intent and the lock stay.
 * A resolved journal is never rewritten: a later reconcile appends an observation.
 * Test seams (clock, consent policy, features, afterRemote) are never passed by the wrappers (FORGE structural test).
 */
import { createHash, randomUUID } from "node:crypto";
import * as nodeFs from "node:fs";
import path from "node:path";
import { SUPPORT_REQUEST_FIELD, buildChildExport } from "../commands/childAccess.js";
import { EVIDENCE_REF, featuresOf, resolveAdulthoodSupport } from "../commands/childLifecycle.js";
import type { SupportDecision } from "../commands/childLifecycle.js";
import { DomainError } from "../contract/errors.js";
import type { Clock } from "../domain/clock.js";
import { systemClock } from "../domain/clock.js";
import { CONSENT_METHODS, IMMEDIATE_METHODS, NO_CONSENT_METHODS, firebaseServerAuthPort } from "../persistence/childRecords.js";
import type { ChildFeatures, ConsentMethod, ConsentPolicy } from "../persistence/childRecords.js";
import { deletionRecordId } from "../persistence/deletionIds.js";
import { paths } from "../persistence/paths.js";
import { isoOf } from "./accountStatus.js";
import { canonicalJson } from "./correlationStore.js";
import { REMEDIATION_REQUIRED } from "./identityCheck.js";
import { recordConsentGrant } from "./recordConsent.js";
import { CliExit, errorCode, openSession, parseArgs, promptEmail, toolCheckout } from "./statusCli.js";
import type { CliIo, Session } from "./statusCli.js";
import { assertProtected, assertSafePath } from "./storageChecks.js";

/** Test seams only (emulator suites). */
export interface ChildOpsSeams {
  readonly clock?: Clock;
  /** Omitted = NO_CONSENT_METHODS (production). */
  readonly consent?: ConsentPolicy;
  /** Omitted = PRODUCTION_CHILD_FEATURES. */
  readonly features?: ChildFeatures;
  /** Runs after the remote write and before the resolution is persisted (interruption tests). */
  readonly afterRemote?: () => void | Promise<void>;
}

export const EVIDENCE_SUFFIX = ".bc-evidence";
export const OPERATION_SUFFIX = ".bc-childops.json";
export const LOCK_SUFFIX = ".childops.lock";
export const EXPORT_SUFFIX = ".bc-child-export.json";
export const FULFILLED_SUFFIX = ".bc-export-request.lock";
const CONSENT_REF = /^[A-Za-z0-9]{20}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
type RemoteWrites = "NONE" | "OCCURRED" | "NOT_OBSERVED";
type Readback = "CONFIRMED" | "NOT_OBSERVED" | "NOT_APPLICABLE";
/**
 * CM-S5-03: how long after the intent a missing write counts as conclusively absent. Longer than any write of the
 * run can still commit (a Firestore transaction lives at most 270 s; the Admin SDK makes at most 5 attempts).
 */
export const SETTLE_MS = 3_600_000;

/** The operator's evidence file: an opaque reference to a protected file in the restricted root. */
function requireEvidence(s: Session, io: CliIo, ref: string): void {
  if (!EVIDENCE_REF.test(ref)) throw new CliExit(2, "EVIDENCE_REF_INVALID");
  const p = path.join(s.policy.root, `${ref}${EVIDENCE_SUFFIX}`);
  try {
    assertSafePath(p, s.policy, io.storageEnv);
  } catch {
    throw new CliExit(2, "STORAGE_REFUSED");
  }
  if (!io.storageEnv.exists(p)) throw new CliExit(2, "EVIDENCE_MISSING");
  try {
    assertProtected(p, s.policy, io.storageEnv);
  } catch {
    throw new CliExit(2, "STORAGE_REFUSED");
  }
}

const checksum = (body: Record<string, unknown>) => createHash("sha256").update(canonicalJson(body)).digest("hex");

/** Exclusive create of a protected file in the restricted root; returns its name. */
function writeProtected(s: Session, io: CliIo, name: string, body: Record<string, unknown>): string {
  const p = path.join(s.policy.root, name);
  assertSafePath(p, s.policy, io.storageEnv);
  const sealed = { ...body, contentChecksum: checksum(body) };
  const fd = nodeFs.openSync(p, "wx");
  try {
    nodeFs.writeSync(fd, JSON.stringify(sealed, null, 2));
  } finally {
    nodeFs.closeSync(fd);
  }
  assertProtected(p, s.policy, io.storageEnv);
  return name;
}

// ---------------------------------------------------------------------------------------------
// Operation journal (CM-S5-01)
// ---------------------------------------------------------------------------------------------

interface Resolution {
  readonly at: string;
  readonly by: "RUN" | "RECONCILE";
  readonly outcome: string;
  readonly remoteWrites: RemoteWrites;
  readonly readback: Readback;
  /** CM-S5-03: what established the outcome. */
  readonly basis: "READBACK" | "NO_WRITE_OUTCOME" | "SETTLED_ABSENCE";
}
interface Observation {
  readonly at: string;
  readonly by: "RUN" | "RECONCILE";
  readonly outcome: string;
  readonly readback: Readback;
}
interface Operation {
  readonly format: "bc-childops-operation";
  readonly version: 3;
  readonly operationId: string;
  readonly projectId: string;
  readonly tool: "record-consent" | "adulthood-support";
  readonly action: string;
  /** The lock key and the printed reference: the consent reference, or the hashed account record id. */
  readonly subject: string;
  /** T-3 only, kept in the restricted root (as the WP-D correlation keeps the uid), for the readback. */
  readonly subjectUid: string | null;
  readonly evidenceRef: string;
  readonly toolCommit: string;
  readonly intentAt: string;
  readonly resolution: Resolution | null;
  readonly observations: readonly Observation[];
}

const lockPath = (s: Session, subject: string) => path.join(s.policy.root, `${subject}${LOCK_SUFFIX}`);
const operationPath = (s: Session, operationId: string) => path.join(s.policy.root, `${operationId}${OPERATION_SUFFIX}`);

/** Subject lock, then the intent; both before any remote write. Refuses with nothing written remotely. */
function beginOperation(s: Session, io: CliIo, clock: Clock, fields: Pick<Operation, "tool" | "action" | "subject" | "subjectUid" | "evidenceRef">): Operation {
  const operationId = randomUUID();
  const lock = lockPath(s, fields.subject);
  let fd: number;
  try {
    assertSafePath(lock, s.policy, io.storageEnv);
    fd = nodeFs.openSync(lock, "wx");
  } catch (err) {
    if ((err as { code?: string }).code === "EEXIST") throw new CliExit(2, "SUBJECT_BUSY", { reason: "AN_UNRESOLVED_OPERATION_EXISTS" });
    throw new CliExit(2, "INTENT_NOT_PERSISTED");
  }
  try {
    nodeFs.writeSync(fd, JSON.stringify({ operationId }));
  } finally {
    nodeFs.closeSync(fd);
  }
  const op: Operation = {
    format: "bc-childops-operation",
    version: 3,
    operationId,
    projectId: s.projectId,
    ...fields,
    toolCommit: toolCheckout(io.repoRoot).commit ?? "UNCLEAN",
    intentAt: isoOf(clock.nowMillis()),
    resolution: null,
    observations: [],
  };
  try {
    assertProtected(lock, s.policy, io.storageEnv);
    writeProtected(s, io, `${operationId}${OPERATION_SUFFIX}`, op as unknown as Record<string, unknown>);
  } catch {
    try {
      nodeFs.unlinkSync(lock); // this run's own lock; no remote write has happened
    } catch {
      /* left for the operator; a later run reports SUBJECT_BUSY */
    }
    throw new CliExit(2, "INTENT_NOT_PERSISTED");
  }
  return op;
}

function readOperation(s: Session, io: CliIo, file: string): Operation {
  const p = path.resolve(file);
  const stem = path.basename(p).slice(0, -OPERATION_SUFFIX.length);
  if (!p.endsWith(OPERATION_SUFFIX) || !UUID.test(stem) || path.dirname(p).toLowerCase() !== path.resolve(s.policy.root).toLowerCase()) throw new CliExit(2, "OPERATION_INVALID");
  let raw: Record<string, unknown>;
  try {
    assertSafePath(p, s.policy, io.storageEnv);
    assertProtected(p, s.policy, io.storageEnv);
    raw = JSON.parse(nodeFs.readFileSync(p, "utf8")) as Record<string, unknown>;
  } catch {
    throw new CliExit(2, "OPERATION_INVALID");
  }
  const { contentChecksum, ...rest } = raw;
  if (contentChecksum !== checksum(rest) || rest["format"] !== "bc-childops-operation" || rest["operationId"] !== stem) throw new CliExit(2, "OPERATION_INVALID");
  if (rest["projectId"] !== s.projectId) throw new CliExit(2, "PROJECT_MISMATCH");
  return rest as unknown as Operation;
}

/** Atomic replace (temporary file, protect, rename); append-only: the intent never changes. */
function replaceOperation(s: Session, io: CliIo, prev: Operation, next: Operation): void {
  const strip = (o: Operation) => canonicalJson({ ...o, resolution: null, observations: [] });
  if (strip(prev) !== strip(next) || (prev.resolution !== null && canonicalJson(prev.resolution) !== canonicalJson(next.resolution))) throw new Error("operation journal is append-only");
  if (!prev.observations.every((o, i) => canonicalJson(o) === canonicalJson(next.observations[i]))) throw new Error("operation journal is append-only");
  const target = operationPath(s, prev.operationId);
  const tmp = path.join(s.policy.root, `${prev.operationId}.tmp-${randomUUID()}`);
  const body = next as unknown as Record<string, unknown>;
  const fd = nodeFs.openSync(tmp, "wx");
  try {
    nodeFs.writeSync(fd, JSON.stringify({ ...body, contentChecksum: checksum(body) }, null, 2));
  } finally {
    nodeFs.closeSync(fd);
  }
  try {
    assertProtected(tmp, s.policy, io.storageEnv);
    for (let i = 0; ; i++) {
      try {
        nodeFs.renameSync(tmp, target);
        break;
      } catch (err) {
        if ((err as { code?: string }).code !== "EPERM" || i >= 5) throw err;
      }
    }
  } catch (err) {
    try {
      nodeFs.unlinkSync(tmp);
    } catch {
      /* nothing to clean */
    }
    throw err;
  }
  assertProtected(target, s.policy, io.storageEnv);
}

/** Releases the subject lock only if it names this operation. */
function releaseLock(s: Session, op: Operation): void {
  const p = lockPath(s, op.subject);
  try {
    if ((JSON.parse(nodeFs.readFileSync(p, "utf8")) as { operationId?: unknown }).operationId === op.operationId) nodeFs.unlinkSync(p);
  } catch {
    /* no lock, or another operation's: never removed */
  }
}

/**
 * Reads back whether this operation's own write is in Firestore (read-only transaction). `pristine`: the subject is
 * still exactly in the state the write requires, without this operation's id, so the write did not land.
 */
async function readBack(s: Session, op: Operation): Promise<{ readback: Readback; outcome: string | null; pristine: boolean }> {
  if (op.tool === "record-consent") {
    const d = await s.db.runTransaction((tx) => tx.get(s.db.doc(paths.consent(op.subject))), { readOnly: true });
    if (!d.exists || d.get("operationId") !== op.operationId) return { readback: "NOT_OBSERVED", outcome: null, pristine: d.exists && d.get("state") === "PENDING_VERIFICATION" };
    return { readback: "CONFIRMED", outcome: d.get("state") === "EXPIRED" ? "EXPIRED" : "GRANTED", pristine: false };
  }
  const d = await s.db.runTransaction((tx) => tx.get(s.db.doc(paths.user(op.subjectUid ?? ""))), { readOnly: true });
  if (!d.exists) return { readback: "NOT_OBSERVED", outcome: null, pristine: false };
  if (d.get("adulthoodOperationId") === op.operationId) return { readback: "CONFIRMED", outcome: d.get("ageBand") === "ADULT" ? "RELEASED" : "DECLINED", pristine: false };
  const req = d.get("adulthoodRequest") as { state?: unknown } | undefined;
  return { readback: "NOT_OBSERVED", outcome: null, pristine: d.get("ageBand") === "TEEN_13_17" && req?.state === "SUPPORT_REVIEW" };
}

/** Shared outer shape: sanitized single-line JSON, never an SDK message. */
async function run(head: Record<string, unknown>, io: CliIo, destructive: boolean, body: () => Promise<number>): Promise<number> {
  try {
    return await body();
  } catch (err) {
    if (err instanceof CliExit) {
      io.out(JSON.stringify({ ...head, result: err.result, ...(destructive ? { remoteWrites: "NONE" } : {}), ...err.extra }));
      return err.exitCode;
    }
    io.out(JSON.stringify({ ...head, result: "ERROR", reason: errorCode(err), ...(destructive ? { remoteWrites: "UNKNOWN" } : {}) }));
    return 10;
  }
}

/**
 * The journaled remote write: intent, the write (carrying the operationId), readback, resolution, lock release.
 * `wrote` names the outcomes that change Firestore; any other outcome changed nothing.
 */
async function journaled(
  s: Session,
  io: CliIo,
  seams: ChildOpsSeams,
  head: Record<string, unknown>,
  fields: Pick<Operation, "tool" | "action" | "subject" | "subjectUid" | "evidenceRef">,
  wrote: readonly string[],
  ok: readonly string[],
  write: (operationId: string) => Promise<string>,
): Promise<number> {
  const clock = seams.clock ?? systemClock;
  const op = beginOperation(s, io, clock, fields);
  let outcome: string;
  try {
    outcome = await write(op.operationId);
  } catch (err) {
    outcome = "ERROR";
    io.err(`FAILED: ${errorCode(err)}`);
  }
  const at = () => isoOf(clock.nowMillis());
  let next: Operation;
  try {
    await seams.afterRemote?.();
    if (outcome !== "ERROR" && !wrote.includes(outcome)) {
      next = { ...op, resolution: { at: at(), by: "RUN", outcome, remoteWrites: "NONE", readback: "NOT_APPLICABLE", basis: "NO_WRITE_OUTCOME" } };
    } else {
      const rb = await readBack(s, op);
      next =
        rb.readback === "CONFIRMED"
          ? { ...op, resolution: { at: at(), by: "RUN", outcome: rb.outcome!, remoteWrites: "OCCURRED", readback: "CONFIRMED", basis: "READBACK" } }
          : { ...op, observations: [{ at: at(), by: "RUN", outcome: outcome === "ERROR" ? "ERROR" : "READBACK_MISMATCH", readback: "NOT_OBSERVED" }] };
    }
    replaceOperation(s, io, op, next);
  } catch {
    // The intent and the lock stay: no rerun on this subject until `reconcile` resolves it.
    io.out(JSON.stringify({ ...head, result: "RESOLUTION_NOT_PERSISTED", outcome, remoteWrites: "UNKNOWN", operation: `${op.operationId}${OPERATION_SUFFIX}`, reconcile: "REQUIRED" }));
    return 8;
  }
  const resolution = next.resolution;
  if (resolution === null) {
    // CM-S5-03: inconclusive. The journal stays unresolved and the lock held: no further remote write on the subject.
    const seen = next.observations[0]!;
    io.out(JSON.stringify({ ...head, result: seen.outcome, remoteWrites: "NOT_OBSERVED", readback: seen.readback, operation: `${op.operationId}${OPERATION_SUFFIX}`, subject: op.subject, reconcile: "REQUIRED" }));
    return 3;
  }
  releaseLock(s, op);
  io.out(JSON.stringify({ ...head, result: resolution.outcome, remoteWrites: resolution.remoteWrites, readback: resolution.readback, operation: `${op.operationId}${OPERATION_SUFFIX}`, subject: op.subject }));
  return ok.includes(resolution.outcome) ? 0 : 3;
}

/** `reconcile`: resolves an unresolved journal by readback, or appends a later observation to a resolved one. */
async function reconcile(args: readonly string[], io: CliIo, seams: ChildOpsSeams, tool: Operation["tool"], head: Record<string, unknown>): Promise<number> {
  const a = parseArgs(args, "reconcile", ["--project", "--operation"]);
  const s = await openSession(a["--project"] ?? "", "READ_ONLY", io);
  const op = readOperation(s, io, a["--operation"] ?? "");
  if (op.tool !== tool) throw new CliExit(2, "OPERATION_INVALID");
  const clock = seams.clock ?? systemClock;
  const rb = await readBack(s, op);
  const nowMillis = clock.nowMillis();
  const at = isoOf(nowMillis);
  const settled = nowMillis - Date.parse(op.intentAt) >= SETTLE_MS;
  // CM-S5-03: resolve only a conclusive outcome; anything else is one more observation, the lock stays.
  const resolution: Resolution | null =
    op.resolution !== null
      ? null
      : rb.readback === "CONFIRMED"
        ? { at, by: "RECONCILE", outcome: rb.outcome!, remoteWrites: "OCCURRED", readback: "CONFIRMED", basis: "READBACK" }
        : rb.pristine && settled
          ? { at, by: "RECONCILE", outcome: "NOT_APPLIED", remoteWrites: "NONE", readback: "NOT_OBSERVED", basis: "SETTLED_ABSENCE" }
          : null;
  const next: Operation =
    resolution !== null ? { ...op, resolution } : { ...op, observations: [...op.observations, { at, by: "RECONCILE", outcome: rb.outcome ?? "NOT_OBSERVED", readback: rb.readback }] };
  try {
    replaceOperation(s, io, op, next);
  } catch {
    throw new CliExit(8, "RESOLUTION_NOT_PERSISTED");
  }
  if (op.resolution === null && resolution === null) {
    io.out(JSON.stringify({ ...head, result: "UNRESOLVED", readback: rb.readback, reason: rb.pristine ? "NOT_SETTLED" : "SUBJECT_CHANGED", subject: op.subject, lock: "HELD" }));
    return 3;
  }
  if (resolution !== null) releaseLock(s, op);
  io.out(JSON.stringify({ ...head, result: "RECONCILED", readback: rb.readback, outcome: (resolution ?? op.resolution)!.outcome, remoteWrites: (resolution ?? op.resolution)!.remoteWrites, resolved: resolution !== null ? "NOW" : "EARLIER", subject: op.subject }));
  return 0;
}

// ---------------------------------------------------------------------------------------------
// T-1 record-consent
// ---------------------------------------------------------------------------------------------

export async function runRecordConsent(args: readonly string[], io: CliIo, seams: ChildOpsSeams = {}): Promise<number> {
  const head = { tool: "record-consent" };
  if (args[0] === "reconcile") return run({ ...head, mode: "reconcile" }, io, false, () => reconcile(args, io, seams, "record-consent", { ...head, mode: "reconcile" }));
  return run(head, io, true, async () => {
    const a = parseArgs(["record", ...args], "record", ["--project", "--consent", "--method", "--evidence"]);
    const method = a["--method"] as ConsentMethod;
    if (!(CONSENT_METHODS as readonly string[]).includes(method)) throw new CliExit(2, "USAGE");
    const consentRef = a["--consent"] ?? "";
    if (!CONSENT_REF.test(consentRef)) throw new CliExit(2, "USAGE");
    const policy = seams.consent ?? NO_CONSENT_METHODS;
    // Before any SDK call: a method that is not enabled (production: none) or that needs no operator record.
    if (!policy.enabled.has(method) || IMMEDIATE_METHODS.has(method)) throw new CliExit(2, "METHOD_NOT_ENABLED");
    const s = await openSession(a["--project"] ?? "", "DESTRUCTIVE", io, { required: REMEDIATION_REQUIRED });
    const evidenceRef = a["--evidence"] ?? "";
    requireEvidence(s, io, evidenceRef);
    const clock = seams.clock ?? systemClock;
    return journaled(s, io, seams, head, { tool: "record-consent", action: "RECORD", subject: consentRef, subjectUid: null, evidenceRef }, ["GRANTED", "EXPIRED"], ["GRANTED", "ALREADY_GRANTED"], (operationId) =>
      recordConsentGrant({ db: s.db, clock, consent: policy }, consentRef, method, evidenceRef, operationId),
    );
  });
}

// ---------------------------------------------------------------------------------------------
// T-2 child-export (read-only)
// ---------------------------------------------------------------------------------------------

export async function runChildExport(args: readonly string[], io: CliIo, seams: ChildOpsSeams = {}): Promise<number> {
  const head = { tool: "child-export" };
  return run(head, io, false, async () => {
    const a = parseArgs(["export", ...args], "export", ["--project", "--request", "--evidence", "--out"]);
    if (!featuresOf(seams).parentalExportSupport) throw new CliExit(2, "FEATURE_DISABLED");
    const requestRef = a["--request"] ?? "";
    if (!CONSENT_REF.test(requestRef)) throw new CliExit(2, "USAGE");
    const s = await openSession(a["--project"] ?? "", "READ_ONLY", io);
    if (path.resolve(a["--out"] ?? "").toLowerCase() !== path.resolve(s.policy.root).toLowerCase()) throw new CliExit(2, "STORAGE_REFUSED");
    // The guardian's message quoting the request, received from the account's email address, stored first.
    const evidenceRef = a["--evidence"] ?? "";
    requireEvidence(s, io, evidenceRef);
    const fulfilled = path.join(s.policy.root, `${requestRef}${FULFILLED_SUFFIX}`);
    if (io.storageEnv.exists(fulfilled)) throw new CliExit(3, "REQUEST_ALREADY_FULFILLED");
    const guardianEmail = await promptEmail(io, "Guardian account email: ");
    const childEmail = await promptEmail(io, "Child account email: ");
    if (guardianEmail === childEmail) throw new CliExit(2, "SAME_ACCOUNT");
    const lookup = async (email: string) => {
      try {
        return await s.auth.getUserByEmail(email);
      } catch (err) {
        if ((err as { code?: unknown })?.code === "auth/user-not-found") throw new CliExit(3, "NO_ACCOUNT");
        throw err;
      }
    };
    const guardian = await lookup(guardianEmail);
    if (!guardian.emailVerified || guardian.disabled) throw new CliExit(3, "GUARDIAN_NOT_VERIFIED");
    const child = await lookup(childEmail);
    const clock = seams.clock ?? systemClock;
    const [guardianDoc, childDoc] = await s.db.runTransaction((tx) => tx.getAll(s.db.doc(paths.user(guardian.uid)), s.db.doc(paths.user(child.uid))), { readOnly: true });
    // CM-S5-02: the request must be this guardian's own (made in the app after a recent sign-in), current and for this child.
    const req = guardianDoc?.get(SUPPORT_REQUEST_FIELD) as { requestRef?: unknown; childRef?: unknown; childUid?: unknown; expiresAt?: unknown } | undefined;
    if (!req || req.requestRef !== requestRef) throw new CliExit(3, "REQUEST_NOT_FOUND");
    const expires = req.expiresAt as { toMillis?: () => number } | undefined;
    if (typeof expires?.toMillis !== "function" || clock.nowMillis() >= expires.toMillis()) throw new CliExit(3, "REQUEST_EXPIRED");
    const consentId = childDoc?.get("consentId");
    if (typeof consentId !== "string" || req.childRef !== consentId || req.childUid !== child.uid) throw new CliExit(3, "REQUEST_MISMATCH");
    let exported;
    try {
      // Guardian authority checked again, now, in the export's own read-only transaction.
      exported = await buildChildExport({ db: s.db, clock, auth: { profile: firebaseServerAuthPort(s.auth).profile } }, guardian.uid, consentId);
    } catch (err) {
      if (err instanceof DomainError && err.code === "CHILD_NOT_FOUND") throw new CliExit(3, "NOT_GUARDIAN_OF_CHILD");
      throw err;
    }
    const exportId = randomUUID();
    let file: string;
    try {
      // One export per request: the marker is created exclusively before the export file.
      writeProtected(s, io, `${requestRef}${FULFILLED_SUFFIX}`, { requestRef, exportId, at: isoOf(clock.nowMillis()) });
    } catch (err) {
      if ((err as { code?: string }).code === "EEXIST") throw new CliExit(3, "REQUEST_ALREADY_FULFILLED");
      throw new CliExit(2, "STORAGE_REFUSED");
    }
    try {
      file = writeProtected(s, io, `${exportId}${EXPORT_SUFFIX}`, {
        format: "bc-child-export-support",
        version: 2,
        exportId,
        projectId: s.projectId,
        createdAt: isoOf(clock.nowMillis()),
        toolCommit: toolCheckout(io.repoRoot).commit ?? "UNCLEAN",
        requestRef,
        evidenceRef,
        export: exported,
      });
    } catch {
      throw new CliExit(2, "STORAGE_REFUSED");
    }
    io.out(JSON.stringify({ ...head, result: "EXPORTED", exportFile: file, records: exported.records.length }));
    return 0;
  });
}

// ---------------------------------------------------------------------------------------------
// T-3 adulthood-support
// ---------------------------------------------------------------------------------------------

export async function runAdulthoodSupport(args: readonly string[], io: CliIo, seams: ChildOpsSeams = {}): Promise<number> {
  const mode = args[0];
  const head = { tool: "adulthood-support", mode: mode === "list" || mode === "resolve" || mode === "reconcile" ? mode : "unknown" };
  if (mode === "reconcile") return run(head, io, false, () => reconcile(args, io, seams, "adulthood-support", head));
  return run(head, io, mode === "resolve", async () => {
    if (mode === "list") {
      const a = parseArgs(args, "list", ["--project"]);
      if (!featuresOf(seams).adulthoodSelfRelease) throw new CliExit(2, "FEATURE_DISABLED");
      const s = await openSession(a["--project"] ?? "", "READ_ONLY", io);
      const docs = await s.db.runTransaction((tx) => tx.get(s.db.collection(paths.usersCollection).where("adulthoodRequest.state", "==", "SUPPORT_REVIEW")), { readOnly: true });
      const iso = (v: unknown) => (v && typeof (v as { toMillis?: unknown }).toMillis === "function" ? isoOf((v as { toMillis(): number }).toMillis()) : null);
      const requests = docs.docs.map((d) => ({ ref: deletionRecordId(d.id), requestedAt: iso(d.get("adulthoodRequest.requestedAt")), reason: String(d.get("adulthoodRequest.reason") ?? "") }));
      io.out(JSON.stringify({ ...head, result: "LISTED", count: requests.length, requests }));
      return 0;
    }
    const a = parseArgs(args, "resolve", ["--project", "--decision", "--evidence"]);
    const decision = a["--decision"] as SupportDecision;
    if (decision !== "RELEASE" && decision !== "DECLINE") throw new CliExit(2, "USAGE");
    if (!featuresOf(seams).adulthoodSelfRelease) throw new CliExit(2, "FEATURE_DISABLED");
    const s = await openSession(a["--project"] ?? "", "DESTRUCTIVE", io, { required: REMEDIATION_REQUIRED });
    const evidenceRef = a["--evidence"] ?? "";
    requireEvidence(s, io, evidenceRef);
    const email = await promptEmail(io, "Account email: ");
    const confirm = await promptEmail(io, "Repeat the email: ");
    if (confirm !== email) throw new CliExit(2, "EMAIL_CONFIRMATION_MISMATCH");
    let uid: string;
    try {
      uid = (await s.auth.getUserByEmail(email)).uid;
    } catch (err) {
      if ((err as { code?: unknown })?.code === "auth/user-not-found") throw new CliExit(3, "NO_ACCOUNT");
      throw err;
    }
    const clock = seams.clock ?? systemClock;
    return journaled(s, io, seams, head, { tool: "adulthood-support", action: decision, subject: deletionRecordId(uid), subjectUid: uid, evidenceRef }, ["RELEASED", "DECLINED"], ["RELEASED", "DECLINED"], (operationId) =>
      resolveAdulthoodSupport({ db: s.db, clock, ...(seams.features ? { features: seams.features } : {}) }, uid, decision, evidenceRef, operationId),
    );
  });
}
