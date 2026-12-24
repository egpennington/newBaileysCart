/**
 * WP-D read-only account-status logic (R5 §3.4-3.5, §6, §7; ADR-01 decisions 09 and 12).
 *
 * Pure over a tagged ReadPort: no Firestore or Auth write API is reachable from this module (FORGE
 * structural test). `inspect` captures the subject and the instance identity of its scope before a
 * deletion; `verify` checks, by uid and the effective (never-shrinking) scope only, that the deletion
 * completed: every expected check is accounted for, parent-family absence never makes a child check
 * inapplicable, COMPLETE needs positive server-observed evidence, and a hosted run without a valid
 * readiness attestation is capped at INCOMPLETE.
 */
import { createHash } from "node:crypto";
import { accessModeFor } from "../domain/family.js";
import type { AccessMode } from "../domain/family.js";
import { activeMembersIdentity, isTimeRef } from "../domain/scopeIdentity.js";
import type { ScopeEdge, TimeRef } from "../domain/scopeIdentity.js";
import { REDACTED_UID, deletionRecordId } from "../persistence/deletionIds.js";
import { canonicalJson } from "./correlationStore.js";
import type { Correlation, CorrelationScope, Observation, RecordState, ServerObservedScope } from "./correlationStore.js";
import type { Readiness } from "./readiness.js";

// ---------------------------------------------------------------------------------------------
// Read port (implemented over a read-only Firestore transaction, or by test fakes)
// ---------------------------------------------------------------------------------------------

export type CheckId =
  | "V1" | "V2a" | "V2b" | "V3a" | "V3b" | "V3c" | "V3d"
  | "V4a" | "V4b" | "V4c" | "V4d" | "V4e" | "V4g"
  | "V5a" | "V5b" | "V5c" | "V5d" | "V5e" | "V5f" | "V5g" | "V5h" | "V5i" | "V5j"
  // WP-A family participation Slice 1 (spec r3 §3.8): consent and setup-code records naming the subject.
  | "V5k" | "V5l" | "V5m" | "V5n" | "V5o"
  // WP-A Slice 4 (criterion 41): child accounts' users documents naming the subject as guardian.
  | "V5p"
  // WP-A Slice 5 (MR-RT-1): a child retention cursor naming the subject.
  | "V5q"
  | "V5r"
  | "V6a" | "V6b" | "V6c" | "V6d" | "V6e";

export interface Tag {
  readonly check: CheckId;
  readonly instance: string;
  /** Only the shared consumers allowed by SHARED_READS for this primary check. */
  readonly shared?: readonly CheckId[];
}

export interface DocView {
  readonly id: string;
  readonly exists: boolean;
  get(field: string): unknown;
  keys(): readonly string[];
  readonly createTime: TimeRef | null;
  readonly updateTime: TimeRef | null;
}

export type QuerySpec =
  | { readonly kind: "collection"; readonly path: string; readonly where: readonly (readonly [string, unknown])[] }
  | { readonly kind: "group"; readonly collectionId: string; readonly where: readonly (readonly [string, unknown])[] };

export interface ReadPort {
  /** Document read with an optional field mask. */
  doc(path: string, tag: Tag | null, fields?: readonly string[]): Promise<DocView>;
  /** `where(...).select().limit(1)`: true when at least one document matches. */
  exists(q: QuerySpec, tag: Tag): Promise<boolean>;
  /** Full query (inspect only), optional field mask. */
  list(q: QuerySpec, fields?: readonly string[]): Promise<readonly DocView[]>;
  /** Server read time of the read-only transaction, in milliseconds. */
  readTimeMillis(): number;
}

/** R5 §6.3: the only reads that may count for more than one check. */
export const SHARED_READS: Readonly<Partial<Record<CheckId, readonly CheckId[]>>> = { V2b: ["V2a"], V6b: ["V6a"] };

/** Wraps a port to record every tagged read (execution accounting). */
export class TaggingPort implements ReadPort {
  readonly log: Tag[] = [];
  constructor(private readonly inner: ReadPort) {}
  private record(tag: Tag | null) {
    if (tag !== null) this.log.push(tag);
  }
  async doc(path: string, tag: Tag | null, fields?: readonly string[]) {
    const v = await this.inner.doc(path, tag, fields);
    this.record(tag);
    return v;
  }
  async exists(q: QuerySpec, tag: Tag) {
    const v = await this.inner.exists(q, tag);
    this.record(tag);
    return v;
  }
  list(q: QuerySpec, fields?: readonly string[]) {
    return this.inner.list(q, fields);
  }
  readTimeMillis() {
    return this.inner.readTimeMillis();
  }
}

// ---------------------------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------------------------

const isTimestampLike = (v: unknown): v is { toMillis(): number } => typeof v === "object" && v !== null && typeof (v as { toMillis?: unknown }).toMillis === "function";
export const isoOf = (ms: number) => new Date(ms).toISOString();
const tsIso = (v: unknown): string | null => (isTimestampLike(v) ? isoOf(v.toMillis()) : null);

function recordStateOf(doc: DocView): RecordState {
  if (!doc.exists) return "ABSENT";
  const s = doc.get("state");
  return s === "PENDING" || s === "FAILED_REVIEW" || s === "COMPLETED" ? s : ("UNKNOWN" as RecordState);
}

/** The digest printed by inspect: SHA-256 of the canonical captured scope (no identifiers printed). */
export function scopeDigest(scope: CorrelationScope): string {
  return createHash("sha256").update(canonicalJson(scope)).digest("hex");
}

// ---------------------------------------------------------------------------------------------
// inspect (R5 §3.4)
// ---------------------------------------------------------------------------------------------

export interface InspectOutput {
  readonly role: "OWNER" | "MEMBER_ONLY" | "NONE";
  readonly memberships: { readonly active: number; readonly ended: number };
  readonly ownedFamily: { readonly lifecycleState: string; readonly accessMode: AccessMode; readonly activeMembers: number } | null;
  readonly existingDeletion: "PENDING" | "FAILED_REVIEW" | "COMPLETED" | null;
}

export interface InspectResult {
  readonly output: InspectOutput;
  readonly scope: CorrelationScope;
  readonly observation: Observation;
  readonly unsupported: boolean;
}

export async function inspectSubject(port: ReadPort, uid: string, nowIso: string): Promise<InspectResult> {
  const recordId = deletionRecordId(uid);
  const user = await port.doc(`users/${uid}`, null, ["ownedFamilyId"]);
  const edges = await port.list({ kind: "collection", path: `users/${uid}/memberships`, where: [] }, ["role", "state"]);
  const record = await port.doc(`accountDeletions/${recordId}`, null, ["state", "schemaVersion", "familyIds", "ownedFamilyId", "requestedAt"]);
  const ownedRaw = user.exists ? user.get("ownedFamilyId") : null;
  const ownedFamilyId = typeof ownedRaw === "string" && ownedRaw !== "" ? ownedRaw : null;
  let owned: CorrelationScope["owned"] = null;
  let ownedFamily: InspectOutput["ownedFamily"] = null;
  let others = { count: 0, digest: null as string | null };
  if (ownedFamilyId !== null) {
    const fam = await port.doc(`families/${ownedFamilyId}`, null, ["lifecycleState", "lifecycleRevision", "familyEpoch", "trialEndsAt"]);
    const members = await port.list({ kind: "collection", path: `families/${ownedFamilyId}/members`, where: [["state", "ACTIVE"]] }, []);
    const ident = activeMembersIdentity(
      members.filter((m) => m.updateTime !== null).map((m) => ({ id: m.id, updateTime: m.updateTime as TimeRef })),
      uid,
    );
    others = { count: ident.count, digest: ident.digest };
    const lifecycleState = String(fam.get("lifecycleState"));
    owned = { lifecycleState, lifecycleRevision: Number(fam.get("lifecycleRevision") ?? 0), familyEpoch: Number(fam.get("familyEpoch")) };
    const trialEndsAt = fam.get("trialEndsAt");
    ownedFamily = {
      lifecycleState,
      accessMode: accessModeFor({ lifecycleState, trialEndsAtMillis: isTimestampLike(trialEndsAt) ? trialEndsAt.toMillis() : null }, port.readTimeMillis()),
      activeMembers: ident.count,
    };
  }
  const families: ScopeEdge[] = edges.map((e) => ({
    familyId: e.id,
    edgeRole: String(e.get("role")),
    edgeState: String(e.get("state")),
    edgeCreateTime: e.createTime as TimeRef,
    edgeUpdateTime: e.updateTime as TimeRef,
  }));
  if (!families.every((f) => isTimeRef(f.edgeCreateTime) && isTimeRef(f.edgeUpdateTime))) throw Object.assign(new Error("edge without timestamps"), { code: "UNEXPECTED" });
  const state = recordStateOf(record);
  const requestedAt = record.exists ? tsIso(record.get("requestedAt")) : null;
  const observedAt = isoOf(port.readTimeMillis());
  const serverObserved: ServerObservedScope[] = [];
  const unsupported = record.exists && record.get("schemaVersion") !== 1;
  if ((state === "PENDING" || state === "FAILED_REVIEW") && requestedAt !== null && !unsupported) {
    serverObserved.push(expansionFrom(record, "inspect", observedAt, state, requestedAt));
  }
  const active = families.filter((f) => f.edgeState === "ACTIVE").length;
  void nowIso;
  return {
    output: {
      role: ownedFamilyId !== null ? "OWNER" : families.some((f) => f.edgeState === "ACTIVE") ? "MEMBER_ONLY" : "NONE",
      memberships: { active, ended: families.length - active },
      ownedFamily,
      existingDeletion: state === "ABSENT" || (state as string) === "UNKNOWN" ? null : state,
    },
    scope: {
      families,
      ownedFamilyId,
      owned,
      otherActiveMembers: others.count,
      otherActiveMembersDigest: ownedFamilyId !== null ? others.digest : null,
      serverObserved,
    },
    observation: { source: "inspect", observedAt, recordState: state, recordRequestedAt: requestedAt, classification: null, readinessAttestation: null },
    unsupported,
  };
}

function expansionFrom(record: DocView, source: ServerObservedScope["source"], observedAt: string, state: "PENDING" | "FAILED_REVIEW", requestedAt: string): ServerObservedScope {
  const ids = record.get("familyIds");
  const owned = record.get("ownedFamilyId");
  return {
    observedAt,
    source,
    recordRequestedAt: requestedAt,
    recordState: state,
    familyIds: Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string") : [],
    ownedFamilyId: typeof owned === "string" && owned !== "" ? owned : null,
  };
}

// ---------------------------------------------------------------------------------------------
// verify (R5 §6-7)
// ---------------------------------------------------------------------------------------------

export type CheckStatus = "PASS" | "FAIL" | "PENDING" | "REVIEW" | "NOT_APPLICABLE";
export interface CheckResult {
  readonly id: CheckId;
  readonly instance: string;
  readonly status: CheckStatus;
  readonly reason: string;
  reads: number;
}
export type Classification = "COMPLETE" | "PURGE_PENDING" | "INCOMPLETE" | "FAILED_REVIEW" | "UNSUPPORTED";
export type Tier = "SERVER_OBSERVED" | "RECEIPT_ONLY" | "INTENT_ONLY" | "NONE";
export type AuthState = "ABSENT" | "PRESENT" | "DISABLED";

export interface VerifyInput {
  readonly correlation: Correlation;
  readonly auth: AuthState;
  /** Hosted runs: evaluates the readiness attestation at the transaction's read time (R5 §2.2). */
  readonly readinessAt: (readTimeMillis: number) => Readiness;
  readonly hosted: boolean;
}

export interface VerifyResult {
  readonly classification: Classification;
  readonly tier: Tier;
  readonly scope: "ESTABLISHED" | "NOT_ESTABLISHED";
  readonly checks: readonly CheckResult[];
  readonly coverage: { readonly expected: number; readonly reported: number };
  readonly capped: boolean;
  readonly readiness: Readiness;
  readonly observation: Observation;
  readonly newServerObserved: ServerObservedScope | null;
  readonly retainedVerified: readonly { readonly category: string; readonly count: number }[];
  readonly notVerified: readonly { readonly category: string; readonly reason: string }[];
  readonly steps: Record<string, unknown> | null;
  readonly attempts: number | null;
  readonly lastErrorCode: string | null;
}

export class CoverageError extends Error {
  readonly code = "CHECK_COVERAGE_INCOMPLETE";
  constructor(readonly detail: string) {
    super("CHECK_COVERAGE_INCOMPLETE");
  }
}

const G_CHECKS: readonly CheckId[] = ["V1", "V2a", "V2b", "V3a", "V3b", "V3c", "V3d", "V4e", "V4g", "V5a", "V5b", "V5c", "V5d", "V5e", "V5f", "V5g", "V5h", "V5i", "V5j", "V5k", "V5l", "V5m", "V5n", "V5o", "V5p", "V5q", "V5r"];
const F_CHECKS: readonly CheckId[] = ["V4a", "V4b", "V4c", "V4d"];
const O_CHECKS: readonly CheckId[] = ["V6a", "V6b", "V6c", "V6d", "V6e"];
const REVIEW_CHECKS: ReadonlySet<CheckId> = new Set(["V2b", "V6a", "V5i", "V6d"]);
/** R5 §6.2: the only NOT_APPLICABLE reasons; every other check never reports NOT_APPLICABLE. */
const NA_REASONS: Readonly<Partial<Record<CheckId, readonly string[]>>> = {
  V6a: ["RETENTION_REMOVED_VERIFIED"],
  V6b: ["PURGE_NOT_DONE", "PLACEHOLDER_ABSENT_VERIFIED"],
};
const PLACEHOLDER_KEYS = ["closureCaseId", "contentPurgedAt", "familyEpoch", "lifecycleRevision", "lifecycleState", "ownerUid", "schemaVersion"];
const BILLING_IDENTIFYING = ["ownerUid", "uid", "purchaseToken", "purchaseRef"];

/** Effective scope (R5 §4.2): captured families ∪ every server-observed expansion, in first-seen order. */
export function effectiveScope(scope: CorrelationScope, extra: ServerObservedScope | null): { families: string[]; owned: string[] } {
  const families: string[] = [];
  const owned: string[] = [];
  const add = (list: string[], id: string | null) => {
    if (id !== null && !list.includes(id)) list.push(id);
  };
  for (const f of scope.families) add(families, f.familyId);
  const observed = extra ? [...scope.serverObserved, extra] : scope.serverObserved;
  for (const so of observed) for (const id of so.familyIds) add(families, id);
  for (const f of scope.families) if (f.edgeRole === "OWNER") add(owned, f.familyId);
  add(owned, scope.ownedFamilyId);
  for (const so of observed) add(owned, so.ownedFamilyId);
  for (const id of owned) add(families, id);
  return { families, owned };
}

/** The expected set E, computed from the scope only, before evaluation (R5 §6.2). */
export function expectedInventory(families: readonly string[], owned: readonly string[]): { id: CheckId; instance: string }[] {
  const e: { id: CheckId; instance: string }[] = G_CHECKS.map((id) => ({ id, instance: "G" }));
  families.forEach((_, i) => F_CHECKS.forEach((id) => e.push({ id, instance: `F${i + 1}` })));
  owned.forEach((_, j) => O_CHECKS.forEach((id) => e.push({ id, instance: `O${j + 1}` })));
  return e;
}

interface OwnedFacts {
  familyAbsent: boolean;
  billingAbsent: boolean;
  jobAbsent: boolean;
}

/** Execution accounting (R5 §6.3). Throws CoverageError on any inconsistency. */
export function validateCoverage(expected: readonly { id: CheckId; instance: string }[], results: CheckResult[], log: readonly Tag[], ownedFacts: ReadonlyMap<string, OwnedFacts>): void {
  const key = (id: string, inst: string) => `${id}@${inst}`;
  const exp = new Set(expected.map((x) => key(x.id, x.instance)));
  const seen = new Set<string>();
  for (const r of results) {
    const k = key(r.id, r.instance);
    if (seen.has(k)) throw new CoverageError(`DUPLICATE:${r.id}`);
    seen.add(k);
    if (!exp.has(k)) throw new CoverageError(`UNEXPECTED:${r.id}`);
  }
  if (seen.size !== exp.size) throw new CoverageError("MISSING");
  const counts = new Map<string, number>();
  for (const t of log) {
    if (!exp.has(key(t.check, t.instance))) throw new CoverageError(`READ_OUTSIDE_INVENTORY:${t.check}`);
    const allowed = SHARED_READS[t.check] ?? [];
    for (const s of t.shared ?? []) {
      if (!allowed.includes(s) || !exp.has(key(s, t.instance))) throw new CoverageError(`SHARED_OUTSIDE_TABLE:${t.check}`);
    }
    for (const c of [t.check, ...(t.shared ?? [])]) counts.set(key(c, t.instance), (counts.get(key(c, t.instance)) ?? 0) + 1);
  }
  const byKey = new Map(results.map((r) => [key(r.id, r.instance), r]));
  for (const r of results) {
    r.reads = counts.get(key(r.id, r.instance)) ?? 0;
    if (r.status === "NOT_APPLICABLE") {
      if (!(NA_REASONS[r.id] ?? []).includes(r.reason)) throw new CoverageError(`NA_REASON:${r.id}`);
      if (r.reads < 1) throw new CoverageError(`NA_WITHOUT_READ:${r.id}`);
      const f = ownedFacts.get(r.instance);
      if (r.id === "V6a") {
        const ok = f?.jobAbsent && f.familyAbsent && f.billingAbsent && ["V6c", "V6d", "V6e"].every((c) => byKey.get(key(c, r.instance))?.status === "PASS");
        if (!ok) throw new CoverageError("NA_CONDITION:V6a");
      }
      if (r.id === "V6b") {
        const ok =
          r.reason === "PLACEHOLDER_ABSENT_VERIFIED"
            ? f?.familyAbsent === true && f.billingAbsent === true
            : f?.familyAbsent === false && byKey.get(key("V6a", r.instance))?.reason !== "PURGE_DONE";
        if (!ok) throw new CoverageError("NA_CONDITION:V6b");
      }
    } else if (r.reads < 1) {
      throw new CoverageError(`NO_READ:${r.id}`);
    }
    if (r.status === "REVIEW" && !REVIEW_CHECKS.has(r.id)) throw new CoverageError(`REVIEW_NOT_ALLOWED:${r.id}`);
  }
}

export async function verifySubject(rawPort: ReadPort, input: VerifyInput): Promise<VerifyResult> {
  const port = new TaggingPort(rawPort);
  const c = input.correlation;
  const uid = c.subject.uid;
  const results: CheckResult[] = [];
  const put = (id: CheckId, instance: string, status: CheckStatus, reason: string) => results.push({ id, instance, status, reason, reads: 0 });
  const G = "G";
  let unsupported = false;

  // V1 (Auth was read before the transaction by the caller)
  port.log.push({ check: "V1", instance: G });
  put("V1", G, input.auth === "ABSENT" ? "PASS" : "FAIL", input.auth === "ABSENT" ? "AUTH_ABSENT" : input.auth === "DISABLED" ? "AUTH_DISABLED_ONLY" : "AUTH_PRESENT");

  // V2b record (shared with V2a)
  const record = await port.doc(`accountDeletions/${c.subject.recordId}`, { check: "V2b", instance: G, shared: ["V2a"] }, [
    "state", "schemaVersion", "steps", "attempts", "lastErrorCode", "dueBy", "requestedAt", "familyIds", "ownedFamilyId",
  ]);
  const readTime = port.readTimeMillis();
  const observedAt = isoOf(readTime);
  const state = recordStateOf(record);
  if (record.exists && record.get("schemaVersion") !== 1) unsupported = true;
  const requestedAt = record.exists ? tsIso(record.get("requestedAt")) : null;
  const newServerObserved =
    (state === "PENDING" || state === "FAILED_REVIEW") && requestedAt !== null && !unsupported ? expansionFrom(record, "verify", observedAt, state, requestedAt) : null;

  // Effective scope and the expected inventory, fixed before any other check runs.
  const eff = effectiveScope(c.scope, newServerObserved);
  const expected = expectedInventory(eff.families, eff.owned);

  // V2a evidence tier
  const prior = c.observations.some((o) => o.recordState !== "ABSENT" && (o.recordState as string) !== "UNKNOWN" && o.recordRequestedAt !== null);
  const tier: Tier =
    (state !== "ABSENT" && (state as string) !== "UNKNOWN" && requestedAt !== null) || prior || c.scope.serverObserved.length > 0
      ? "SERVER_OBSERVED"
      : c.execution !== null
        ? "RECEIPT_ONLY"
        : c.executionIntent !== null && c.executionIntent.resolution === null
          ? "INTENT_ONLY"
          : "NONE";
  put("V2a", G, tier === "SERVER_OBSERVED" ? "PASS" : "FAIL", tier === "SERVER_OBSERVED" ? "SERVER_OBSERVED" : tier === "NONE" ? "NO_EXECUTION_EVIDENCE" : "NO_SERVER_EXECUTION_EVIDENCE");

  // V2b status, including requestedAt consistency across every observation and expansion
  const seenRequested = new Set<string>([
    ...c.observations.map((o) => o.recordRequestedAt).filter((x): x is string => x !== null),
    ...c.scope.serverObserved.map((s) => s.recordRequestedAt),
    ...(requestedAt !== null ? [requestedAt] : []),
  ]);
  if (seenRequested.size > 1) put("V2b", G, "REVIEW", "RECORD_MISMATCH");
  else if (state === "COMPLETED") put("V2b", G, "PASS", "RECORD_COMPLETED");
  else if (state === "PENDING") put("V2b", G, "FAIL", "DELETION_IN_PROGRESS");
  else if (state === "FAILED_REVIEW") put("V2b", G, "REVIEW", "RECORD_FAILED_REVIEW");
  else if (state === "ABSENT") put("V2b", G, tier === "SERVER_OBSERVED" ? "PASS" : "FAIL", tier === "SERVER_OBSERVED" ? "ABSENT_AFTER_EVIDENCE" : "RECORD_ABSENT_NO_EVIDENCE");
  else put("V2b", G, "FAIL", "RECORD_STATE_UNKNOWN");

  // V3: the subject's own documents
  const absent = async (id: CheckId, p: string, reason: string) => put(id, G, (await port.doc(p, { check: id, instance: G }, [])).exists ? "FAIL" : "PASS", reason);
  await absent("V3a", `users/${uid}`, "USER_DOCUMENT");
  await absent("V3b", `trialLedger/${uid}`, "TRIAL_LEDGER");
  await absent("V3c", `invitePreviewThrottles/${uid}`, "PREVIEW_THROTTLE");
  const ownEdges = await port.exists({ kind: "collection", path: `users/${uid}/memberships`, where: [] }, { check: "V3d", instance: G });
  put("V3d", G, ownEdges ? "FAIL" : "PASS", "OWN_MEMBERSHIPS");

  // V4: per family in the effective scope; never NOT_APPLICABLE (orphans are checked too)
  for (const [i, fid] of eff.families.entries()) {
    const inst = `F${i + 1}`;
    const member = await port.doc(`families/${fid}/members/${uid}`, { check: "V4a", instance: inst }, []);
    put("V4a", inst, member.exists ? "FAIL" : "PASS", "OWN_MEMBER_DOCUMENT");
    const q = (field: string): QuerySpec => ({ kind: "collection", path: `families/${fid}/items`, where: [[field, uid]] });
    put("V4b", inst, (await port.exists(q("createdBy"), { check: "V4b", instance: inst })) ? "FAIL" : "PASS", "ITEM_CREATED_BY");
    put("V4c", inst, (await port.exists(q("lastActorUid"), { check: "V4c", instance: inst })) ? "FAIL" : "PASS", "ITEM_LAST_ACTOR");
    const inv = await port.exists({ kind: "collection", path: `families/${fid}/members`, where: [["invitedBy", uid]] }, { check: "V4d", instance: inst });
    put("V4d", inst, inv ? "FAIL" : "PASS", "MEMBER_INVITED_BY");
  }

  // V4e, V4g: uid-wide, both invitedBy locations (need the collection-group indexes; any error is ERROR)
  const e4 = await port.exists({ kind: "group", collectionId: "memberships", where: [["invitedBy", uid]] }, { check: "V4e", instance: G });
  put("V4e", G, e4 ? "FAIL" : "PASS", e4 ? "REVERSE_EDGE_INVITER" : "NO_REVERSE_EDGE_INVITER");
  const g4 = await port.exists({ kind: "group", collectionId: "members", where: [["invitedBy", uid]] }, { check: "V4g", instance: G });
  put("V4g", G, g4 ? "FAIL" : "PASS", g4 ? "REVERSE_MEMBER_INVITER" : "NO_REVERSE_MEMBER_INVITER");

  // V6 first (V5h/V5j PENDING rules depend on purge state); per owned family
  const ownedFacts = new Map<string, OwnedFacts>();
  let anyPurgePending = false;
  for (const [j, fid] of eff.owned.entries()) {
    const inst = `O${j + 1}`;
    const job = await port.doc(`purgeJobs/${fid}`, { check: "V6a", instance: inst }, ["state", "completedAt", "dueBy", "schemaVersion", "edgesScrubbedAt", "edgesScrubbed"]);
    const family = await port.doc(`families/${fid}`, { check: "V6b", instance: inst, shared: ["V6a"] });
    const billing = await port.doc(`familyBilling/${fid}`, { check: "V6b", instance: inst, shared: ["V6a"] });
    const facts: OwnedFacts = { familyAbsent: !family.exists, billingAbsent: !billing.exists, jobAbsent: !job.exists };
    ownedFacts.set(inst, facts);
    // job state
    let jobState: "DONE" | "PENDING_DUE" | "OVERDUE" | "FAILED_REVIEW" | "ABSENT" | "MALFORMED";
    if (!job.exists) jobState = "ABSENT";
    else {
      if (job.get("schemaVersion") !== 1) unsupported = true;
      const s = job.get("state");
      const at = job.get("edgesScrubbedAt");
      const n = job.get("edgesScrubbed");
      if ((at !== undefined && !isTimestampLike(at)) || (n !== undefined && !Number.isSafeInteger(n))) unsupported = true; // malformed attestation
      if (s === "DONE") jobState = isTimestampLike(job.get("completedAt")) ? "DONE" : "MALFORMED";
      else if (s === "FAILED_REVIEW") jobState = "FAILED_REVIEW";
      else if (s === "PENDING") {
        const due = job.get("dueBy");
        jobState = isTimestampLike(due) && readTime <= due.toMillis() ? "PENDING_DUE" : "OVERDUE";
      } else jobState = "MALFORMED";
    }
    if (jobState === "PENDING_DUE") anyPurgePending = true;
    const pendingOr = (failReason: string): [CheckStatus, string] => (jobState === "PENDING_DUE" ? ["PENDING", "PURGE_PENDING"] : ["FAIL", failReason]);
    // V6c content (never NOT_APPLICABLE; orphans count)
    let content = false;
    for (const sub of ["items", "listItems", "listMeta", "members"]) {
      if (await port.exists({ kind: "collection", path: `families/${fid}/${sub}`, where: [] }, { check: "V6c", instance: inst })) content = true;
    }
    if (content) put("V6c", inst, ...pendingOr("PURGE_RESIDUE"));
    else put("V6c", inst, "PASS", "CONTENT_ABSENT");
    // V6d family-scoped references, including billing bindings (REVIEW)
    const invites = await port.exists({ kind: "collection", path: "invites", where: [["familyId", fid]] }, { check: "V6d", instance: inst });
    const tokens = await port.exists({ kind: "collection", path: "confirmationTokens", where: [["familyId", fid]] }, { check: "V6d", instance: inst });
    const pointer = await port.doc(`lifecycleConfirmations/${fid}`, { check: "V6d", instance: inst }, []);
    const bound = await port.exists({ kind: "collection", path: "purchaseBindings", where: [["familyId", fid]] }, { check: "V6d", instance: inst });
    if (bound) put("V6d", inst, "REVIEW", "BILLING_BINDING_PRESENT");
    else if (invites || tokens || pointer.exists) put("V6d", inst, ...pendingOr("FAMILY_REFERENCE_RESIDUE"));
    else put("V6d", inst, "PASS", "FAMILY_REFERENCES_ABSENT");
    // V6e lifecycle records redacted or absent (never NOT_APPLICABLE)
    const caseId = family.exists ? family.get("closureCaseId") : null;
    const lifecycleDocs = [await port.doc(`reservationCases/${fid}`, { check: "V6e", instance: inst }, ["ownerUid"])];
    if (typeof caseId === "string" && caseId !== "") {
      lifecycleDocs.push(await port.doc(`closureCases/${caseId}`, { check: "V6e", instance: inst }, ["ownerUid"]));
      lifecycleDocs.push(await port.doc(`ownershipReleaseAudits/${caseId}`, { check: "V6e", instance: inst }, ["ownerUid"]));
    }
    const unredacted = lifecycleDocs.some((d) => d.exists && d.get("ownerUid") !== REDACTED_UID);
    if (unredacted) put("V6e", inst, ...pendingOr("LIFECYCLE_RECORD_NOT_REDACTED"));
    else put("V6e", inst, "PASS", "LIFECYCLE_RECORDS_REDACTED_OR_ABSENT");
    // V6b placeholder minimal (only after DONE) or directly observed absent
    if (!family.exists) {
      if (billing.exists) put("V6b", inst, "FAIL", "FAMILY_BILLING_WITHOUT_FAMILY");
      else put("V6b", inst, "NOT_APPLICABLE", "PLACEHOLDER_ABSENT_VERIFIED");
    } else if (jobState !== "DONE") {
      put("V6b", inst, "NOT_APPLICABLE", "PURGE_NOT_DONE");
    } else {
      const keys = [...family.keys()].sort();
      if (family.get("schemaVersion") !== 1) unsupported = true;
      const minimal =
        canonicalJson(keys) === canonicalJson(PLACEHOLDER_KEYS) &&
        family.get("ownerUid") === REDACTED_UID &&
        family.get("lifecycleState") === "DELETION_PENDING" &&
        isTimestampLike(family.get("contentPurgedAt"));
      // IMP-4: the NOT_OFFERED record always carries purchaseRef: null; an identifying field must hold no value.
      const billingClean = !billing.exists || BILLING_IDENTIFYING.every((k) => billing.get(k) === undefined || billing.get(k) === null);
      put("V6b", inst, minimal && billingClean ? "PASS" : "FAIL", minimal && billingClean ? "PLACEHOLDER_MINIMAL" : "PLACEHOLDER_NOT_MINIMAL");
    }
    // V6a purge job (evaluated last: its NOT_APPLICABLE needs V6c, V6d and V6e PASS)
    const passed = (id: CheckId) => results.find((r) => r.id === id && r.instance === inst)?.status === "PASS";
    if (jobState === "DONE") put("V6a", inst, "PASS", "PURGE_DONE");
    else if (jobState === "PENDING_DUE") put("V6a", inst, "PENDING", "PURGE_PENDING");
    else if (jobState === "OVERDUE") put("V6a", inst, "FAIL", "PURGE_OVERDUE");
    else if (jobState === "FAILED_REVIEW") put("V6a", inst, "REVIEW", "PURGE_FAILED_REVIEW");
    else if (jobState === "MALFORMED") put("V6a", inst, "FAIL", "PURGE_JOB_MALFORMED");
    else if (!facts.familyAbsent) put("V6a", inst, "FAIL", "PURGE_JOB_MISSING");
    else if (facts.billingAbsent && passed("V6c") && passed("V6d") && passed("V6e")) put("V6a", inst, "NOT_APPLICABLE", "RETENTION_REMOVED_VERIFIED");
    else put("V6a", inst, "FAIL", "PURGE_EVIDENCE_MISSING");
  }

  // V5: global references
  const anyQ = async (id: CheckId, path: string, field: string) => port.exists({ kind: "collection", path, where: [[field, uid]] }, { check: id, instance: G });
  put("V5a", G, (await anyQ("V5a", "invites", "createdBy")) ? "FAIL" : "PASS", "INVITES_CREATED");
  put("V5b", G, (await anyQ("V5b", "invites", "consumedBy")) ? "FAIL" : "PASS", "INVITES_CONSUMED");
  put("V5c", G, (await anyQ("V5c", "idempotency", "actorUid")) ? "FAIL" : "PASS", "OWN_OPERATION_RECORDS");
  put("V5d", G, (await anyQ("V5d", "confirmationTokens", "uid")) ? "FAIL" : "PASS", "CONFIRMATION_TOKENS");
  put("V5e", G, (await anyQ("V5e", "families", "ownerUid")) ? "FAIL" : "PASS", "FAMILY_OWNER_FIELD");
  put("V5f", G, (await anyQ("V5f", "closureCases", "ownerUid")) ? "FAIL" : "PASS", "CLOSURE_CASE_OWNER_FIELD");
  put("V5g", G, (await anyQ("V5g", "ownershipReleaseAudits", "ownerUid")) ? "FAIL" : "PASS", "RELEASE_AUDIT_OWNER_FIELD");
  const h = await anyQ("V5h", "lifecycleConfirmations", "ownerUid");
  put("V5h", G, h ? (anyPurgePending ? "PENDING" : "FAIL") : "PASS", h ? (anyPurgePending ? "PURGE_PENDING" : "CONFIRMATION_POINTER_RESIDUE") : "CONFIRMATION_POINTER_ABSENT");
  const iBind = await anyQ("V5i", "purchaseBindings", "ownerUid");
  put("V5i", G, iBind ? "REVIEW" : "PASS", iBind ? "BILLING_BINDING_PRESENT" : "BILLING_BINDING_ABSENT");
  const j = await anyQ("V5j", "reservationCases", "ownerUid");
  put("V5j", G, j ? (anyPurgePending ? "PENDING" : "FAIL") : "PASS", j ? (anyPurgePending ? "PURGE_PENDING" : "RESERVATION_CASE_RESIDUE") : "RESERVATION_CASE_ABSENT");
  // WP-A Slice 1: the cleanup scrubs these in deleteAccountData (scrubChildRecords); any residue FAILs.
  put("V5k", G, (await anyQ("V5k", "consents", "guardianUid")) ? "FAIL" : "PASS", "CONSENT_GUARDIAN_FIELD");
  put("V5l", G, (await anyQ("V5l", "consents", "childUid")) ? "FAIL" : "PASS", "CONSENT_CHILD_FIELD");
  put("V5m", G, (await anyQ("V5m", "childSetupCodes", "guardianUid")) ? "FAIL" : "PASS", "SETUP_CODE_GUARDIAN_FIELD");
  put("V5n", G, (await anyQ("V5n", "childSetupCodes", "childUid")) ? "FAIL" : "PASS", "SETUP_CODE_CHILD_FIELD");
  put("V5o", G, (await anyQ("V5o", "childSetupCodes", "claim.uid")) ? "FAIL" : "PASS", "SETUP_CODE_CLAIM_FIELD");
  put("V5p", G, (await anyQ("V5p", "users", "guardianUid")) ? "FAIL" : "PASS", "CHILD_GUARDIAN_FIELD");
  put("V5q", G, (await anyQ("V5q", "childRetentionCursors", "afterId")) ? "FAIL" : "PASS", "RETENTION_CURSOR_FIELD");
  // WP-A Slice 5 (CM-S5-04): a guardian's support export request naming the account as the child.
  put("V5r", G, (await anyQ("V5r", "users", "supportExportRequest.childUid")) ? "FAIL" : "PASS", "SUPPORT_REQUEST_CHILD_FIELD");

  // Execution accounting before any classification
  validateCoverage(expected, results, port.log, ownedFacts);

  // Scope establishment (R5 §6.2)
  const established =
    c.execution?.revocation === "REVOKED" ||
    c.scope.serverObserved.length > 0 ||
    newServerObserved !== null ||
    (state === "ABSENT" && c.execution === null && !c.observations.some((o) => o.recordState !== "ABSENT"));

  // Classification (R5 §7.1)
  const statuses = results.map((r) => r.status);
  let classification: Classification;
  if (unsupported) classification = "UNSUPPORTED";
  else if (statuses.includes("REVIEW")) classification = "FAILED_REVIEW";
  else if (statuses.includes("FAIL") || !established) classification = "INCOMPLETE";
  else if (statuses.includes("PENDING")) classification = "PURGE_PENDING";
  else classification = "COMPLETE";
  // Readiness cap (hosted): the one place it is applied; never subject evidence (I-8).
  const readiness: Readiness = input.hosted ? input.readinessAt(readTime) : { state: "EMULATOR" };
  const capped = input.hosted && readiness.state !== "ATTESTED" && (classification === "COMPLETE" || classification === "PURGE_PENDING");
  if (capped) classification = "INCOMPLETE";

  const ownedCount = eff.owned.length;
  const retainedVerified: { category: string; count: number }[] = [];
  const placeholders = results.filter((r) => r.id === "V6b" && r.status === "PASS").length;
  if (placeholders > 0) retainedVerified.push({ category: "CLOSED_FAMILY_PLACEHOLDER", count: placeholders });
  const done = results.filter((r) => r.id === "V6a" && r.reason === "PURGE_DONE").length;
  if (done > 0) retainedVerified.push({ category: "PURGE_JOB_DONE", count: done });
  if (ownedCount > 0 && results.filter((r) => r.id === "V6e" && r.status === "PASS").length > 0) retainedVerified.push({ category: "LIFECYCLE_RECORDS_REDACTED", count: results.filter((r) => r.id === "V6e" && r.status === "PASS").length });
  const attributionNulled = results.filter((r) => (r.id === "V4b" || r.id === "V4c") && r.status === "PASS").length;
  if (attributionNulled > 0) retainedVerified.push({ category: "MEMBER_FAMILY_ITEM_ATTRIBUTION_NULLED", count: attributionNulled });
  if (state === "COMPLETED") retainedVerified.push({ category: "COMPLETED_DELETION_RECORD", count: 1 });

  const fieldsSteps = record.exists ? record.get("steps") : null;
  return {
    classification,
    tier,
    scope: established ? "ESTABLISHED" : "NOT_ESTABLISHED",
    checks: results,
    coverage: { expected: expected.length, reported: results.length },
    capped,
    readiness,
    observation: { source: "verify", observedAt, recordState: state, recordRequestedAt: requestedAt, classification, readinessAttestation: readiness.state === "ATTESTED" ? readiness.attestation : null },
    newServerObserved,
    retainedVerified,
    notVerified: [
      { category: "TRIAL_ELIGIBILITY_RECORDS", reason: "KEY_REQUIRED" },
      { category: "OTHER_MEMBERS_IDEMPOTENCY", reason: "NO_SUBJECT_LINK" },
      { category: "CLOUD_LOGGING", reason: "OUTSIDE_FIRESTORE" },
      { category: "SUPPORT_MAILBOX", reason: "OUTSIDE_SYSTEM" },
      { category: "DELETION_LOG", reason: "D_DEL_4_DEFERRED" },
    ],
    steps: typeof fieldsSteps === "object" && fieldsSteps !== null ? (fieldsSteps as Record<string, unknown>) : null,
    attempts: record.exists && Number.isSafeInteger(record.get("attempts")) ? (record.get("attempts") as number) : null,
    lastErrorCode: record.exists && typeof record.get("lastErrorCode") === "string" && /^[A-Za-z0-9_/.-]{1,64}$/.test(record.get("lastErrorCode") as string) ? (record.get("lastErrorCode") as string) : null,
  };
}
