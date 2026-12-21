/**
 * WP-D R5 acceptance scenarios, against the Firestore and Auth emulators (D2), continued from
 * wpdAccountStatus.test.ts. Assertion messages that name a negative control are its
 * mutation-specific detector (CQ-NCI-01). Some lifecycle states are seeded directly in the exact
 * stored shape the production writers produce (cited at each seed) where driving the full lifecycle
 * would add nothing to the property under test.
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Timestamp } from "firebase-admin/firestore";
import { FakeBillingProvider } from "../../src/billing/fakeProvider.js";
import { accountDeleteHandler } from "../../src/commands/accountDelete.js";
import { familiesCreateHandler } from "../../src/commands/familiesCreate.js";
import { invitesAcceptHandler, invitesCreateHandler } from "../../src/commands/familySync.js";
import { membersLeaveHandler } from "../../src/commands/membersLeave.js";
import { firebaseAuthPort, pendingRecordDoc } from "../../src/persistence/accountDeletion.js";
import { deletionRecordId } from "../../src/persistence/deletionIds.js";
import { runBoundDeletion } from "../../src/ops/boundDeletion.js";
import type { BoundDeletionTestSeams } from "../../src/ops/boundDeletion.js";
import { PromptAbortedError } from "../../src/ops/promptInput.js";
import { scrubReverseEdges } from "../../src/ops/scrubReverseEdges.js";
import { runAccountStatus } from "../../src/ops/statusCli.js";
import type { CliIo } from "../../src/ops/statusCli.js";
import { systemStorageEnv } from "../../src/ops/storageChecks.js";
import { runPurgeWork } from "../../src/workers/deletionWorkers.js";
import { LIFECYCLE_RECORD_RETENTION_MS, cleanupClosedFamilies } from "../../src/workers/retentionWorkers.js";
import { FakeClock, adminAuth, clearAuth, clearFirestore, db, newOpId, uniqueUid } from "../support/emulator.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, "../../../../..");
const PROJECT = "demo-newbaileyscart";
const V = "v0.4";
const clock = new FakeClock(Date.now());
const createFamily = familiesCreateHandler({ db, clock });
const createInvite = invitesCreateHandler({ db, clock });
const acceptInvite = invitesAcceptHandler({ db, clock });
const leave = membersLeaveHandler({ db, clock });
const verified = (uid: string) => ({ uid, emailVerified: true });
const inApp = () => accountDeleteHandler({ db, clock, provider: new FakeBillingProvider(), auth: firebaseAuthPort(adminAuth), log: () => undefined });
const aborted = () => Object.assign(new Error("injected contention"), { code: 10 });

let root = "";
before(() => {
  root = mkdtempSync(path.join(tmpdir(), "wpd-root-"));
});
after(() => rmSync(root, { recursive: true, force: true }));

interface TestIo extends CliIo {
  readonly outputs: string[];
}
function io(answers: string[]): TestIo {
  const outputs: string[] = [];
  const queue = [...answers];
  return {
    outputs,
    out: (t) => outputs.push(t),
    err: (t) => outputs.push(t),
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
const last = (t: TestIo) => {
  const line = [...t.outputs].reverse().find((o) => o.startsWith("{"));
  return JSON.parse(line ?? "{}") as Record<string, unknown>;
};
async function account(label: string) {
  const uid = uniqueUid(label);
  const email = `${uid}@example.test`;
  await adminAuth.createUser({ uid, email, emailVerified: true });
  return { uid, email };
}
const ownFamily = async (owner: string, name = "Home") => (await createFamily(verified(owner), { apiVersion: V, opId: newOpId(), payload: { displayName: name } })).data.familyId;
async function join(uid: string, owner: string, familyId: string) {
  const code = (await createInvite(verified(owner), { apiVersion: V, opId: newOpId(), familyId, familyEpoch: 1 })).data.code;
  await acceptInvite(verified(uid), { apiVersion: V, opId: newOpId(), code });
}
async function inspect(email: string) {
  const t = io([email]);
  const code = await runAccountStatus(["inspect", "--project", PROJECT, "--out", root], t);
  const out = last(t);
  return { code, out, file: path.join(root, String(out["correlationFile"] ?? "none")) };
}
async function del(file: string, email: string, over: BoundDeletionTestSeams = {}, extraArgs: string[] = []) {
  const t = io([email, email]);
  const code = await runBoundDeletion(["--project", PROJECT, "--correlation", file, ...extraArgs], t, { clock, provider: new FakeBillingProvider(), ...over });
  return { code, out: last(t) };
}
async function verify(file: string) {
  const t = io([]);
  const code = await runAccountStatus(["verify", "--project", PROJECT, "--correlation", file], t);
  return { code, out: last(t) };
}
type Check = { id: string; instance: string; status: string; reason: string; reads: number };
const checks = (out: Record<string, unknown>) => (out["checks"] as Check[]) ?? [];
const failing = (out: Record<string, unknown>) => checks(out).filter((c) => c.status !== "PASS" && c.status !== "NOT_APPLICABLE");
const recordPath = (uid: string) => `accountDeletions/${deletionRecordId(uid)}`;

/** Every document: path -> data JSON plus update time (A-20/A-30 no-write evidence). */
async function dumpDatabase(): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const walk = async (refs: FirebaseFirestore.CollectionReference[]) => {
    for (const col of refs) {
      for (const d of (await col.get()).docs) {
        out.set(d.ref.path, JSON.stringify({ data: d.data(), u: d.updateTime.toMillis(), n: d.updateTime.nanoseconds }));
        await walk(await d.ref.listCollections());
      }
      for (const ref of await col.listDocuments()) if (!out.has(ref.path)) await walk(await ref.listCollections());
    }
  };
  await walk(await db.listCollections());
  return out;
}
async function dumpAuth(): Promise<string> {
  const users = (await adminAuth.listUsers(1000)).users.map((u) => ({ uid: u.uid, disabled: u.disabled, tokensValidAfterTime: u.tokensValidAfterTime, claims: u.customClaims ?? null, meta: u.metadata.toJSON(), providers: u.providerData.map((p) => p.toJSON()) }));
  return JSON.stringify(users.sort((a, b) => a.uid.localeCompare(b.uid)));
}

describe("WP-D R5 acceptance scenarios (emulator)", () => {
  beforeEach(async () => {
    await clearFirestore();
    await clearAuth();
    for (const f of readdirSync(root)) rmSync(path.join(root, f), { force: true });
    clock.millis = Date.now();
  });

  test("A-02: inspect an owner with 2 members: OWNER, activeMembers 2", async () => {
    const owner = await account("wpd-own");
    const fid = await ownFamily(owner.uid);
    for (const l of ["m1", "m2"]) await join((await account(`wpd-${l}`)).uid, owner.uid, fid);
    const r = await inspect(owner.email);
    assert.equal(r.out["role"], "OWNER");
    assert.equal((r.out["ownedFamily"] as Record<string, unknown>)["activeMembers"], 2);
  });

  test("A-20/A-30: inspect and repeated verify write nothing: Firestore data and update times, and the Auth user export, unchanged (NC-D1/NC-D20 detector)", async () => {
    const owner = await account("wpd-own");
    const member = await account("wpd-mem");
    const fid = await ownFamily(owner.uid);
    await join(member.uid, owner.uid, fid);
    const r0 = await inspect(member.email); // create the correlation first; then snapshot
    const fs0 = await dumpDatabase();
    const au0 = await dumpAuth();
    for (let i = 0; i < 3; i++) await verify(r0.file);
    assert.deepEqual([...(await dumpDatabase()).entries()], [...fs0.entries()], "verify performs no Firestore write (NC-D1 detector)");
    assert.equal(await dumpAuth(), au0, "verify performs no Auth mutation (NC-D20 detector)");
  });

  test("A-22: owner: a member joins the owned family between inspect and the bound delete: SCOPE_CHANGED, nothing written", async () => {
    const owner = await account("wpd-own");
    const fid = await ownFamily(owner.uid);
    const r = await inspect(owner.email);
    const joiner = await account("wpd-new");
    const d = await del(r.file, owner.email, { afterLiabilityCheck: () => join(joiner.uid, owner.uid, fid) });
    assert.equal(d.out["result"], "SCOPE_CHANGED");
    assert.equal((await db.doc(recordPath(owner.uid)).get()).exists, false);
  });

  test("A-43: ABA on the owner's members: a member leaves and the same member re-joins (count unchanged): SCOPE_CHANGED (NC-D31 detector)", async () => {
    const owner = await account("wpd-own");
    const m = await account("wpd-mem");
    const fid = await ownFamily(owner.uid);
    await join(m.uid, owner.uid, fid);
    const r = await inspect(owner.email);
    const d = await del(r.file, owner.email, {
      afterLiabilityCheck: async () => {
        await leave(verified(m.uid), { apiVersion: V, opId: newOpId(), familyId: fid, familyEpoch: 1 } as never);
        await join(m.uid, owner.uid, fid);
      },
    });
    assert.equal(d.out["result"], "SCOPE_CHANGED", "same count and ids, different member instance (NC-D31 detector)");
  });

  test("A-44: ABA on the owned family's lifecycle: state back to ACTIVE but lifecycleRevision and familyEpoch changed: SCOPE_CHANGED (NC-D32 detector)", async () => {
    const owner = await account("wpd-own");
    const fid = await ownFamily(owner.uid);
    const r = await inspect(owner.email);
    const d = await del(r.file, owner.email, {
      // close then restore, as stored by familiesClose.ts:135-139 and familiesRestore.ts:79-84 (revision +2, new epoch)
      afterLiabilityCheck: async () => {
        const f = (await db.doc(`families/${fid}`).get()).data() ?? {};
        await db.doc(`families/${fid}`).update({ lifecycleRevision: Number(f["lifecycleRevision"] ?? 0) + 2, familyEpoch: Number(f["familyEpoch"]) + 1, lifecycleState: "ACTIVE" });
      },
    });
    assert.equal(d.out["result"], "SCOPE_CHANGED", "same lifecycle state, different lifecycle instance (NC-D32 detector)");
  });

  test("A-35: state-only change: the subject leaves a family (ids unchanged) between inspect and the bound delete: SCOPE_CHANGED (NC-D25 detector)", async () => {
    const owner = await account("wpd-own");
    const m = await account("wpd-mem");
    const fid = await ownFamily(owner.uid);
    await join(m.uid, owner.uid, fid);
    const r = await inspect(m.email);
    const d = await del(r.file, m.email, { afterLiabilityCheck: () => leave(verified(m.uid), { apiVersion: V, opId: newOpId(), familyId: fid, familyEpoch: 1 } as never).then(() => undefined) });
    assert.equal(d.out["result"], "SCOPE_CHANGED", "a membership state change is a scope change (NC-D25 detector)");
  });

  test("A-23: P-A: an in-app deletion exists before the bound delete: PREEXISTING, remoteWrites UNKNOWN, no scope comparison (NC-D33, NC-D42 detector)", async () => {
    const owner = await account("wpd-own");
    const m = await account("wpd-mem");
    const fid = await ownFamily(owner.uid);
    await join(m.uid, owner.uid, fid);
    const r = await inspect(m.email);
    await inApp()({ uid: m.uid, emailVerified: true, authTimeSeconds: Math.floor(clock.nowMillis() / 1000) }, { apiVersion: V, opId: newOpId() }).catch(() => undefined);
    await adminAuth.createUser({ uid: uniqueUid("tmp") }); // unrelated
    // In-app processing ran inline and removed the Auth user; recreate the same uid and email to reach the handler (the in-app record exists).
    await adminAuth.createUser({ uid: m.uid, email: m.email, emailVerified: true }).catch(() => undefined);
    const d = await del(r.file, m.email);
    assert.notEqual(d.out["result"], "SCOPE_CHANGED", "a pre-existing record skips the scope comparison (NC-D42 detector)");
    assert.equal(d.out["revocation"], "PREEXISTING", "pre-read exit is attributed PREEXISTING (NC-D33 detector)");
    assert.equal(d.out["remoteWrites"], "UNKNOWN", "handler cleanup on an existing record is not positive evidence of a mutation (FINAL-01)");
    assert.equal(d.code, 0);
  });

  test("A-36: P-B1: an in-app deletion commits between the pre-read and the revocation transaction: PREEXISTING on attempt 1 (NC-D29 detector)", async () => {
    const owner = await account("wpd-own");
    const m = await account("wpd-mem");
    const fid = await ownFamily(owner.uid);
    await join(m.uid, owner.uid, fid);
    const r = await inspect(m.email);
    const d = await del(r.file, m.email, {
      afterLiabilityCheck: async () => {
        await db.doc(recordPath(m.uid)).create(pendingRecordDoc(m.uid, [fid], null, clock.nowMillis())); // in-app record (accountDelete.ts:207 shape)
      },
    });
    assert.equal(d.out["revocation"], "PREEXISTING", "in-transaction exit on attempt 1 is PREEXISTING, never REVOKED (NC-D29 detector)");
    assert.equal(d.out["remoteWrites"], "UNKNOWN");
  });

  test("A-46: P-B2: the in-transaction exit on a retry: UNDETERMINED, exit 10 (NC-D34 detector)", async () => {
    const owner = await account("wpd-own");
    const m = await account("wpd-mem");
    const fid = await ownFamily(owner.uid);
    await join(m.uid, owner.uid, fid);
    const r = await inspect(m.email);
    const d = await del(r.file, m.email, {
      revocationAttemptHook: async (attempt) => {
        if (attempt === 1) {
          await db.doc(recordPath(m.uid)).create(pendingRecordDoc(m.uid, [fid], null, clock.nowMillis())); // stands in for an own commit with a lost acknowledgement
          throw aborted();
        }
      },
    });
    assert.equal(d.out["revocation"], "UNDETERMINED", "a retry that finds the record cannot be attributed (NC-D34 detector)");
    assert.equal(d.out["remoteWrites"], "UNKNOWN");
    assert.equal(d.code, 10);
  });

  test("A-24: a contention retry with an unchanged scope executes, the scope re-checked on attempt 2", async () => {
    const owner = await account("wpd-own");
    const m = await account("wpd-mem");
    const fid = await ownFamily(owner.uid);
    await join(m.uid, owner.uid, fid);
    const r = await inspect(m.email);
    let attempts = 0;
    const d = await del(r.file, m.email, {
      revocationAttemptHook: async (attempt) => {
        attempts = attempt;
        if (attempt === 1) throw aborted();
      },
    });
    assert.equal(attempts, 2);
    assert.equal(d.out["revocation"], "REVOKED");
    assert.equal(d.out["remoteWrites"], "OCCURRED");
  });

  test("A-25: the intent cannot be persisted: nothing executes, exit 1, remoteWrites NONE", async () => {
    const m = await account("wpd-mem");
    const r = await inspect(m.email);
    const d = await del(r.file, m.email, { failIntent: true });
    assert.equal((await db.doc(recordPath(m.uid)).get()).exists, false, "nothing executes when the intent cannot be persisted (NC-D14 detector)");
    assert.equal(d.code, 1);
    assert.equal(d.out["remoteWrites"], "NONE");
  });

  test("A-26: the receipt cannot be persisted: exit 8 with remoteWrites OCCURRED; verify then gives SERVER_OBSERVED", async () => {
    const m = await account("wpd-mem");
    const r = await inspect(m.email);
    const d = await del(r.file, m.email, { failReceipt: true });
    assert.equal(d.code, 8);
    assert.equal(d.out["remoteWrites"], "OCCURRED");
    const v = await verify(r.file);
    assert.equal((v.out["evidence"] as Record<string, unknown>)["tier"], "SERVER_OBSERVED");
  });

  test("A-61: failure after commit: exit 9, remoteWrites OCCURRED (NC-D52 detector)", async () => {
    const m = await account("wpd-mem");
    const r = await inspect(m.email);
    const d = await del(r.file, m.email, { failReadback: true });
    assert.equal(d.code, 9, "a committed revocation is never reported as no write (NC-D52 detector)");
    assert.equal(d.out["remoteWrites"], "OCCURRED");
  });

  test("A-60: an ambiguous rejection from the handler: exit 10, remoteWrites UNKNOWN, never NONE; the correlation can never run again (NC-D51 detector)", async () => {
    const m = await account("wpd-mem");
    const r = await inspect(m.email);
    const d = await del(r.file, m.email, {
      afterLiabilityCheck: async () => {
        throw Object.assign(new Error("injected"), { code: 14 }); // UNAVAILABLE
      },
    });
    assert.equal(d.code, 10);
    assert.equal(d.out["remoteWrites"], "UNKNOWN", "an ambiguous failure is never reported as NONE (NC-D51 detector)");
    const again = await del(r.file, m.email);
    assert.equal(again.out["result"], "ALREADY_EXECUTED", "no destructive retry after an inconclusive outcome");
  });

  test("A-47: receipt REVOKED but no server observation and the record gone: INCOMPLETE NO_SERVER_EXECUTION_EVIDENCE (NC-D35 detector)", async () => {
    const m = await account("wpd-mem");
    const r = await inspect(m.email);
    const d = await del(r.file, m.email, { failReadback: true });
    assert.equal(d.out["revocation"], "REVOKED");
    await db.doc(recordPath(m.uid)).delete(); // removed after guardUntil (deletionWorkers.ts:145-152)
    const v = await verify(r.file);
    assert.equal((v.out["evidence"] as Record<string, unknown>)["tier"], "RECEIPT_ONLY", "attribution never upgrades the evidence tier (NC-D35 detector)");
    assert.equal(v.out["classification"], "INCOMPLETE", "a local receipt alone is not sufficient evidence (NC-D13 detector)");
  });

  test("A-27: replay: the same file again is ALREADY_EXECUTED; a stale file is CORRELATION_STALE", async () => {
    const m = await account("wpd-mem");
    const r = await inspect(m.email);
    await del(r.file, m.email);
    assert.equal((await del(r.file, m.email)).out["result"], "ALREADY_EXECUTED");
    const m2 = await account("wpd-m2");
    const r2 = await inspect(m2.email);
    const late = new FakeClock(Date.now() + 14_400_000 + 60_000);
    assert.equal((await del(r2.file, m2.email, { clock: late })).out["result"], "CORRELATION_STALE");
  });

  test("A-29: an email on argv is refused for inspect and for the bound delete (NC-D18 detector)", async () => {
    const t = io([]);
    assert.equal(await runAccountStatus(["inspect", "--project", PROJECT, "--out", root, "--email", "a@b.co"], t), 2);
    assert.ok(t.outputs.join("").includes("EMAIL_ARG_REFUSED"), "inspect refuses argv email (NC-D18 detector)");
    const m = await account("wpd-mem");
    const r = await inspect(m.email);
    const d = await del(r.file, m.email, {}, ["--email", m.email]);
    assert.equal(d.out["result"], "EMAIL_ARG_REFUSED", "delete refuses argv email (NC-D18 detector)");
  });

  test("A-14: a different account now holds the email: UID_MISMATCH before any write (NC-D10 detector)", async () => {
    const m = await account("wpd-mem");
    const r = await inspect(m.email);
    await adminAuth.deleteUser(m.uid);
    await adminAuth.createUser({ uid: uniqueUid("wpd-new"), email: m.email, emailVerified: true });
    const d = await del(r.file, m.email);
    assert.equal(d.out["result"], "UID_MISMATCH", "the bound delete refuses a different uid (NC-D10 detector)");
    assert.equal(d.out["remoteWrites"], "NONE");
  });

  test("A-12: Auth removed out of band, no deletion record or receipt: INCOMPLETE NO_EXECUTION_EVIDENCE (NC-D6 detector)", async () => {
    const m = await account("wpd-mem");
    const r = await inspect(m.email);
    await adminAuth.deleteUser(m.uid);
    await db.doc(`users/${m.uid}`).delete().catch(() => undefined);
    const v = await verify(r.file);
    assert.equal(v.out["classification"], "INCOMPLETE", "Auth absence alone is never COMPLETE (NC-D6 detector)");
    assert.ok(checks(v.out).some((c) => c.id === "V2a" && c.reason === "NO_EXECUTION_EVIDENCE"));
  });

  test("A-10/A-32: FAILED_REVIEW from the record and from a requestedAt mismatch; PENDING is DELETION_IN_PROGRESS (NC-D58 detector)", async () => {
    const m = await account("wpd-mem");
    const r = await inspect(m.email);
    const req = Timestamp.fromMillis(Date.now());
    await db.doc(recordPath(m.uid)).set({ ...pendingRecordDoc(m.uid, [], null, Date.now()), requestedAt: req });
    const p = await verify(r.file);
    assert.ok(checks(p.out).some((c) => c.id === "V2b" && c.reason === "DELETION_IN_PROGRESS"));
    assert.equal(p.out["classification"], "INCOMPLETE");
    await db.doc(recordPath(m.uid)).update({ state: "FAILED_REVIEW" });
    const fr = await verify(r.file);
    assert.equal(fr.out["classification"], "FAILED_REVIEW", "a REVIEW status classifies FAILED_REVIEW (NC-D58 detector)");
    assert.equal(fr.code, 6);
    await db.doc(recordPath(m.uid)).set({ state: "COMPLETED", requestedAt: Timestamp.fromMillis(Date.now() - 3_600_000), completedAt: Timestamp.now(), guardUntil: Timestamp.fromMillis(Date.now() + 7_200_000), schemaVersion: 1 });
    const mm = await verify(r.file);
    assert.ok(checks(mm.out).some((c) => c.id === "V2b" && c.reason === "RECORD_MISMATCH"));
    assert.equal(mm.out["classification"], "FAILED_REVIEW");
  });

  test("A-37: V4g: a member document naming the subject as inviter in a family outside the captured scope: INCOMPLETE REVERSE_MEMBER_INVITER (NC-D26 detector)", async () => {
    const m = await account("wpd-mem");
    const r = await inspect(m.email);
    await db.doc(`families/elsewhere/members/${uniqueUid("x")}`).set({ role: "MEMBER", state: "ACTIVE", invitedBy: m.uid });
    const v = await verify(r.file);
    assert.ok(checks(v.out).some((c) => c.id === "V4g" && c.status === "FAIL" && c.reason === "REVERSE_MEMBER_INVITER"), "uid-wide members attribution detected (NC-D26 detector)");
  });

  test("A-09(b)/A-40: an owner whose invitee's reverse edge still names them (pre-BC-DEL-02 residue): INCOMPLETE REVERSE_EDGE_INVITER, then COMPLETE after C-6 apply (NC-D9 detector)", async () => {
    const owner = await account("wpd-own");
    const m = await account("wpd-mem");
    const fid = await ownFamily(owner.uid);
    await join(m.uid, owner.uid, fid);
    const r = await inspect(owner.email);
    await del(r.file, owner.email);
    await runPurgeWork({ db, clock, log: () => undefined });
    // pre-BC-DEL-02 residue: the reverse edge kept invitedBy (familySync.ts pre-C-4 shape), seeded after the deletion
    await db.doc(`users/${m.uid}/memberships/${fid}`).update({ invitedBy: owner.uid });
    const v1 = await verify(r.file);
    assert.ok(checks(v1.out).some((c) => c.id === "V4e" && c.status === "FAIL" && c.reason === "REVERSE_EDGE_INVITER"), "reverse-edge residue detected by uid (NC-D9 detector)");
    assert.equal(v1.out["classification"], "INCOMPLETE");
    await scrubReverseEdges(db, "apply");
    const v2 = await verify(r.file);
    assert.equal(v2.out["classification"], "COMPLETE", JSON.stringify(failing(v2.out)));
  });

  test("A-53: orphaned owned-family content after the placeholder, job and billing were deleted: V6c FAIL, V6a PURGE_EVIDENCE_MISSING (NC-D44, NC-D45 detector)", async () => {
    const owner = await account("wpd-own");
    const fid = await ownFamily(owner.uid);
    const r = await inspect(owner.email);
    await del(r.file, owner.email);
    await runPurgeWork({ db, clock, log: () => undefined });
    for (const p of [`families/${fid}`, `purgeJobs/${fid}`, `familyBilling/${fid}`]) await db.doc(p).delete();
    await db.doc(`families/${fid}/items/orphan`).set({ name: "Rice" });
    const v = await verify(r.file);
    assert.ok(checks(v.out).some((c) => c.id === "V6c" && c.status === "FAIL"), "orphaned content detected under an absent family (NC-D44 detector)");
    assert.ok(checks(v.out).some((c) => c.id === "V6a" && c.reason === "PURGE_EVIDENCE_MISSING"), "no retention shortcut without orphan evidence (NC-D45 detector)");
    assert.equal(v.out["classification"], "INCOMPLETE");
  });

  test("A-54/A-15: retention end state: family, job and billing removed by cleanupClosedFamilies, no orphans: V6a RETENTION_REMOVED_VERIFIED and COMPLETE", async () => {
    const owner = await account("wpd-own");
    const fid = await ownFamily(owner.uid);
    void fid;
    const r = await inspect(owner.email);
    await del(r.file, owner.email);
    await runPurgeWork({ db, clock, log: () => undefined });
    const v0 = await verify(r.file);
    assert.ok(((v0.out["retainedVerified"] as { category: string }[]) ?? []).some((x) => x.category === "CLOSED_FAMILY_PLACEHOLDER"), "retained placeholder reported (A-15)");
    await cleanupClosedFamilies({ db, clock: new FakeClock(Date.now() + LIFECYCLE_RECORD_RETENTION_MS + 86_400_000) });
    const v = await verify(r.file);
    assert.ok(checks(v.out).some((c) => c.id === "V6a" && c.status === "NOT_APPLICABLE" && c.reason === "RETENTION_REMOVED_VERIFIED"), JSON.stringify(failing(v.out)));
    assert.equal(v.out["classification"], "COMPLETE", JSON.stringify(failing(v.out)));
  });

  test("A-56: the record is first observed already COMPLETED (familyIds never seen): SCOPE_NOT_ESTABLISHED, never COMPLETE (NC-D47 detector)", async () => {
    const owner = await account("wpd-own");
    const m = await account("wpd-mem");
    const fid = await ownFamily(owner.uid);
    await join(m.uid, owner.uid, fid);
    const r = await inspect(m.email);
    await inApp()({ uid: m.uid, emailVerified: true, authTimeSeconds: Math.floor(clock.nowMillis() / 1000) }, { apiVersion: V, opId: newOpId() });
    assert.equal((await db.doc(recordPath(m.uid)).get()).get("state"), "COMPLETED");
    const v = await verify(r.file);
    assert.equal((v.out["evidence"] as Record<string, unknown>)["scope"], "NOT_ESTABLISHED", "a never-observed scope is not established (NC-D47 detector)");
    assert.equal(v.out["classification"], "INCOMPLETE");
  });

  test("A-57: ownership expansion from an observed PENDING record persists through COMPLETED and removal; a PENDING purge keeps PURGE_PENDING (NC-D48 detector)", async () => {
    const m = await account("wpd-mem");
    const r = await inspect(m.email);
    const Y = "famY";
    const req = Timestamp.fromMillis(Date.now());
    await db.doc(recordPath(m.uid)).set({ ...pendingRecordDoc(m.uid, [Y], Y, Date.now()), requestedAt: req });
    await db.doc(`purgeJobs/${Y}`).set({ familyId: Y, state: "PENDING", enqueuedAt: req, dueBy: Timestamp.fromMillis(Date.now() + 86_400_000), nextAttemptAt: Timestamp.fromMillis(Date.now() + 86_400_000 * 9), attempts: 0, lastErrorCode: null, schemaVersion: 1 });
    await db.doc(`families/${Y}`).set({ ownerUid: "redacted", lifecycleState: "DELETION_PENDING", familyEpoch: 1, lifecycleRevision: 2, closureCaseId: "c1" });
    await adminAuth.deleteUser(m.uid);
    await verify(r.file); // observes PENDING with ownedFamilyId Y (serverObserved appended)
    await db.doc(recordPath(m.uid)).set({ state: "COMPLETED", requestedAt: req, completedAt: Timestamp.now(), guardUntil: Timestamp.fromMillis(Date.now() + 7_200_000), schemaVersion: 1 });
    await db.doc(recordPath(m.uid)).delete();
    const v = await verify(r.file);
    assert.ok(checks(v.out).some((c) => c.id === "V6a" && c.instance.startsWith("O") && c.status === "PENDING"), "O(Y) stays in the inventory after the record is gone (NC-D48 detector)");
    assert.notEqual(v.out["classification"], "COMPLETE");
  });

  test("A-33: output lists: the five out-of-scope categories are always listed and never verified (NC-D22 detector)", async () => {
    const m = await account("wpd-mem");
    const r = await inspect(m.email);
    await del(r.file, m.email);
    const v = await verify(r.file);
    const nv = (v.out["notVerified"] as { category: string }[]).map((x) => x.category).sort();
    assert.deepEqual(nv, ["CLOUD_LOGGING", "DELETION_LOG", "OTHER_MEMBERS_IDEMPOTENCY", "SUPPORT_MAILBOX", "TRIAL_ELIGIBILITY_RECORDS"]);
    const rv = (v.out["retainedVerified"] as { category: string }[]).map((x) => x.category);
    assert.ok(!rv.some((c) => nv.includes(c)), "no out-of-scope category is reported as verified (NC-D22 detector)");
  });
});
