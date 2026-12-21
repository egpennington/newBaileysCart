/**
 * WP-D (R5 §4): the restricted correlation file (format version 4) and the atomic subject lock.
 *
 * The file binds a deletion request to one Firebase uid and the scope the requester was told about,
 * and accumulates server-observed evidence. `contentChecksum` detects corruption and accidental edits
 * only; it is NOT authentication (anyone able to write the file can recompute it). Trust comes from
 * the restricted, encrypted, single-user storage (storageChecks.ts) and from the rule that COMPLETE
 * always needs server-observed evidence.
 *
 * All writes happen inside the restricted root: exclusive create; updates under a per-file lock with
 * compare-and-swap on the checksum, a temporary file in the same directory and an atomic rename;
 * `scope.serverObserved` is append-only. The subject lock (`<recordId>.subject.lock`, created with
 * `wx`) admits one open correlation per subject (proof F-3).
 */
import { createHash, randomUUID } from "node:crypto";
import * as nodeFs from "node:fs";
import path from "node:path";
import { isTimeRef } from "../domain/scopeIdentity.js";
import type { ExpectedScope, ScopeEdge } from "../domain/scopeIdentity.js";
import { deletionRecordId } from "../persistence/deletionIds.js";

export const CORRELATION_FORMAT = "bc-account-status-correlation";
export const CORRELATION_VERSION = 4;
/** PL-selected (CM-WPD-PL-OPS-01, D-R2-4): 14,400 seconds, measured at the bound delete's B-1. */
export const MAX_INSPECT_AGE_MS = 14_400 * 1000;

export type RecordState = "PENDING" | "FAILED_REVIEW" | "COMPLETED" | "ABSENT";

export interface ServerObservedScope {
  readonly observedAt: string;
  readonly source: "inspect" | "verify" | "delete-readback";
  readonly recordRequestedAt: string;
  readonly recordState: "PENDING" | "FAILED_REVIEW";
  readonly familyIds: readonly string[];
  readonly ownedFamilyId: string | null;
}

export interface Observation {
  readonly source: "inspect" | "verify" | "delete-readback";
  readonly observedAt: string;
  readonly recordState: RecordState;
  readonly recordRequestedAt: string | null;
  readonly classification: string | null;
  readonly readinessAttestation: string | null;
}

export interface ExecutionIntent {
  readonly at: string;
  readonly writer: "delete-account";
  readonly toolCommit: string;
  readonly nonce: string;
  /** Set when the bound delete was refused BEFORE any remote write (established), e.g. SCOPE_CHANGED. */
  readonly resolution: null | { readonly at: string; readonly remoteWrites: "NONE"; readonly code: string };
}

export interface Execution {
  readonly at: string;
  readonly nonce: string;
  readonly revocation: "REVOKED" | "PREEXISTING" | "UNDETERMINED";
  readonly processing: "COMPLETED" | "IN_PROGRESS" | null;
  readonly remoteWrites: "OCCURRED" | "UNKNOWN";
  readonly failure: string | null;
  readonly recordId: string;
}

export interface CorrelationScope extends ExpectedScope {
  readonly serverObserved: readonly ServerObservedScope[];
}

export interface Correlation {
  readonly format: typeof CORRELATION_FORMAT;
  readonly version: number;
  readonly correlationId: string;
  readonly projectId: string;
  readonly capturedAt: string;
  readonly toolCommit: string;
  readonly subject: { readonly uid: string; readonly recordId: string };
  readonly scope: CorrelationScope;
  readonly executionIntent: ExecutionIntent | null;
  readonly execution: Execution | null;
  readonly observations: readonly Observation[];
  readonly contentChecksum: string;
}

export type CorrelationBody = Omit<Correlation, "contentChecksum">;

export class CorrelationError extends Error {
  constructor(readonly code: "CORRELATION_INVALID" | "UNSUPPORTED" | "CORRELATION_BUSY" | "SUBJECT_BUSY" | "SUBJECT_LOCK_MISMATCH" | "STORAGE_REFUSED") {
    super(code);
  }
}

/** JSON with object keys sorted at every level: the input to `contentChecksum`. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function contentChecksumOf(body: CorrelationBody): string {
  return createHash("sha256").update(canonicalJson(body)).digest("hex");
}

/** Seals a body; any checksum already present (e.g. from a spread Correlation) is discarded first. */
export function seal(body: CorrelationBody): Correlation {
  const { contentChecksum: _stale, ...clean } = body as CorrelationBody & { contentChecksum?: unknown };
  return { ...clean, contentChecksum: contentChecksumOf(clean) };
}

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
const isStr = (v: unknown): v is string => typeof v === "string";
const isTime = (v: unknown): v is string => isStr(v) && RFC3339.test(v) && !Number.isNaN(Date.parse(v));
const inTimeOrder = (times: readonly string[]) => times.every((t, i) => i === 0 || Date.parse(t) >= Date.parse(times[i - 1] ?? t));
const has = (o: Record<string, unknown>, keys: readonly string[]) => Object.keys(o).length === keys.length && keys.every((k) => k in o);

function validEdge(e: unknown): e is ScopeEdge {
  if (typeof e !== "object" || e === null) return false;
  const o = e as Record<string, unknown>;
  return (
    has(o, ["familyId", "edgeRole", "edgeState", "edgeCreateTime", "edgeUpdateTime"]) &&
    isStr(o["familyId"]) && ID.test(o["familyId"]) &&
    (o["edgeRole"] === "OWNER" || o["edgeRole"] === "MEMBER") &&
    isStr(o["edgeState"]) && o["edgeState"] !== "" &&
    isTimeRef(o["edgeCreateTime"]) && isTimeRef(o["edgeUpdateTime"])
  );
}

function validServerObserved(e: unknown): e is ServerObservedScope {
  if (typeof e !== "object" || e === null) return false;
  const o = e as Record<string, unknown>;
  return (
    has(o, ["observedAt", "source", "recordRequestedAt", "recordState", "familyIds", "ownedFamilyId"]) &&
    isTime(o["observedAt"]) &&
    (o["source"] === "inspect" || o["source"] === "verify" || o["source"] === "delete-readback") &&
    isTime(o["recordRequestedAt"]) &&
    (o["recordState"] === "PENDING" || o["recordState"] === "FAILED_REVIEW") &&
    Array.isArray(o["familyIds"]) && (o["familyIds"] as unknown[]).every((f) => isStr(f) && ID.test(f)) &&
    (o["ownedFamilyId"] === null || (isStr(o["ownedFamilyId"]) && ID.test(o["ownedFamilyId"])))
  );
}

function validObservation(e: unknown): e is Observation {
  if (typeof e !== "object" || e === null) return false;
  const o = e as Record<string, unknown>;
  return (
    has(o, ["source", "observedAt", "recordState", "recordRequestedAt", "classification", "readinessAttestation"]) &&
    (o["source"] === "inspect" || o["source"] === "verify" || o["source"] === "delete-readback") &&
    isTime(o["observedAt"]) &&
    ["PENDING", "FAILED_REVIEW", "COMPLETED", "ABSENT"].includes(o["recordState"] as string) &&
    (o["recordRequestedAt"] === null || isTime(o["recordRequestedAt"])) &&
    (o["classification"] === null || isStr(o["classification"])) &&
    (o["readinessAttestation"] === null || (isStr(o["readinessAttestation"]) && HEX64.test(o["readinessAttestation"])))
  );
}

/** Full structural and semantic validation (R5 §4.3). Throws CorrelationError. */
export function validateCorrelation(raw: unknown, ctx: { readonly projectId: string; readonly stem: string }): Correlation {
  const bad = () => new CorrelationError("CORRELATION_INVALID");
  if (typeof raw !== "object" || raw === null) throw bad();
  const c = raw as Record<string, unknown>;
  if (c["format"] !== CORRELATION_FORMAT) throw bad();
  if (c["version"] !== CORRELATION_VERSION) throw new CorrelationError("UNSUPPORTED");
  if (!has(c, ["format", "version", "correlationId", "projectId", "capturedAt", "toolCommit", "subject", "scope", "executionIntent", "execution", "observations", "contentChecksum"])) throw bad();
  const { contentChecksum, ...body } = c;
  if (!isStr(contentChecksum) || contentChecksum !== contentChecksumOf(body as unknown as CorrelationBody)) throw bad();
  if (!isStr(c["correlationId"]) || !UUID.test(c["correlationId"]) || c["correlationId"] !== ctx.stem) throw bad();
  if (c["projectId"] !== ctx.projectId) throw bad();
  if (!isTime(c["capturedAt"]) || !isStr(c["toolCommit"]) || c["toolCommit"] === "") throw bad();
  const subject = c["subject"] as Record<string, unknown> | null;
  if (typeof subject !== "object" || subject === null || !has(subject, ["uid", "recordId"]) || !isStr(subject["uid"]) || !ID.test(subject["uid"])) throw bad();
  if (subject["recordId"] !== deletionRecordId(subject["uid"])) throw bad();
  const scope = c["scope"] as Record<string, unknown> | null;
  if (typeof scope !== "object" || scope === null) throw bad();
  if (!has(scope, ["families", "ownedFamilyId", "owned", "otherActiveMembers", "otherActiveMembersDigest", "serverObserved"])) throw bad();
  const families = scope["families"];
  if (!Array.isArray(families) || !families.every(validEdge)) throw bad();
  const ids = families.map((f) => f.familyId);
  if (new Set(ids).size !== ids.length) throw bad();
  const owned = scope["ownedFamilyId"];
  if (owned !== null) {
    if (!isStr(owned) || !families.some((f) => f.familyId === owned && f.edgeRole === "OWNER")) throw bad();
  }
  const ol = scope["owned"] as Record<string, unknown> | null;
  if ((owned === null) !== (ol === null)) throw bad();
  if (ol !== null) {
    if (!has(ol, ["lifecycleState", "lifecycleRevision", "familyEpoch"]) || !isStr(ol["lifecycleState"]) || !Number.isSafeInteger(ol["lifecycleRevision"]) || !Number.isSafeInteger(ol["familyEpoch"])) throw bad();
  }
  if (!Number.isSafeInteger(scope["otherActiveMembers"]) || (scope["otherActiveMembers"] as number) < 0) throw bad();
  const dg = scope["otherActiveMembersDigest"];
  if ((owned === null) !== (dg === null) || (dg !== null && !(isStr(dg) && HEX64.test(dg)))) throw bad();
  const so = scope["serverObserved"];
  if (!Array.isArray(so) || !so.every(validServerObserved)) throw bad();
  if (!inTimeOrder(so.map((x) => x.observedAt))) throw bad();
  const intent = c["executionIntent"] as Record<string, unknown> | null;
  if (intent !== null) {
    if (typeof intent !== "object" || !has(intent, ["at", "writer", "toolCommit", "nonce", "resolution"]) || !isTime(intent["at"]) || intent["writer"] !== "delete-account" || !isStr(intent["nonce"]) || !UUID.test(intent["nonce"])) throw bad();
    const r = intent["resolution"] as Record<string, unknown> | null;
    if (r !== null && (typeof r !== "object" || !has(r, ["at", "remoteWrites", "code"]) || r["remoteWrites"] !== "NONE" || !isStr(r["code"]))) throw bad();
  }
  const ex = c["execution"] as Record<string, unknown> | null;
  if (ex !== null) {
    if (intent === null || intent["resolution"] !== null) throw bad();
    if (typeof ex !== "object" || !has(ex, ["at", "nonce", "revocation", "processing", "remoteWrites", "failure", "recordId"]) || ex["nonce"] !== intent["nonce"]) throw bad();
    if (!["REVOKED", "PREEXISTING", "UNDETERMINED"].includes(ex["revocation"] as string) || !["OCCURRED", "UNKNOWN"].includes(ex["remoteWrites"] as string)) throw bad();
    if (ex["recordId"] !== subject["recordId"]) throw bad();
  }
  const obs = c["observations"];
  if (!Array.isArray(obs) || !obs.every(validObservation)) throw bad();
  if (!inTimeOrder(obs.map((x) => x.observedAt))) throw bad();
  return raw as Correlation;
}

/** Called on the restricted root and on every file after creation and rename (ACL, encryption). */
export type ProtectionCheck = (filePath: string) => void;

export interface StoreFs {
  openSync: typeof nodeFs.openSync;
  writeSync: typeof nodeFs.writeSync;
  closeSync: typeof nodeFs.closeSync;
  readFileSync: typeof nodeFs.readFileSync;
  renameSync: typeof nodeFs.renameSync;
  unlinkSync: typeof nodeFs.unlinkSync;
  existsSync: typeof nodeFs.existsSync;
}

export const correlationFileName = (correlationId: string) => `${correlationId}.bc-corr.json`;
export const subjectLockName = (recordId: string) => `${recordId}.subject.lock`;

export class CorrelationStore {
  constructor(
    readonly root: string,
    private readonly protect: ProtectionCheck,
    private readonly fs: StoreFs = nodeFs,
    private readonly renameRetries = 5,
  ) {}

  filePath(correlationId: string): string {
    return path.join(this.root, correlationFileName(correlationId));
  }

  /** Atomic subject exclusion (R5 §4.5): `wx` create; an existing lock means another open correlation. */
  acquireSubjectLock(recordId: string, correlationId: string, nowIso: string): void {
    const p = path.join(this.root, subjectLockName(recordId));
    let fd: number;
    try {
      fd = this.fs.openSync(p, "wx");
    } catch (err) {
      if ((err as { code?: string }).code === "EEXIST") throw new CorrelationError("SUBJECT_BUSY");
      throw err;
    }
    try {
      this.fs.writeSync(fd, JSON.stringify({ correlationId, createdAt: nowIso }));
    } finally {
      this.fs.closeSync(fd);
    }
    this.protect(p);
  }

  /** The subject lock must exist and name this correlation; otherwise SUBJECT_LOCK_MISMATCH. */
  assertSubjectLock(recordId: string, correlationId: string): void {
    const p = path.join(this.root, subjectLockName(recordId));
    let owner: unknown;
    try {
      owner = JSON.parse(String(this.fs.readFileSync(p, "utf8")))?.correlationId;
    } catch {
      throw new CorrelationError("SUBJECT_LOCK_MISMATCH");
    }
    if (owner !== correlationId) throw new CorrelationError("SUBJECT_LOCK_MISMATCH");
  }

  /** Releases a subject lock this run just created, when inspect fails before writing its file. */
  releaseSubjectLock(recordId: string, correlationId: string): void {
    try {
      this.assertSubjectLock(recordId, correlationId);
      this.fs.unlinkSync(path.join(this.root, subjectLockName(recordId)));
    } catch {
      /* never remove a lock this run does not own */
    }
  }

  /** Exclusive create (no overwrite) of a new correlation file. */
  create(body: CorrelationBody): Correlation {
    const sealed = seal(body);
    const p = this.filePath(body.correlationId);
    const fd = this.fs.openSync(p, "wx");
    try {
      this.fs.writeSync(fd, JSON.stringify(sealed, null, 2));
    } finally {
      this.fs.closeSync(fd);
    }
    this.protect(p);
    return sealed;
  }

  read(correlationId: string, projectId: string): Correlation {
    let raw: unknown;
    try {
      raw = JSON.parse(String(this.fs.readFileSync(this.filePath(correlationId), "utf8")));
    } catch {
      throw new CorrelationError("CORRELATION_INVALID");
    }
    return validateCorrelation(raw, { projectId, stem: correlationId });
  }

  /**
   * Lock, re-read, compare-and-swap on the checksum, apply, enforce append-only serverObserved,
   * write a temporary file in the same directory, check it, rename atomically, check the target.
   */
  update(current: Correlation, mutate: (c: Correlation) => CorrelationBody): Correlation {
    const lockPath = path.join(this.root, `${current.correlationId}.lock`);
    let lockFd: number;
    try {
      lockFd = this.fs.openSync(lockPath, "wx");
    } catch (err) {
      if ((err as { code?: string }).code === "EEXIST") throw new CorrelationError("CORRELATION_BUSY");
      throw err;
    }
    try {
      this.fs.writeSync(lockFd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      this.fs.closeSync(lockFd);
      const onDisk = this.read(current.correlationId, current.projectId);
      if (onDisk.contentChecksum !== current.contentChecksum) throw new CorrelationError("CORRELATION_BUSY");
      const next = seal(mutate(onDisk));
      assertAppendOnly(onDisk, next);
      const tmp = path.join(this.root, `${current.correlationId}.tmp-${randomUUID()}`);
      const fd = this.fs.openSync(tmp, "wx");
      try {
        this.fs.writeSync(fd, JSON.stringify(next, null, 2));
      } finally {
        this.fs.closeSync(fd);
      }
      this.protect(tmp);
      this.renameWithRetry(tmp, this.filePath(current.correlationId));
      this.protect(this.filePath(current.correlationId));
      return next;
    } finally {
      try {
        this.fs.unlinkSync(lockPath);
      } catch {
        /* reported by the next writer as CORRELATION_BUSY; never auto-removed elsewhere */
      }
    }
  }

  private renameWithRetry(from: string, to: string): void {
    for (let i = 0; ; i++) {
      try {
        this.fs.renameSync(from, to);
        return;
      } catch (err) {
        if ((err as { code?: string }).code !== "EPERM" || i >= this.renameRetries) {
          try {
            this.fs.unlinkSync(from);
          } catch {
            /* nothing to clean */
          }
          throw err;
        }
      }
    }
  }
}

/** R5 §4.3: no serverObserved entry or observation from an earlier validated read may disappear or change. */
export function assertAppendOnly(prev: Correlation, next: Correlation): void {
  const prefix = <T>(a: readonly T[], b: readonly T[]) => a.length <= b.length && a.every((x, i) => canonicalJson(x) === canonicalJson(b[i]));
  if (!prefix(prev.scope.serverObserved, next.scope.serverObserved)) throw new CorrelationError("CORRELATION_INVALID");
  if (!prefix(prev.observations, next.observations)) throw new CorrelationError("CORRELATION_INVALID");
  const { serverObserved: _a, ...prevScope } = prev.scope;
  const { serverObserved: _b, ...nextScope } = next.scope;
  if (canonicalJson(prevScope) !== canonicalJson(nextScope)) throw new CorrelationError("CORRELATION_INVALID");
  if (prev.subject.uid !== next.subject.uid || prev.correlationId !== next.correlationId || prev.projectId !== next.projectId || prev.capturedAt !== next.capturedAt) {
    throw new CorrelationError("CORRELATION_INVALID");
  }
  if (prev.executionIntent !== null && (next.executionIntent === null || next.executionIntent.nonce !== prev.executionIntent.nonce)) throw new CorrelationError("CORRELATION_INVALID");
  if (prev.execution !== null && canonicalJson(prev.execution) !== canonicalJson(next.execution)) throw new CorrelationError("CORRELATION_INVALID");
}
