/**
 * WP-D verification logic over an in-memory read port (D1). Covers precedence, REVIEW mapping,
 * fail-closed reads, missing indexes, coverage accounting (A-39, A-48 a-e), the readiness cap
 * (A-49 a-g) and correlation validation. Assertion messages that name a negative control are its
 * mutation-specific detector (CQ-NCI-01).
 */
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";
import { CoverageError, effectiveScope, expectedInventory, validateCoverage, verifySubject } from "../../src/ops/accountStatus.js";
import type { CheckResult, DocView, QuerySpec, ReadPort, Tag } from "../../src/ops/accountStatus.js";
import { CORRELATION_FORMAT, CorrelationError, canonicalJson, seal, validateCorrelation } from "../../src/ops/correlationStore.js";
import type { Correlation } from "../../src/ops/correlationStore.js";
import { MAX_ATTESTATION_AGE_MS, evaluateReadiness } from "../../src/ops/readiness.js";
import type { Readiness } from "../../src/ops/readiness.js";
import { deletionRecordId } from "../../src/persistence/deletionIds.js";

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const UID = "subj-1";
const ts = (ms: number) => ({ toMillis: () => ms });

class FakePort implements ReadPort {
  readonly docs = new Map<string, Record<string, unknown>>();
  failOn: { check: string; code: number } | null = null;
  constructor(readonly readTime = NOW) {}
  set(p: string, d: Record<string, unknown>) {
    this.docs.set(p, d);
    return this;
  }
  private fail(tag: Tag | null) {
    if (this.failOn && tag?.check === this.failOn.check) throw Object.assign(new Error("injected"), { code: this.failOn.code });
  }
  async doc(p: string, tag: Tag | null): Promise<DocView> {
    this.fail(tag);
    const d = this.docs.get(p);
    return { id: p.split("/").pop() ?? "", exists: d !== undefined, get: (f) => d?.[f], keys: () => Object.keys(d ?? {}), createTime: { s: 1, n: 0 }, updateTime: { s: 1, n: 0 } };
  }
  private matches(q: QuerySpec) {
    return [...this.docs.entries()].filter(([p, d]) => {
      const parts = p.split("/");
      const parent = parts.slice(0, -1).join("/");
      const okPath = q.kind === "collection" ? parent === q.path : parts[parts.length - 2] === q.collectionId;
      return okPath && q.where.every(([f, v]) => d[f] === v);
    });
  }
  async exists(q: QuerySpec, tag: Tag) {
    this.fail(tag);
    return this.matches(q).length > 0;
  }
  async list(q: QuerySpec) {
    return this.matches(q).map(([p, d]) => ({ id: p.split("/").pop() ?? "", exists: true, get: (f: string) => d[f], keys: () => Object.keys(d), createTime: { s: 1, n: 0 }, updateTime: { s: 1, n: 0 } }));
  }
  readTimeMillis() {
    return this.readTime;
  }
}

function corr(over: Partial<Correlation> = {}, scope: Partial<Correlation["scope"]> = {}): Correlation {
  return seal({
    format: CORRELATION_FORMAT,
    version: 4,
    correlationId: "11111111-2222-4333-8444-555555555555",
    projectId: "demo-x",
    capturedAt: new Date(NOW - 60_000).toISOString(),
    toolCommit: "a".repeat(40),
    subject: { uid: UID, recordId: deletionRecordId(UID) },
    scope: { families: [], ownedFamilyId: null, owned: null, otherActiveMembers: 0, otherActiveMembersDigest: null, serverObserved: [], ...scope },
    executionIntent: null,
    execution: null,
    observations: [],
    ...over,
  });
}
const NONCE = "99999999-8888-4777-8666-555555555555";
/** A correlation whose bound delete committed (REVOKED): its scope is established (R5 §6.2). */
const revoked = (scope: Partial<Correlation["scope"]> = {}) =>
  corr(
    {
      executionIntent: { at: new Date(NOW - 30_000).toISOString(), writer: "delete-account", toolCommit: "a".repeat(40), nonce: NONCE, resolution: null },
      execution: { at: new Date(NOW - 20_000).toISOString(), nonce: NONCE, revocation: "REVOKED", processing: "COMPLETED", remoteWrites: "OCCURRED", failure: null, recordId: deletionRecordId(UID) },
    },
    scope,
  );
const completedRecord = (port: FakePort) =>
  port.set(`accountDeletions/${deletionRecordId(UID)}`, { state: "COMPLETED", requestedAt: ts(NOW - 3_600_000), schemaVersion: 1 });
const emulatorRun = (c: Correlation, port: FakePort) => verifySubject(port, { correlation: c, auth: "ABSENT", hosted: false, readinessAt: () => ({ state: "EMULATOR" }) });

describe("WP-D verify: classification over a fake port", () => {
  test("member, record COMPLETED, nothing left: COMPLETE with full coverage", async () => {
    const r = await emulatorRun(revoked(), completedRecord(new FakePort()));
    assert.equal(r.classification, "COMPLETE");
    assert.equal(r.coverage.expected, r.coverage.reported);
    assert.ok(r.checks.every((c) => c.reads >= 1), "every check executed at least one read");
  });

  test("purge job FAILED_REVIEW: REVIEW status, FAILED_REVIEW classification (NC-D58 detector)", async () => {
    const port = completedRecord(new FakePort()).set("purgeJobs/F1", { state: "FAILED_REVIEW", schemaVersion: 1 }).set("families/F1", { ownerUid: "redacted", lifecycleState: "DELETION_PENDING" });
    const c = corr({}, { families: [{ familyId: "F1", edgeRole: "OWNER", edgeState: "RELEASED", edgeCreateTime: { s: 1, n: 0 }, edgeUpdateTime: { s: 1, n: 0 } }] });
    const r = await emulatorRun(c, port);
    assert.ok(r.checks.some((x) => x.id === "V6a" && x.status === "REVIEW"));
    assert.equal(r.classification, "FAILED_REVIEW", "REVIEW classifies FAILED_REVIEW (NC-D58 detector)");
  });

  test("billing bindings, by owner and by family, are REVIEW (V5i and V6d) (FINAL-02)", async () => {
    const port = completedRecord(new FakePort()).set("purchaseBindings/b1", { ownerUid: UID }).set("purchaseBindings/b2", { familyId: "F1" }).set("purgeJobs/F1", { state: "DONE", completedAt: ts(NOW - 1), schemaVersion: 1 });
    const c = corr({}, { families: [{ familyId: "F1", edgeRole: "OWNER", edgeState: "RELEASED", edgeCreateTime: { s: 1, n: 0 }, edgeUpdateTime: { s: 1, n: 0 } }] });
    const r = await emulatorRun(c, port);
    assert.ok(r.checks.some((x) => x.id === "V5i" && x.status === "REVIEW"));
    assert.ok(r.checks.some((x) => x.id === "V6d" && x.status === "REVIEW"));
    assert.equal(r.classification, "FAILED_REVIEW");
  });

  test("precedence: UNSUPPORTED beats REVIEW beats FAIL", async () => {
    const port = new FakePort().set(`accountDeletions/${deletionRecordId(UID)}`, { state: "FAILED_REVIEW", requestedAt: ts(NOW), schemaVersion: 2 });
    assert.equal((await emulatorRun(corr(), port)).classification, "UNSUPPORTED");
  });

  test("A-18: a read failure (PERMISSION_DENIED, UNAVAILABLE) is an error, never a classification (NC-D7 detector)", async () => {
    for (const code of [7, 14, 4]) {
      const port = completedRecord(new FakePort());
      port.failOn = { check: "V5c", code };
      await assert.rejects(emulatorRun(corr(), port), (e: { code?: number }) => e.code === code, "the read error propagates (NC-D7 detector)");
    }
  });

  test("A-38: FAILED_PRECONDITION (missing index) on V4e or V4g is an error, no fallback (NC-D27 detector)", async () => {
    for (const check of ["V4e", "V4g"]) {
      const port = completedRecord(new FakePort());
      port.failOn = { check, code: 9 };
      await assert.rejects(emulatorRun(corr(), port), (e: { code?: number }) => e.code === 9, `${check}: missing index is ERROR (NC-D27 detector)`);
    }
  });

  test("A-49: hosted readiness not established caps COMPLETE at INCOMPLETE; a valid attestation allows COMPLETE (NC-D41 detector)", async () => {
    const bad: Readiness = { state: "NOT_ESTABLISHED", reason: "ATTESTATION_MISSING" };
    const capped = await verifySubject(completedRecord(new FakePort()), { correlation: revoked(), auth: "ABSENT", hosted: true, readinessAt: () => bad });
    assert.equal(capped.classification, "INCOMPLETE", "readiness cap applied (NC-D41 detector)");
    assert.equal(capped.capped, true);
    const ok: Readiness = { state: "ATTESTED", recordedAt: "x", expiresAt: "y", attestation: "0".repeat(64) };
    assert.equal((await verifySubject(completedRecord(new FakePort()), { correlation: revoked(), auth: "ABSENT", hosted: true, readinessAt: () => ok })).classification, "COMPLETE");
  });
});

describe("WP-D coverage accounting (A-39, A-48)", () => {
  const E = expectedInventory(["F1"], ["F1"]);
  const base = (): CheckResult[] => E.map((e) => ({ id: e.id, instance: e.instance, status: "PASS", reason: "X", reads: 0 }));
  const fullLog = (): Tag[] => E.map((e) => ({ check: e.id, instance: e.instance }));
  const facts = new Map([["O1", { familyAbsent: false, billingAbsent: false, jobAbsent: false }]]);

  test("baseline: complete results with a read per check validate", () => {
    validateCoverage(E, base(), fullLog(), facts);
  });
  test("A-39: a missing check, or a duplicated one, is CHECK_COVERAGE_INCOMPLETE (NC-D28 detector)", () => {
    assert.throws(() => validateCoverage(E, base().slice(1), fullLog(), facts), CoverageError, "missing check (NC-D28 detector)");
    assert.throws(() => validateCoverage(E, [...base(), base()[0]!], fullLog(), facts), CoverageError, "duplicate check (NC-D28 detector)");
  });
  test("A-48(a): NOT_APPLICABLE with a disallowed reason (NC-D36 detector)", () => {
    const r = base();
    const v4a = r.find((x) => x.id === "V4a")!;
    Object.assign(v4a, { status: "NOT_APPLICABLE", reason: "PURGE_NOT_DONE" });
    assert.throws(() => validateCoverage(E, r, fullLog(), facts), (e: CoverageError) => e.detail.startsWith("NA_REASON"), "disallowed NOT_APPLICABLE reason (NC-D36 detector)");
  });
  test("A-48(b): NOT_APPLICABLE whose determining facts do not support it (NC-D37 detector)", () => {
    const r = base();
    Object.assign(r.find((x) => x.id === "V6b")!, { status: "NOT_APPLICABLE", reason: "PLACEHOLDER_ABSENT_VERIFIED" });
    assert.throws(() => validateCoverage(E, r, fullLog(), facts), (e: CoverageError) => e.detail.startsWith("NA_CONDITION"), "placeholder absence claimed while the family read found it (NC-D37 detector)");
    const r2 = base();
    Object.assign(r2.find((x) => x.id === "V6a")!, { status: "NOT_APPLICABLE", reason: "RETENTION_REMOVED_VERIFIED" });
    Object.assign(r2.find((x) => x.id === "V6c")!, { status: "FAIL" });
    const gone = new Map([["O1", { familyAbsent: true, billingAbsent: true, jobAbsent: true }]]);
    assert.throws(() => validateCoverage(E, r2, fullLog(), gone), (e: CoverageError) => e.detail.startsWith("NA_CONDITION"), "retention shortcut while V6c fails (NC-D37 detector)");
  });
  test("A-48(c): a PASS with zero executed reads (NC-D38 detector)", () => {
    const log = fullLog().filter((t) => t.check !== "V5c");
    assert.throws(() => validateCoverage(E, base(), log, facts), (e: CoverageError) => e.detail.startsWith("NO_READ:V5c"), "PASS without a read (NC-D38 detector)");
  });
  test("A-48(d): one per-family instance missing (expected set comes from the scope, not the results) (NC-D39 detector)", () => {
    const r = base().filter((x) => !(x.id === "V4b" && x.instance === "F1"));
    assert.throws(() => validateCoverage(E, r, fullLog(), facts), CoverageError, "a dropped instance is detected (NC-D39 detector)");
  });
  test("A-48(e): a read tagged to an unknown check, or shared outside the table (NC-D54 detector)", () => {
    assert.throws(() => validateCoverage(E, base(), [...fullLog(), { check: "V4a", instance: "F9" }], facts), (e: CoverageError) => e.detail.startsWith("READ_OUTSIDE_INVENTORY"), "read outside the inventory (NC-D54 detector)");
    assert.throws(() => validateCoverage(E, base(), [...fullLog(), { check: "V3a", instance: "G", shared: ["V3b"] }], facts), (e: CoverageError) => e.detail.startsWith("SHARED_OUTSIDE_TABLE"), "sharing outside the table (NC-D54 detector)");
  });
  test("effective scope: captured families, then server-observed expansions, ownership never shrinks", () => {
    const c = corr({}, { serverObserved: [{ observedAt: new Date(NOW).toISOString(), source: "verify", recordRequestedAt: new Date(NOW).toISOString(), recordState: "PENDING", familyIds: ["X"], ownedFamilyId: "Y" }] });
    assert.deepEqual(effectiveScope(c.scope, null), { families: ["X", "Y"], owned: ["Y"] });
  });
});

describe("WP-D readiness attestation (A-49 a-g)", () => {
  const COMMIT = "c".repeat(40);
  const IDX = "d".repeat(64);
  const ctx = { projectId: "penningtonlabs-baileyscart", readTimeMillis: NOW, toolCommit: COMMIT, indexesHash: IDX };
  const att = (over: Record<string, unknown> = {}) => {
    const body: Record<string, unknown> = {
      format: "bc-wpd-readiness", version: 2, projectId: "penningtonlabs-baileyscart",
      recordedAt: new Date(NOW - 86_400_000).toISOString(), expiresAt: new Date(NOW + 86_400_000).toISOString(),
      deployedBackendCommit: COMMIT, deployedIndexesHash: IDX,
      obligations: Object.fromEntries(["O-1", "O-2", "O-3", "O-4", "O-5", "O-6", "O-7"].map((o) => [o, { status: "RECORDED", recordedAt: new Date(NOW - 86_400_000).toISOString(), evidenceRef: "PL log" }])),
      supersedes: null, ...over,
    };
    const { contentChecksum: _c, ...rest } = body;
    return JSON.stringify({ ...rest, contentChecksum: createHash("sha256").update(canonicalJson(rest)).digest("hex") });
  };
  test("valid attestation: ATTESTED (as of recordedAt; never live)", () => assert.equal(evaluateReadiness(att(), ctx).state, "ATTESTED"));
  test("(a) missing, (b) checksum-invalid, (c) commit incompatible, (d) obligation not recorded", () => {
    assert.deepEqual(evaluateReadiness(null, ctx), { state: "NOT_ESTABLISHED", reason: "ATTESTATION_MISSING" });
    assert.equal((evaluateReadiness(att().replace('"PL log"', '"PL  log"'), ctx) as { reason: string }).reason, "ATTESTATION_INVALID");
    assert.equal((evaluateReadiness(att({ deployedBackendCommit: "e".repeat(40) }), ctx) as { reason: string }).reason, "BACKEND_COMMIT_INCOMPATIBLE");
    const o = JSON.parse(att()) as Record<string, Record<string, Record<string, string>>>;
    const obligations = { ...o["obligations"], "O-6": { status: "NOT_RUN", recordedAt: new Date(NOW).toISOString(), evidenceRef: "x" } };
    assert.equal((evaluateReadiness(att({ obligations }), ctx) as { reason: string }).reason, "OBLIGATION_NOT_RECORDED");
  });
  test("(e) expired; and an age beyond MAX_ATTESTATION_AGE (30 days) (NC-D57 detector)", () => {
    assert.equal((evaluateReadiness(att({ expiresAt: new Date(NOW - 1).toISOString() }), ctx) as { reason: string }).reason, "ATTESTATION_EXPIRED", "an expired attestation is not accepted (NC-D57 detector)");
    assert.equal((evaluateReadiness(att({ expiresAt: new Date(NOW - 86_400_000 + MAX_ATTESTATION_AGE_MS + 1).toISOString() }), ctx) as { reason: string }).reason, "ATTESTATION_AGE_EXCEEDED");
  });
  test("(f) unknown version caps (NOT_ESTABLISHED), never UNSUPPORTED (NC-D56 detector)", () => {
    const r = evaluateReadiness(att({ version: 3 }), ctx);
    assert.deepEqual(r, { state: "NOT_ESTABLISHED", reason: "ATTESTATION_VERSION_UNKNOWN" }, "unknown version caps (NC-D56 detector)");
  });
  test("(g) deployed indexes hash mismatch; and an unclean tool checkout", () => {
    assert.equal((evaluateReadiness(att({ deployedIndexesHash: "f".repeat(64) }), ctx) as { reason: string }).reason, "INDEXES_HASH_MISMATCH");
    assert.equal((evaluateReadiness(att(), { ...ctx, toolCommit: null }) as { reason: string }).reason, "TOOL_CHECKOUT_NOT_CLEAN");
  });
});

describe("WP-D correlation validation (A-16)", () => {
  const ctx = { projectId: "demo-x", stem: "11111111-2222-4333-8444-555555555555" };
  test("a valid correlation validates", () => assert.ok(validateCorrelation(JSON.parse(JSON.stringify(corr())), ctx)));
  test("uid edited by hand (recordId derivation), checksum wrong, wrong project, unknown version (NC-D8 detector)", () => {
    const edited = { ...JSON.parse(JSON.stringify(corr())), subject: { uid: "other", recordId: deletionRecordId(UID) } };
    const resealed = seal(edited);
    assert.throws(() => validateCorrelation(JSON.parse(JSON.stringify(resealed)), ctx), (e: CorrelationError) => e.code === "CORRELATION_INVALID", "recordId derivation is checked (NC-D8 detector)");
    const wrongSum = { ...JSON.parse(JSON.stringify(corr())), contentChecksum: "0".repeat(64) };
    assert.throws(() => validateCorrelation(wrongSum, ctx), (e: CorrelationError) => e.code === "CORRELATION_INVALID");
    assert.throws(() => validateCorrelation(JSON.parse(JSON.stringify(corr())), { ...ctx, projectId: "demo-y" }), (e: CorrelationError) => e.code === "CORRELATION_INVALID");
    const v5 = seal({ ...JSON.parse(JSON.stringify(corr())), version: 5 });
    assert.throws(() => validateCorrelation(JSON.parse(JSON.stringify(v5)), ctx), (e: CorrelationError) => e.code === "UNSUPPORTED");
  });
});
