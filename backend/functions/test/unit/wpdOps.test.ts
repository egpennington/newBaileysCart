/**
 * WP-D operator controls (D1): runtime identity (A-31, A-58, A-59; fakes only, no Google call),
 * restricted storage (A-28; injected fakes, plus a real Windows junction where the platform allows),
 * the correlation store (append-only, compare-and-swap, subject lock) and scope identity (ABA).
 * Assertion messages that name a negative control are its mutation-specific detector (CQ-NCI-01).
 */
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import * as fsMod from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { activeMembersIdentity, scopeDifference } from "../../src/domain/scopeIdentity.js";
import type { ExpectedScope } from "../../src/domain/scopeIdentity.js";
import { CORRELATION_FORMAT, CorrelationError, CorrelationStore } from "../../src/ops/correlationStore.js";
import type { CorrelationBody } from "../../src/ops/correlationStore.js";
import { DESTRUCTIVE_REQUIRED, IdentityRefusedError, OVER_PRIVILEGE_SENTINELS, READ_PERMISSIONS, enforceIdentity } from "../../src/ops/identityCheck.js";
import type { IdentityPort } from "../../src/ops/identityCheck.js";
import { ADMINISTRATORS_SID, RESTRICTED_ROOT, SYSTEM_SID, StorageRefusedError, assertProtected, assertSafePath, systemStorageEnv } from "../../src/ops/storageChecks.js";
import type { StorageEnv } from "../../src/ops/storageChecks.js";
import { deletionRecordId } from "../../src/persistence/deletionIds.js";

// ---------------------------------------------------------------------------------------------
const RO = "bc-account-status-ro@p.iam.gserviceaccount.com";
const DX = "bc-account-delete@p.iam.gserviceaccount.com";
function port(over: Partial<{ type: string; target: string | null; email: string | null; granted: readonly string[]; tokenFails: boolean }>): IdentityPort {
  return {
    adc: () => ({ type: over.type ?? "impersonated_service_account", impersonationTarget: over.target === undefined ? RO : over.target }),
    accessToken: async () => {
      if (over.tokenFails) throw new Error("no token");
      return "token";
    },
    tokenEmail: async () => (over.email === undefined ? RO : over.email),
    grantedPermissions: async (_t, _p, asked) => (over.granted ?? READ_PERMISSIONS).filter((x) => asked.includes(x)),
  };
}
const ro = (p: IdentityPort) => enforceIdentity(p, { profile: "READ_ONLY", expectedServiceAccount: RO, projectId: "p" });
const dx = (p: IdentityPort) => enforceIdentity(p, { profile: "DESTRUCTIVE", expectedServiceAccount: DX, projectId: "p", required: DESTRUCTIVE_REQUIRED });
const refused = (code: string, detail: string) => (e: unknown) => e instanceof IdentityRefusedError && e.code === code && e.detail === detail;

describe("WP-D runtime identity (A-31, A-58, A-59)", () => {
  test("read-only: correct SA, token and permissions pass", async () => ro(port({})));
  test("A-31: another identity's token, a granted write permission, or an unreachable token: IDENTITY_REFUSED (NC-D19 detector)", async () => {
    await assert.rejects(ro(port({ email: "other@x" })), refused("IDENTITY_REFUSED", "TOKEN_IDENTITY"), "token identity checked (NC-D19 detector)");
    await assert.rejects(ro(port({ granted: [...READ_PERMISSIONS, "datastore.entities.update"] })), refused("IDENTITY_REFUSED", "FORBIDDEN_PERMISSION_GRANTED"), "write permission refused (NC-D19 detector)");
    await assert.rejects(ro(port({ tokenFails: true })), refused("IDENTITY_REFUSED", "TOKEN_UNAVAILABLE"));
    await assert.rejects(ro(port({ target: "someone@else" })), refused("IDENTITY_REFUSED", "ADC_TARGET"));
  });
  test("A-58: a person's own (Owner) credentials are refused for the destructive command (NC-D49 detector)", async () => {
    await assert.rejects(dx(port({ type: "authorized_user", target: null, email: "pl@example.com", granted: [...DESTRUCTIVE_REQUIRED, ...OVER_PRIVILEGE_SENTINELS] })), refused("DESTRUCTIVE_IDENTITY_REFUSED", "USER_CREDENTIALS"), "authorized_user refused (NC-D49 detector)");
  });
  test("A-59: destructive SA over-privileged, missing a required permission, or a mismatched token: refused (NC-D50 detector)", async () => {
    const good = { target: DX, email: DX, granted: DESTRUCTIVE_REQUIRED } as const;
    await dx(port(good));
    await assert.rejects(dx(port({ ...good, granted: [...DESTRUCTIVE_REQUIRED, "resourcemanager.projects.setIamPolicy"] })), refused("DESTRUCTIVE_IDENTITY_REFUSED", "FORBIDDEN_PERMISSION_GRANTED"), "an over-privilege sentinel refuses (NC-D50 detector)");
    await assert.rejects(dx(port({ ...good, granted: DESTRUCTIVE_REQUIRED.filter((p) => p !== "firebaseauth.users.delete") })), refused("DESTRUCTIVE_IDENTITY_REFUSED", "REQUIRED_PERMISSION_MISSING"));
    await assert.rejects(dx(port({ ...good, email: RO })), refused("DESTRUCTIVE_IDENTITY_REFUSED", "TOKEN_IDENTITY"));
    await assert.rejects(dx(port({ ...good, target: RO })), refused("DESTRUCTIVE_IDENTITY_REFUSED", "ADC_TARGET"), "the read-only SA is not the destructive identity");
  });
});

// ---------------------------------------------------------------------------------------------
const USER = "S-1-5-21-1-2-3-1001";
function fakeEnv(over: Partial<StorageEnv> & { links?: string[]; existing?: string[]; drive?: number; aclOver?: Partial<ReturnType<StorageEnv["acl"]>>; enc?: boolean } = {}): StorageEnv {
  const existing = new Set((over.existing ?? []).map((p) => p.toLowerCase()));
  const links = new Set((over.links ?? []).map((p) => p.toLowerCase()));
  return {
    platform: "win32",
    env: over.env ?? {},
    exists: (p) => existing.has(p.toLowerCase()),
    realpath: (p) => p,
    isSymbolicLink: (p) => links.has(p.toLowerCase()),
    gitInsideWorkTree: () => false,
    driveType: () => over.drive ?? 3,
    acl: () => ({ ownerSid: USER, inheritanceProtected: true, rules: [{ sid: USER, type: "Allow" }, { sid: SYSTEM_SID, type: "Allow" }], ...over.aclOver }),
    encrypted: () => over.enc ?? true,
    currentUserSid: () => USER,
  };
}
const hosted = { mode: "HOSTED" as const, root: RESTRICTED_ROOT, allowAdministrators: false };
const FILE = path.win32.join(RESTRICTED_ROOT, "x.bc-corr.json");
const isRefused = (detail: string) => (e: unknown) => e instanceof StorageRefusedError && e.detail === detail;

describe("WP-D restricted storage (A-28)", () => {
  test("hosted: the PL-selected root on a local fixed drive with the right ACL and EFS passes", () => {
    if (process.platform !== "win32") return; // path semantics are Windows-specific in hosted mode
    const env = fakeEnv({ existing: ["C:\\", RESTRICTED_ROOT.slice(0, -1)] });
    assertSafePath(FILE, hosted, env);
    assertProtected(FILE, hosted, env);
  });
  test("A-28: refusals: junction or symlink, outside root, network path, not fixed, extra principal, inheritance, not encrypted (NC-D15, NC-D16 detector)", () => {
    if (process.platform !== "win32") return;
    const base = ["C:\\", "C:\\PenningtonLabs-Restricted"];
    assert.throws(() => assertSafePath(FILE, hosted, fakeEnv({ existing: base, links: ["C:\\PenningtonLabs-Restricted"] })), isRefused("REPARSE_POINT"), "reparse point refused (NC-D15 detector)");
    assert.throws(() => assertSafePath("C:\\Elsewhere\\x.json", hosted, fakeEnv({})), isRefused("OUTSIDE_ROOT"));
    assert.throws(() => assertSafePath("\\\\server\\share\\x.json", hosted, fakeEnv({})), isRefused("UNC_OR_DEVICE_PATH"));
    assert.throws(() => assertSafePath(FILE, hosted, fakeEnv({ drive: 4 })), isRefused("NOT_LOCAL_FIXED_DRIVE"));
    assert.throws(() => assertProtected(FILE, hosted, fakeEnv({ aclOver: { rules: [{ sid: USER, type: "Allow" }, { sid: "S-1-1-0", type: "Allow" }] } })), isRefused("ACL_PRINCIPAL"), "extra principal refused (NC-D16 detector)");
    assert.throws(() => assertProtected(FILE, hosted, fakeEnv({ aclOver: { rules: [{ sid: USER, type: "Allow" }, { sid: ADMINISTRATORS_SID, type: "Allow" }] } })), isRefused("ACL_PRINCIPAL"), "Administrators refused by default (D-R2-6)");
    assert.throws(() => assertProtected(FILE, hosted, fakeEnv({ aclOver: { inheritanceProtected: false } })), isRefused("ACL_INHERITANCE"), "inheritance refused (NC-D16 detector)");
    assert.throws(() => assertProtected(FILE, hosted, fakeEnv({ enc: false })), isRefused("NOT_ENCRYPTED"));
    assert.throws(() => assertSafePath("C:\\Other\\x.json", { ...hosted, root: "C:\\Other\\" }, fakeEnv({})), isRefused("ROOT_NOT_PL_SELECTED"));
  });
  test("A-28: a git work tree or a sync folder is refused", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "wpd-st-"));
    try {
      const emu = { mode: "EMULATOR" as const, root: dir, allowAdministrators: false };
      writeFileSync(path.join(dir, ".git"), "gitdir: elsewhere"); // a linked worktree's .git file
      assert.throws(() => assertSafePath(path.join(dir, "a.json"), emu, systemStorageEnv()), isRefused("INSIDE_GIT"));
      rmSync(path.join(dir, ".git"));
      assert.throws(() => assertSafePath(path.join(dir, "a.json"), emu, { ...systemStorageEnv(), env: { OneDrive: dir } }), isRefused("SYNC_FOLDER"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("A-28 (real Windows, D2 local): a real directory junction in the path is detected by lstat", { skip: process.platform !== "win32" }, () => {
    const dir = mkdtempSync(path.join(tmpdir(), "wpd-jn-"));
    try {
      const target = path.join(dir, "target");
      mkdirSync(target);
      execFileSync("cmd", ["/c", "mklink", "/J", path.join(dir, "jn"), target], { stdio: "ignore" });
      const emu = { mode: "EMULATOR" as const, root: path.join(dir, "jn"), allowAdministrators: false };
      assert.throws(() => assertSafePath(path.join(dir, "jn", "a.json"), emu, systemStorageEnv()), isRefused("REPARSE_POINT"), "a real NTFS junction is refused");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------------------------
describe("WP-D correlation store", () => {
  const UID = "subj-9";
  const body = (id: string): CorrelationBody => ({
    format: CORRELATION_FORMAT,
    version: 4,
    correlationId: id,
    projectId: "demo-x",
    capturedAt: new Date().toISOString(),
    toolCommit: "t",
    subject: { uid: UID, recordId: deletionRecordId(UID) },
    scope: { families: [], ownedFamilyId: null, owned: null, otherActiveMembers: 0, otherActiveMembersDigest: null, serverObserved: [] },
    executionIntent: null,
    execution: null,
    observations: [],
  });
  const fresh = () => {
    const dir = mkdtempSync(path.join(tmpdir(), "wpd-store-"));
    return { dir, store: new CorrelationStore(dir, () => undefined) };
  };
  test("subject lock: exclusive; a second acquisition is SUBJECT_BUSY; another correlation is SUBJECT_LOCK_MISMATCH", () => {
    const { dir, store } = fresh();
    try {
      store.acquireSubjectLock("r1", "c1", "now");
      assert.throws(() => store.acquireSubjectLock("r1", "c2", "now"), (e: CorrelationError) => e.code === "SUBJECT_BUSY");
      store.assertSubjectLock("r1", "c1");
      assert.throws(() => store.assertSubjectLock("r1", "c2"), (e: CorrelationError) => e.code === "SUBJECT_LOCK_MISMATCH");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("the subject lock is created with exclusive create (wx), never check-then-create (NC-D53 detector)", () => {
    const { dir } = fresh();
    try {
      const flags: string[] = [];
      const real = { ...fsMod };
      const spy = { ...real, openSync: ((p: string, f: string) => (String(p).endsWith(".subject.lock") && flags.push(String(f)), real.openSync(p, f))) as typeof real.openSync };
      new CorrelationStore(dir, () => undefined, spy).acquireSubjectLock("r1", "c1", "now");
      assert.deepEqual(flags, ["wx"], "the subject lock uses atomic exclusive create (NC-D53 detector)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("temporary and lock files are created only inside the restricted directory (NC-D17 detector)", () => {
    const { dir } = fresh();
    try {
      const opened: string[] = [];
      const real = { ...fsMod };
      const spy = { ...real, openSync: ((p: string, flags: string) => (opened.push(String(p)), real.openSync(p, flags))) as typeof real.openSync };
      const store = new CorrelationStore(dir, () => undefined, spy);
      const id = "11111111-2222-4333-8444-555555555555";
      store.update(store.create(body(id)), (c) => ({ ...c }));
      assert.ok(opened.length >= 3, "create, lock and temporary file opened");
      for (const p of opened) assert.equal(path.dirname(path.resolve(p)).toLowerCase(), path.resolve(dir).toLowerCase(), `every file is created in the restricted directory (NC-D17 detector): ${path.basename(p)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("updates: compare-and-swap refuses a stale copy; serverObserved and observations are append-only", () => {
    const { dir, store } = fresh();
    try {
      const id = "11111111-2222-4333-8444-555555555555";
      const c0 = store.create(body(id));
      const so = { observedAt: new Date().toISOString(), source: "verify" as const, recordRequestedAt: new Date().toISOString(), recordState: "PENDING" as const, familyIds: ["X"], ownedFamilyId: null };
      const c1 = store.update(c0, (c) => ({ ...c, scope: { ...c.scope, serverObserved: [so] } }));
      assert.throws(() => store.update(c0, (c) => c), (e: CorrelationError) => e.code === "CORRELATION_BUSY", "a stale copy is refused");
      assert.throws(() => store.update(c1, (c) => ({ ...c, scope: { ...c.scope, serverObserved: [] } })), (e: CorrelationError) => e.code === "CORRELATION_INVALID", "serverObserved cannot shrink (NC-D46 detector)");
      assert.equal(store.read(id, "demo-x").scope.serverObserved.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------------------------
describe("WP-D scope identity (D1 for the B-2 comparison)", () => {
  const scope = (over: Partial<ExpectedScope> = {}): ExpectedScope => ({
    families: [{ familyId: "F", edgeRole: "MEMBER", edgeState: "ACTIVE", edgeCreateTime: { s: 1, n: 0 }, edgeUpdateTime: { s: 5, n: 7 } }],
    ownedFamilyId: null,
    owned: null,
    otherActiveMembers: 0,
    otherActiveMembersDigest: null,
    ...over,
  });
  test("equal scopes: no difference", () => assert.equal(scopeDifference(scope(), scope()), null));
  test("ABA: identical role and state with a different updateTime is EDGE_INSTANCE (NC-D30 detector)", () => {
    const aba = scope({ families: [{ familyId: "F", edgeRole: "MEMBER", edgeState: "ACTIVE", edgeCreateTime: { s: 1, n: 0 }, edgeUpdateTime: { s: 9, n: 0 } }] });
    assert.equal(scopeDifference(scope(), aba), "EDGE_INSTANCE", "updateTime is part of the comparison (NC-D30 detector)");
  });
  test("ids only would miss a state change: EDGE_INSTANCE (NC-D24, NC-D25 detector)", () => {
    const left = scope({ families: [{ familyId: "F", edgeRole: "MEMBER", edgeState: "REVOKED", edgeCreateTime: { s: 1, n: 0 }, edgeUpdateTime: { s: 5, n: 7 } }] });
    assert.equal(scopeDifference(scope(), left), "EDGE_INSTANCE", "role and state are compared, not ids alone (NC-D24, NC-D25 detector)");
  });
  test("lifecycle: same state, different revision or epoch is OWNED_LIFECYCLE (NC-D32 detector)", () => {
    const a = scope({ ownedFamilyId: "F", owned: { lifecycleState: "ACTIVE", lifecycleRevision: 1, familyEpoch: 1 } });
    const b = scope({ ownedFamilyId: "F", owned: { lifecycleState: "ACTIVE", lifecycleRevision: 3, familyEpoch: 2 } });
    assert.equal(scopeDifference(a, b), "OWNED_LIFECYCLE");
  });
  test("members digest differs for the same count when a member instance changed (NC-D31 detector)", () => {
    const d1 = activeMembersIdentity([{ id: "m", updateTime: { s: 1, n: 0 } }], "owner");
    const d2 = activeMembersIdentity([{ id: "m", updateTime: { s: 2, n: 0 } }], "owner");
    assert.equal(d1.count, d2.count);
    assert.notEqual(d1.digest, d2.digest, "the digest binds member instances (NC-D31 detector)");
    assert.equal(activeMembersIdentity([{ id: "owner", updateTime: { s: 1, n: 0 } }], "owner").count, 0, "the subject is excluded");
  });
});
