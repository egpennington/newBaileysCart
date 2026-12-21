/**
 * WP-D: entry point for scripts/ops/account-status.mjs (R5 §3; ADR-01 decisions 09-12).
 *
 *   account-status.mjs inspect --project <id> --out <restricted root directory>     (email prompted)
 *   account-status.mjs verify  --project <id> --correlation <correlation file>
 *
 * Read-only: every Firestore read happens inside runTransaction({ readOnly: true }); Auth is only
 * read (getUserByEmail, getUser). Guards run before any SDK call: the wrapper refuses a key file
 * before loading this module; then exact arguments (no email on argv), approved project, then (hosted)
 * runtime identity and restricted storage. Output is a
 * single sanitized JSON object; error output is a code only. Nothing here is a Cloud Function.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { App } from "firebase-admin/app";
import { applicationDefault, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import type { Auth } from "firebase-admin/auth";
import type { DocumentSnapshot, Firestore, Query, Transaction } from "firebase-admin/firestore";
import { getFirestore } from "firebase-admin/firestore";
import { timeRef } from "../domain/scopeIdentity.js";
import { deletionRecordId } from "../persistence/deletionIds.js";
import { assertApprovedProject } from "./approvedProject.js";
import { inspectSubject, isoOf, scopeDigest, verifySubject } from "./accountStatus.js";
import type { AuthState, DocView, QuerySpec, ReadPort } from "./accountStatus.js";
import { CORRELATION_FORMAT, CORRELATION_VERSION, CorrelationError, CorrelationStore, correlationFileName } from "./correlationStore.js";
import type { Correlation } from "./correlationStore.js";
import { IdentityRefusedError, enforceIdentity } from "./identityCheck.js";
import type { IdentityPort, IdentityProfile } from "./identityCheck.js";
import { PromptAbortedError, createPrompter } from "./promptInput.js";
import { evaluateReadiness } from "./readiness.js";
import type { Readiness } from "./readiness.js";
import { RESTRICTED_ROOT, StorageRefusedError, assertProtected, assertSafePath, systemStorageEnv } from "./storageChecks.js";
import type { StorageEnv, StoragePolicy } from "./storageChecks.js";

export const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/;
export const normalizeEmail = (raw: string): string => raw.trim().toLowerCase();
export const READINESS_FILE = "readiness.bc-wpd.json";

// ---------------------------------------------------------------------------------------------
// Infrastructure shared with the bound delete (boundDeletion.ts)
// ---------------------------------------------------------------------------------------------

export interface CliIo {
  out(text: string): void;
  err(text: string): void;
  ask(label: string): Promise<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly storageEnv: StorageEnv;
  /** Hosted only: builds the identity port for the initialized app (tests inject a fake). */
  identityPort(app: App): IdentityPort;
  nowMillis(): number;
  /** Repository root of the tool checkout (for the tool commit and the indexes hash). */
  readonly repoRoot: string;
}

/** Exit with a sanitized code. `remoteWrites` is printed only by the bound delete. */
export class CliExit extends Error {
  constructor(readonly exitCode: number, readonly result: string, readonly extra: Readonly<Record<string, unknown>> = {}) {
    super(result);
  }
}

const GRPC_NAMES: Readonly<Record<number, string>> = {
  1: "CANCELLED", 2: "UNKNOWN", 3: "INVALID_ARGUMENT", 4: "DEADLINE_EXCEEDED", 5: "NOT_FOUND", 6: "ALREADY_EXISTS",
  7: "PERMISSION_DENIED", 8: "RESOURCE_EXHAUSTED", 9: "FAILED_PRECONDITION", 10: "ABORTED", 11: "OUT_OF_RANGE",
  12: "UNIMPLEMENTED", 13: "INTERNAL", 14: "UNAVAILABLE", 15: "DATA_LOSS", 16: "UNAUTHENTICATED",
};

/** A sanitized error code: never an SDK message (R5 §3.5). */
export function errorCode(err: unknown): string {
  const raw = (err as { code?: unknown })?.code;
  if (typeof raw === "number" && GRPC_NAMES[raw]) return GRPC_NAMES[raw];
  if (typeof raw === "string" && /^[A-Za-z0-9_/.-]{1,64}$/.test(raw)) return raw;
  return "UNEXPECTED";
}

function viewOf(snap: DocumentSnapshot): DocView {
  return {
    id: snap.id,
    exists: snap.exists,
    get: (f) => (snap.exists ? snap.get(f) : undefined),
    keys: () => (snap.exists ? Object.keys(snap.data() ?? {}) : []),
    createTime: snap.createTime ? timeRef(snap.createTime) : null,
    updateTime: snap.updateTime ? timeRef(snap.updateTime) : null,
  };
}

function buildQuery(db: Firestore, q: QuerySpec): Query {
  let query: Query = q.kind === "collection" ? db.collection(q.path) : db.collectionGroup(q.collectionId);
  for (const [field, value] of q.where) query = query.where(field, "==", value);
  return query;
}

/** ReadPort over a read-only transaction: every read in one consistent snapshot. */
export function transactionPort(db: Firestore, tx: Transaction): ReadPort {
  let readTime = 0;
  const note = (t: { toMillis(): number }) => {
    readTime = Math.max(readTime, t.toMillis());
  };
  return {
    async doc(p, _tag, fields) {
      const [snap] = fields === undefined ? await tx.getAll(db.doc(p)) : await tx.getAll(db.doc(p), { fieldMask: [...fields] });
      if (snap === undefined) throw Object.assign(new Error("no snapshot"), { code: "UNEXPECTED" });
      note(snap.readTime);
      return viewOf(snap);
    },
    async exists(q) {
      const res = await tx.get(buildQuery(db, q).select().limit(1));
      note(res.readTime);
      return !res.empty;
    },
    async list(q, fields) {
      const base = buildQuery(db, q);
      const res = await tx.get(fields === undefined ? base : base.select(...fields));
      note(res.readTime);
      return res.docs.map(viewOf);
    },
    readTimeMillis: () => readTime,
  };
}

export function readOnly<T>(db: Firestore, fn: (port: ReadPort) => Promise<T>): Promise<T> {
  return db.runTransaction((tx) => fn(transactionPort(db, tx)), { readOnly: true });
}

/** Commit of the tool checkout if backend/ and scripts/ are clean; otherwise null (IMP-1). */
export function toolCheckout(repoRoot: string): { commit: string | null; indexesHash: string } {
  let commit: string | null = null;
  try {
    const head = execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const dirty = execFileSync("git", ["-C", repoRoot, "status", "--porcelain", "--", "backend", "scripts"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    commit = /^[0-9a-f]{40}$/.test(head) && dirty === "" ? head : null;
  } catch {
    commit = null;
  }
  let indexesHash = "";
  try {
    indexesHash = createHash("sha256").update(readFileSync(path.join(repoRoot, "backend", "firestore.indexes.json"))).digest("hex");
  } catch {
    indexesHash = "";
  }
  return { commit, indexesHash };
}

export interface Session {
  readonly projectId: string;
  readonly hosted: boolean;
  readonly app: App;
  readonly db: Firestore;
  readonly auth: Auth;
  readonly policy: StoragePolicy;
  readonly store: CorrelationStore;
}

/** Guards in R5 order, then Admin SDK initialization and storage checks. Throws CliExit. */
export async function openSession(projectId: string, profile: IdentityProfile, io: CliIo, opts: { readonly required?: readonly string[] } = {}): Promise<Session> {
  let emulator: boolean;
  try {
    emulator = assertApprovedProject(projectId, io.env);
  } catch {
    throw new CliExit(2, "PROJECT_REFUSED", profile === "DESTRUCTIVE" ? { remoteWrites: "NONE" } : {});
  }
  const app = initializeApp(emulator ? { projectId } : { projectId, credential: applicationDefault() }, `wpd-${randomUUID()}`);
  if (!emulator) {
    const sa = io.env[profile === "READ_ONLY" ? "WPD_READONLY_SA" : "WPD_DESTRUCTIVE_SA"];
    const refusal = profile === "READ_ONLY" ? "IDENTITY_REFUSED" : "DESTRUCTIVE_IDENTITY_REFUSED";
    if (!sa) throw new CliExit(2, refusal, profile === "DESTRUCTIVE" ? { remoteWrites: "NONE" } : {});
    try {
      await enforceIdentity(io.identityPort(app), { profile, expectedServiceAccount: sa, projectId, ...(opts.required ? { required: opts.required } : {}) });
    } catch (err) {
      if (err instanceof IdentityRefusedError) throw new CliExit(2, err.code, profile === "DESTRUCTIVE" ? { remoteWrites: "NONE" } : {});
      throw err;
    }
  }
  const root = emulator ? io.env["WPD_EMULATOR_STORAGE_ROOT"] : RESTRICTED_ROOT;
  if (!root) throw new CliExit(2, "STORAGE_REFUSED", profile === "DESTRUCTIVE" ? { remoteWrites: "NONE" } : {});
  const policy: StoragePolicy = { mode: emulator ? "EMULATOR" : "HOSTED", root, allowAdministrators: false };
  try {
    assertSafePath(root, policy, io.storageEnv);
    assertProtected(root, policy, io.storageEnv);
  } catch (err) {
    if (err instanceof StorageRefusedError) throw new CliExit(2, "STORAGE_REFUSED", profile === "DESTRUCTIVE" ? { remoteWrites: "NONE" } : {});
    throw err;
  }
  const store = new CorrelationStore(root, (p) => {
    assertSafePath(p, policy, io.storageEnv);
    assertProtected(p, policy, io.storageEnv);
  });
  return { projectId, hosted: !emulator, app, db: getFirestore(app), auth: getAuth(app), policy, store };
}

/** Exact argument form; any email on argv is refused (D-R2-2). */
export function parseArgs(args: readonly string[], mode: string, flags: readonly string[]): Record<string, string> {
  if (args.some((a) => a === "--email" || a === "--confirm" || a.startsWith("--email=") || a.startsWith("--confirm="))) throw new CliExit(2, "EMAIL_ARG_REFUSED");
  if (args[0] !== mode || args.length !== 1 + flags.length * 2) throw new CliExit(2, "USAGE");
  const out: Record<string, string> = {};
  for (let i = 1; i < args.length; i += 2) {
    const k = args[i] ?? "";
    const v = args[i + 1];
    if (!flags.includes(k) || k in out || v === undefined || v.startsWith("--")) throw new CliExit(2, "USAGE");
    out[k] = v;
  }
  return out;
}

/** Prompted (never on argv), normalized and validated email. */
export async function promptEmail(io: CliIo, label: string): Promise<string> {
  let raw: string;
  try {
    raw = await io.ask(label);
  } catch (err) {
    if (err instanceof PromptAbortedError) throw new CliExit(2, "EMAIL_PROMPT_ABORTED");
    throw err;
  }
  const email = normalizeEmail(raw);
  if (!EMAIL.test(email)) throw new CliExit(2, "EMAIL_INVALID");
  return email;
}

/** Resolves and checks a correlation path under the root; returns its id (file stem). */
export function correlationIdFromPath(session: Session, file: string, io: CliIo): string {
  try {
    assertSafePath(file, session.policy, io.storageEnv);
  } catch {
    throw new CliExit(2, "STORAGE_REFUSED");
  }
  const base = path.basename(file);
  const m = /^([0-9a-f-]{36})\.bc-corr\.json$/.exec(base);
  if (!m?.[1] || path.resolve(path.dirname(file)).toLowerCase() !== path.resolve(session.policy.root).toLowerCase()) throw new CliExit(2, "CORRELATION_INVALID");
  return m[1];
}

export function mapCorrelationError(err: unknown, destructive = false): never {
  const extra = destructive ? { remoteWrites: "NONE" } : {};
  if (err instanceof CorrelationError) throw new CliExit(err.code === "UNSUPPORTED" ? 7 : err.code === "CORRELATION_BUSY" ? 1 : 2, err.code, extra);
  if (err instanceof StorageRefusedError) throw new CliExit(2, "STORAGE_REFUSED", extra);
  throw err;
}

async function authStateOf(auth: Auth, uid: string): Promise<AuthState> {
  try {
    const u = await auth.getUser(uid);
    return u.disabled ? "DISABLED" : "PRESENT";
  } catch (err) {
    if ((err as { code?: unknown })?.code === "auth/user-not-found") return "ABSENT";
    throw err;
  }
}

// ---------------------------------------------------------------------------------------------
// inspect and verify
// ---------------------------------------------------------------------------------------------

const EXIT_BY_CLASSIFICATION = { COMPLETE: 0, PURGE_PENDING: 4, INCOMPLETE: 5, FAILED_REVIEW: 6, UNSUPPORTED: 7 } as const;

export async function runAccountStatus(args: readonly string[], io: CliIo): Promise<number> {
  const mode = args[0];
  const head = { tool: "account-status", mode: mode === "inspect" || mode === "verify" ? mode : "unknown" };
  try {
    if (mode === "inspect") return await inspectCommand(args, io, head);
    if (mode === "verify") return await verifyCommand(args, io, head);
    parseArgs(args, "inspect", ["--project", "--out"]); // refuses argv email first, then USAGE
    throw new CliExit(2, "USAGE");
  } catch (err) {
    if (err instanceof CliExit) {
      if (err.exitCode === 1) io.out(JSON.stringify({ ...head, classification: mode === "verify" ? "ERROR" : undefined, result: "ERROR", reason: err.result }));
      else io.err(`REFUSED: ${err.result}`);
      return err.exitCode;
    }
    io.out(JSON.stringify({ ...head, ...(mode === "verify" ? { classification: "ERROR" } : { result: "ERROR" }), reason: errorCode(err) }));
    return 1;
  }
}

async function inspectCommand(args: readonly string[], io: CliIo, head: Record<string, unknown>): Promise<number> {
  const a = parseArgs(args, "inspect", ["--project", "--out"]);
  const s = await openSession(a["--project"] ?? "", "READ_ONLY", io);
  if (path.resolve(a["--out"] ?? "").toLowerCase() !== path.resolve(s.policy.root).toLowerCase()) throw new CliExit(2, "STORAGE_REFUSED");
  const email = await promptEmail(io, "Account email: ");
  let uid: string;
  try {
    uid = (await s.auth.getUserByEmail(email)).uid;
  } catch (err) {
    if ((err as { code?: unknown })?.code === "auth/user-not-found") {
      io.out(JSON.stringify({ ...head, outputSchema: 2, projectId: s.projectId, result: "NO_ACCOUNT" }));
      return 3;
    }
    throw err;
  }
  const correlationId = randomUUID();
  const recordId = deletionRecordId(uid);
  const checkout = toolCheckout(io.repoRoot);
  const nowIso = isoOf(io.nowMillis());
  try {
    s.store.acquireSubjectLock(recordId, correlationId, nowIso);
  } catch (err) {
    mapCorrelationError(err);
  }
  try {
    const user = await s.auth.getUser(uid);
    const r = await readOnly(s.db, (port) => inspectSubject(port, uid, nowIso));
    if (r.unsupported) throw new CliExit(7, "UNSUPPORTED");
    s.store.create({
      format: CORRELATION_FORMAT,
      version: CORRELATION_VERSION,
      correlationId,
      projectId: s.projectId,
      capturedAt: r.observation.observedAt,
      toolCommit: checkout.commit ?? "UNCLEAN",
      subject: { uid, recordId },
      scope: r.scope,
      executionIntent: null,
      execution: null,
      observations: [r.observation],
    });
    io.out(
      JSON.stringify({
        ...head,
        outputSchema: 2,
        toolCommit: checkout.commit ?? "UNCLEAN",
        projectId: s.projectId,
        correlationId,
        correlationFile: correlationFileName(correlationId),
        result: "FOUND",
        account: { emailVerified: user.emailVerified, disabled: user.disabled },
        ...r.output,
        deletionRecord: recordId,
        scopeDigest: scopeDigest(r.scope),
      }),
    );
    return 0;
  } catch (err) {
    s.store.releaseSubjectLock(recordId, correlationId); // only a lock this run created, before its file exists
    if (err instanceof CorrelationError || err instanceof StorageRefusedError) mapCorrelationError(err);
    throw err;
  }
}

async function verifyCommand(args: readonly string[], io: CliIo, head: Record<string, unknown>): Promise<number> {
  const a = parseArgs(args, "verify", ["--project", "--correlation"]);
  const s = await openSession(a["--project"] ?? "", "READ_ONLY", io);
  const correlationId = correlationIdFromPath(s, a["--correlation"] ?? "", io);
  let corr: Correlation;
  try {
    corr = s.store.read(correlationId, s.projectId);
    s.store.assertSubjectLock(corr.subject.recordId, correlationId);
  } catch (err) {
    mapCorrelationError(err);
  }
  const auth = await authStateOf(s.auth, corr.subject.uid);
  const checkout = toolCheckout(io.repoRoot);
  let readinessText: string | null = null;
  if (s.hosted) {
    try {
      const p = path.join(s.policy.root, READINESS_FILE);
      assertSafePath(p, s.policy, io.storageEnv);
      assertProtected(p, s.policy, io.storageEnv);
      readinessText = readFileSync(p, "utf8");
    } catch {
      readinessText = null; // missing or unprotected: NOT_ESTABLISHED (cap), never a pass
    }
  }
  const result = await readOnly(s.db, (port) =>
    verifySubject(port, {
      correlation: corr,
      auth,
      hosted: s.hosted,
      readinessAt: (readTimeMillis) => evaluateReadiness(readinessText, { projectId: s.projectId, readTimeMillis, toolCommit: checkout.commit, indexesHash: checkout.indexesHash }),
    }),
  );
  const classification = result.classification;
  const readiness: Readiness = result.readiness;
  try {
    s.store.update(corr, (c) => ({
      ...c,
      scope: { ...c.scope, serverObserved: result.newServerObserved ? [...c.scope.serverObserved, result.newServerObserved] : c.scope.serverObserved },
      observations: [...c.observations, { ...result.observation, classification, readinessAttestation: readiness.state === "ATTESTED" ? readiness.attestation : null }],
    }));
  } catch (err) {
    mapCorrelationError(err);
  }
  io.out(
    JSON.stringify({
      ...head,
      outputSchema: 4,
      toolCommit: checkout.commit ?? "UNCLEAN",
      projectId: s.projectId,
      correlationId,
      deletionRecord: corr.subject.recordId,
      observedAt: result.observation.observedAt,
      identity: s.hosted ? "VERIFIED" : "EMULATOR",
      readiness: readiness.state === "ATTESTED" ? readiness : readiness.state === "NOT_ESTABLISHED" ? { state: "NOT_ESTABLISHED", reason: readiness.reason } : { state: "EMULATOR" },
      classification,
      evidence: { tier: result.tier, revocation: corr.execution?.revocation ?? null, scope: result.scope, steps: result.steps, attempts: result.attempts, lastErrorCode: result.lastErrorCode },
      coverage: result.coverage,
      checks: result.checks.map((c) => ({ id: c.id, instance: c.instance, status: c.status, reason: c.reason, reads: c.reads })),
      retainedVerified: result.retainedVerified,
      notVerified: result.notVerified,
    }),
  );
  return EXIT_BY_CLASSIFICATION[classification];
}

/** Production I/O for the wrappers: stdout/stderr, the non-echo prompt, real storage; the identity port comes from the wrapper. */
export function systemIo(repoRoot: string, identityPort: (app: App) => IdentityPort): CliIo {
  const ask = createPrompter(process.stdin, process.stderr, process);
  return {
    out: (t) => process.stdout.write(`${t}\n`),
    err: (t) => process.stderr.write(`${t}\n`),
    ask,
    env: process.env,
    storageEnv: systemStorageEnv(),
    identityPort,
    nowMillis: () => Date.now(),
    repoRoot,
  };
}
