/**
 * WP-D account-status and bound operator deletion, against the Firestore and Auth emulators (D2).
 *
 * Drives the real command functions (runAccountStatus, runBoundDeletion) with an injected I/O
 * (piped answers, captured output, a temporary storage root in emulator mode). Labels follow the R5
 * acceptance scenarios (A-xx). Assertion messages that name a negative control are its
 * mutation-specific detector (CQ-NCI-01).
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Timestamp } from "firebase-admin/firestore";
import { FakeBillingProvider } from "../../src/billing/fakeProvider.js";
import { familiesCreateHandler } from "../../src/commands/familiesCreate.js";
import { invitesAcceptHandler, invitesCreateHandler, itemsAddHandler } from "../../src/commands/familySync.js";
import { membersLeaveHandler } from "../../src/commands/membersLeave.js";
import { deletionRecordId } from "../../src/persistence/deletionIds.js";
import { runBoundDeletion } from "../../src/ops/boundDeletion.js";
import type { BoundDeletionTestSeams } from "../../src/ops/boundDeletion.js";
import { PromptAbortedError } from "../../src/ops/promptInput.js";
import { runAccountStatus } from "../../src/ops/statusCli.js";
import type { CliIo } from "../../src/ops/statusCli.js";
import { systemStorageEnv } from "../../src/ops/storageChecks.js";
import { runPurgeWork } from "../../src/workers/deletionWorkers.js";
import { FakeClock, adminAuth, clearAuth, clearFirestore, db, newOpId, uniqueUid } from "../support/emulator.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, "../../../../.."); // lib/test/emulator -> repository root
const PROJECT = "demo-newbaileyscart";
const V = "v0.4";
const clock = new FakeClock(Date.now());
const createFamily = familiesCreateHandler({ db, clock });
const createInvite = invitesCreateHandler({ db, clock });
const acceptInvite = invitesAcceptHandler({ db, clock });
const addItem = itemsAddHandler({ db, clock });
const leave = membersLeaveHandler({ db, clock });
const verified = (uid: string) => ({ uid, emailVerified: true });

let root = "";
before(() => {
  root = mkdtempSync(path.join(tmpdir(), "wpd-root-"));
});
after(() => rmSync(root, { recursive: true, force: true }));

interface TestIo extends CliIo {
  readonly outputs: string[];
  readonly errors: string[];
}
function io(answers: string[]): TestIo {
  const outputs: string[] = [];
  const errors: string[] = [];
  const queue = [...answers];
  return {
    outputs,
    errors,
    out: (t) => outputs.push(t),
    err: (t) => errors.push(t),
    ask: async () => {
      const a = queue.shift();
      if (a === undefined) throw new PromptAbortedError();
      return a;
    },
    env: { ...process.env, WPD_EMULATOR_STORAGE_ROOT: root },
    storageEnv: systemStorageEnv(),
    identityPort: () => {
      throw new Error("no identity port in emulator mode");
    },
    nowMillis: () => Date.now(),
    repoRoot: REPO,
  };
}
const json = (t: TestIo) => JSON.parse(t.outputs.at(-1) ?? "{}") as Record<string, unknown>;
const seams = (over: BoundDeletionTestSeams = {}): BoundDeletionTestSeams => ({ clock, provider: new FakeBillingProvider(), ...over });

async function account(label: string): Promise<{ uid: string; email: string }> {
  const uid = uniqueUid(label);
  const email = `${uid}@example.test`;
  await adminAuth.createUser({ uid, email, emailVerified: true });
  return { uid, email };
}
async function ownFamily(owner: string, name = "Home"): Promise<string> {
  return (await createFamily(verified(owner), { apiVersion: V, opId: newOpId(), payload: { displayName: name } })).data.familyId;
}
async function join(uid: string, owner: string, familyId: string): Promise<void> {
  const code = (await createInvite(verified(owner), { apiVersion: V, opId: newOpId(), familyId, familyEpoch: 1 })).data.code;
  await acceptInvite(verified(uid), { apiVersion: V, opId: newOpId(), code });
}
async function inspect(email: string): Promise<{ code: number; out: Record<string, unknown>; file: string; t: TestIo }> {
  const t = io([email]);
  const code = await runAccountStatus(["inspect", "--project", PROJECT, "--out", root], t);
  const out = json(t);
  return { code, out, file: path.join(root, String(out["correlationFile"] ?? "none")), t };
}
async function del(file: string, email: string, over: BoundDeletionTestSeams = {}): Promise<{ code: number; out: Record<string, unknown> }> {
  const t = io([email, email]);
  const code = await runBoundDeletion(["--project", PROJECT, "--correlation", file], t, seams(over));
  return { code, out: json(t) };
}
async function verify(file: string): Promise<{ code: number; out: Record<string, unknown> }> {
  const t = io([]);
  const code = await runAccountStatus(["verify", "--project", PROJECT, "--correlation", file], t);
  return { code, out: json(t) };
}
const checks = (out: Record<string, unknown>) => (out["checks"] as { id: string; instance: string; status: string; reason: string; reads: number }[]) ?? [];
const failing = (out: Record<string, unknown>) => checks(out).filter((c) => c.status !== "PASS" && c.status !== "NOT_APPLICABLE");

describe("WP-D account-status and bound deletion (emulator)", () => {
  beforeEach(async () => {
    await clearFirestore();
    await clearAuth();
    for (const f of readdirSync(root)) rmSync(path.join(root, f), { force: true });
    clock.millis = Date.now();
  });

  test("A-01/A-19: inspect a member: FOUND, MEMBER_ONLY, correlation file and subject lock written; stdout carries no identifiers", async () => {
    const owner = await account("wpd-own");
    const member = await account("wpd-mem");
    const fid = await ownFamily(owner.uid);
    await join(member.uid, owner.uid, fid);
    const r = await inspect(member.email);
    assert.equal(r.code, 0);
    assert.equal(r.out["result"], "FOUND");
    assert.equal(r.out["role"], "MEMBER_ONLY");
    assert.deepEqual(r.out["memberships"], { active: 1, ended: 0 });
    const text = r.t.outputs.join("\n") + r.t.errors.join("\n");
    for (const secret of [member.uid, member.email, fid, owner.uid]) assert.ok(!text.includes(secret), "no uid, email or family id in output (NC-D4 detector)");
    assert.ok(readdirSync(root).some((f) => f.endsWith(".subject.lock")), "subject lock created");
    const corr = JSON.parse(readFileSync(r.file, "utf8"));
    assert.equal(corr.version, 4);
    assert.equal(corr.subject.recordId, deletionRecordId(member.uid));
  });

  test("A-04: inspect an unknown address: NO_ACCOUNT, exit 3, no file", async () => {
    const r = await inspect("nobody@example.test");
    assert.equal(r.code, 3);
    assert.equal(r.out["result"], "NO_ACCOUNT");
    assert.deepEqual(readdirSync(root), [], "no correlation file or lock");
  });

  test("A-07: member deleted through the bound delete, then verify: COMPLETE with SERVER_OBSERVED evidence", async () => {
    const owner = await account("wpd-own");
    const member = await account("wpd-mem");
    const fid = await ownFamily(owner.uid);
    await join(member.uid, owner.uid, fid);
    await addItem(verified(member.uid), { apiVersion: V, opId: newOpId(), familyId: fid, familyEpoch: 1, payload: { itemId: "i1", name: "Milk", quantity: 1 } } as never).catch(() => undefined);
    const r = await inspect(member.email);
    const d = await del(r.file, member.email);
    assert.equal(d.code, 0, JSON.stringify(d.out));
    assert.equal(d.out["revocation"], "REVOKED");
    assert.equal(d.out["remoteWrites"], "OCCURRED");
    const v = await verify(r.file);
    assert.equal(v.out["classification"], "COMPLETE", JSON.stringify(failing(v.out)));
    assert.equal(v.code, 0);
    assert.equal((v.out["evidence"] as Record<string, unknown>)["tier"], "SERVER_OBSERVED");
    assert.deepEqual(v.out["coverage"], { expected: checks(v.out).length, reported: checks(v.out).length });
  });

  test("A-08: owner with no invitees: verify PURGE_PENDING before the purge, COMPLETE after runPurgeWork", async () => {
    const owner = await account("wpd-own");
    const fid = await ownFamily(owner.uid);
    void fid;
    const r = await inspect(owner.email);
    assert.equal(r.out["role"], "OWNER");
    const d = await del(r.file, owner.email);
    assert.equal(d.code, 0, JSON.stringify(d.out));
    const v1 = await verify(r.file);
    assert.equal(v1.out["classification"], "PURGE_PENDING", `a pending purge is never COMPLETE (NC-D2 detector) ${JSON.stringify(failing(v1.out))}`);
    assert.equal(v1.code, 4);
    await runPurgeWork({ db, clock, log: () => undefined });
    const v2 = await verify(r.file);
    assert.equal(v2.out["classification"], "COMPLETE", JSON.stringify(failing(v2.out)));
  });

  test("A-34/A-42: ABA: the subject leaves and re-joins a family between inspect and the bound delete: SCOPE_CHANGED, nothing written (NC-D30 detector)", async () => {
    const owner = await account("wpd-own");
    const member = await account("wpd-mem");
    const fid = await ownFamily(owner.uid);
    await join(member.uid, owner.uid, fid);
    const r = await inspect(member.email);
    const before = (await db.doc(`users/${member.uid}/memberships/${fid}`).get()).data();
    const d = await del(r.file, member.email, {
      afterLiabilityCheck: async () => {
        await leave(verified(member.uid), { apiVersion: V, opId: newOpId(), familyId: fid, familyEpoch: 1 } as never);
        await join(member.uid, owner.uid, fid);
        const now = (await db.doc(`users/${member.uid}/memberships/${fid}`).get()).data();
        assert.equal(now?.["role"], before?.["role"]);
        assert.equal(now?.["state"], before?.["state"], "ABA precondition: role and state identical after leave + re-join");
      },
    });
    assert.equal(d.out["result"], "SCOPE_CHANGED", "a re-join with identical values is still detected (NC-D30 detector)");
    assert.equal(d.code, 2, JSON.stringify(d.out));
    assert.equal(d.out["remoteWrites"], "NONE");
    assert.equal((await db.doc(`accountDeletions/${deletionRecordId(member.uid)}`).get()).exists, false, "no deletion record written");
    assert.equal((await adminAuth.getUser(member.uid)).disabled, false, "Auth untouched");
  });

  test("A-21: the subject joins another family between inspect and the bound delete: SCOPE_CHANGED", async () => {
    const owner = await account("wpd-own");
    const other = await account("wpd-oth");
    const member = await account("wpd-mem");
    const fid = await ownFamily(owner.uid);
    const fid2 = await ownFamily(other.uid, "Cabin");
    await join(member.uid, owner.uid, fid);
    const r = await inspect(member.email);
    const d = await del(r.file, member.email, { afterLiabilityCheck: () => join(member.uid, other.uid, fid2) });
    assert.equal(d.out["result"], "SCOPE_CHANGED", "the scope is compared inside the revocation transaction (NC-D11/NC-D12 detector)");
    assert.equal((await db.doc(`accountDeletions/${deletionRecordId(member.uid)}`).get()).exists, false);
  });

  test("A-45: no intervening write: the bound delete executes (no spurious SCOPE_CHANGED)", async () => {
    const owner = await account("wpd-own");
    const member = await account("wpd-mem");
    const fid = await ownFamily(owner.uid);
    await join(member.uid, owner.uid, fid);
    const r = await inspect(member.email);
    const d = await del(r.file, member.email);
    assert.equal(d.out["result"], "EXECUTED", JSON.stringify(d.out));
  });

  test("A-62: two concurrent inspects for one subject: exactly one succeeds, the other is SUBJECT_BUSY", async () => {
    const member = await account("wpd-mem");
    const [a, b] = await Promise.all([inspect(member.email), inspect(member.email)]);
    const codes = [a.code, b.code].sort();
    assert.deepEqual(codes, [0, 2], "exactly one inspect succeeds (NC-D53 detector)");
    assert.equal(readdirSync(root).filter((f) => f.endsWith(".bc-corr.json")).length, 1, "one correlation file");
  });

  test("A-55: durable scope: a PREEXISTING in-app deletion whose record lists an extra family; residue there keeps INCOMPLETE through COMPLETED and record removal (NC-D46 detector)", async () => {
    const member = await account("wpd-mem");
    const r = await inspect(member.email); // no families captured
    const extra = "famX";
    const requestedAt = Timestamp.fromMillis(Date.now());
    await db.doc(`accountDeletions/${deletionRecordId(member.uid)}`).set({
      uid: member.uid, state: "PENDING", familyIds: [extra], ownedFamilyId: null, requestedAt, dueBy: Timestamp.fromMillis(Date.now() + 86_400_000),
      nextAttemptAt: Timestamp.fromMillis(Date.now() + 86_400_000 * 9), attempts: 0, lastErrorCode: null, steps: { authDisabled: true, dataDeleted: true, authDeleted: true }, schemaVersion: 1,
    });
    await db.doc(`families/${extra}/items/i1`).set({ name: "Bread", createdBy: member.uid });
    await adminAuth.deleteUser(member.uid);
    const v1 = await verify(r.file);
    assert.ok(failing(v1.out).some((c) => c.id === "V4b"), "V4b(X) fails while PENDING");
    await db.doc(`accountDeletions/${deletionRecordId(member.uid)}`).set({ state: "COMPLETED", requestedAt, completedAt: Timestamp.now(), guardUntil: Timestamp.fromMillis(Date.now() + 7_200_000), schemaVersion: 1 });
    const v2 = await verify(r.file);
    assert.ok(failing(v2.out).some((c) => c.id === "V4b"), "the expanded family stays in scope after COMPLETED (NC-D46 detector)");
    await db.doc(`accountDeletions/${deletionRecordId(member.uid)}`).delete();
    const v3 = await verify(r.file);
    assert.equal(v3.out["classification"], "INCOMPLETE");
    assert.ok(failing(v3.out).some((c) => c.id === "V4b"), "the expanded family stays in scope after the record disappears (NC-D46 detector)");
  });

  test("A-52: orphaned member-family data under an absent family document: V4a/V4b FAIL, never NOT_APPLICABLE (NC-D43 detector)", async () => {
    const owner = await account("wpd-own");
    const member = await account("wpd-mem");
    const fid = await ownFamily(owner.uid);
    await join(member.uid, owner.uid, fid);
    const r = await inspect(member.email);
    const d = await del(r.file, member.email);
    assert.equal(d.code, 0);
    await db.doc(`families/${fid}/items/orphan`).set({ name: "Eggs", createdBy: member.uid });
    await db.doc(`families/${fid}/members/${member.uid}`).set({ role: "MEMBER", state: "REVOKED" });
    await db.doc(`families/${fid}`).delete();
    const v = await verify(r.file);
    const v4 = checks(v.out).filter((c) => c.id === "V4a" || c.id === "V4b");
    assert.ok(v4.length >= 2 && v4.every((c) => c.status !== "NOT_APPLICABLE"), "no NOT_APPLICABLE from parent absence (NC-D43 detector)");
    assert.equal(v.out["classification"], "INCOMPLETE");
    assert.ok(v4.filter((c) => c.status === "FAIL").length >= 2, "orphaned member document and item attribution are detected");
  });
});
