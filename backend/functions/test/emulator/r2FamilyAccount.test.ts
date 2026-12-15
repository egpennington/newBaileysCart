/**
 * BC-PLAY-READY-01 R2 (PL-PP-WP03-55, -56): members.leave, members.remove, account.delete, the
 * content-purge and account-cleanup workers, against the Firestore and Auth emulators. Handlers are
 * called directly with a FakeClock; the callable wire is covered in test/e2e.
 *
 * Households: Mom owns The Parks (F) with Joe as member; Joe also belongs to Cara's family (H), so
 * every change to F is checked for isolation in H. Each test builds its own households.
 */
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { beforeEach, describe, test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import { FakeBillingProvider, FAKE_PAID_PREFIX } from "../../src/billing/fakeProvider.js";
import { accountDeleteHandler } from "../../src/commands/accountDelete.js";
import type { AccountDeleteDeps } from "../../src/commands/accountDelete.js";
import { accountGetSessionHandler } from "../../src/commands/accountGetSession.js";
import { accountSetProfileHandler } from "../../src/commands/accountSetProfile.js";
import { familiesCreateHandler } from "../../src/commands/familiesCreate.js";
import { invitesAcceptHandler, invitesCreateHandler, itemsAddHandler } from "../../src/commands/familySync.js";
import { invitesPreviewHandler } from "../../src/commands/invitesPreview.js";
import { membersLeaveHandler } from "../../src/commands/membersLeave.js";
import { membersListHandler } from "../../src/commands/membersList.js";
import { membersRemoveHandler } from "../../src/commands/membersRemove.js";
import { RECENT_AUTH_MAX_AGE_MS } from "../../src/domain/confirmation.js";
import { MAX_PROVIDER_ATTEMPTS, retryDelayMs } from "../../src/domain/lifecycle.js";
import { memberRefFor } from "../../src/domain/memberRef.js";
import type { AccountAuthPort, DeletionStep } from "../../src/persistence/accountDeletion.js";
import { DELETED_ACCOUNT_GUARD_MS, deletionRecordId, firebaseAuthPort, remainingReferences } from "../../src/persistence/accountDeletion.js";
import { PURGE_TARGET_MS } from "../../src/persistence/lifecycleStore.js";
import { overdueDeletionWork, purgeFamily, runAccountDeletionWork, runPurgeWork } from "../../src/workers/deletionWorkers.js";
import { FakeClock, adminAuth, clearAuth, clearFirestore, db, expectDomainError, newOpId, uniqueUid } from "../support/emulator.js";

const T0 = Date.UTC(2026, 11, 4, 12, 0, 0, 0);
const clock = new FakeClock(T0);
const deps = { db, clock };
const V = "v0.4";
const createFamily = familiesCreateHandler(deps);
const createInvite = invitesCreateHandler(deps);
const acceptInvite = invitesAcceptHandler(deps);
const setProfile = accountSetProfileHandler(deps);
const listMembers = membersListHandler(deps);
const preview = invitesPreviewHandler(deps);
const addItem = itemsAddHandler(deps);
const leave = membersLeaveHandler(deps);
const remove = membersRemoveHandler(deps);
const session = accountGetSessionHandler({ db, clock, integrityLog: () => undefined });

const verified = (uid: string) => ({ uid, emailVerified: true });
/** Signed in `agoMs` before the FakeClock's now (auth_time is in whole seconds). */
const signedIn = (uid: string, agoMs = 0) => ({ uid, emailVerified: true, authTimeSeconds: Math.floor((clock.nowMillis() - agoMs) / 1000) });

const realAuth = firebaseAuthPort(adminAuth);
const logs: string[] = [];
function deleter(over: Partial<AccountDeleteDeps> = {}) {
  return accountDeleteHandler({ db, clock, provider: new FakeBillingProvider(), auth: realAuth, log: (m) => logs.push(m), ...over });
}
const deleteReq = () => ({ apiVersion: V, opId: newOpId() });
const workDeps = (over: { auth?: AccountAuthPort; failBefore?: (s: DeletionStep | "finalize") => void } = {}) => ({
  db,
  clock,
  auth: over.auth ?? realAuth,
  log: (m: string) => logs.push(m),
  ...(over.failBefore ? { failBefore: over.failBefore } : {}),
});

async function family(owner: string, name: string): Promise<string> {
  await adminAuth.createUser({ uid: owner }).catch(() => undefined);
  return (await createFamily(verified(owner), { apiVersion: V, opId: newOpId(), payload: { displayName: name } })).data.familyId;
}
async function join(uid: string, owner: string, familyId: string): Promise<void> {
  await adminAuth.createUser({ uid }).catch(() => undefined);
  const code = (await createInvite(verified(owner), { apiVersion: V, opId: newOpId(), familyId, familyEpoch: 1 })).data.code;
  await acceptInvite(verified(uid), { apiVersion: V, opId: newOpId(), code });
}
const named = (uid: string, displayName: string) => setProfile(verified(uid), { apiVersion: V, opId: newOpId(), payload: { displayName } });
async function add(uid: string, familyId: string, name: string): Promise<string> {
  const itemId = randomUUID();
  await addItem(verified(uid), { apiVersion: V, opId: newOpId(), familyId, familyEpoch: 1, itemId, name, category: "DAIRY", operationCreatedAtMs: clock.nowMillis() });
  return itemId;
}
const leaveReq = (familyId: string, opId = newOpId()) => ({ apiVersion: V, opId, familyId, familyEpoch: 1 });
const removeReq = (familyId: string, memberRef: string, opId = newOpId()) => ({ apiVersion: V, opId, familyId, familyEpoch: 1, memberRef });
const state = async (path: string) => (await db.doc(path).get()).data();
async function refOf(owner: string, familyId: string, name: string): Promise<string> {
  const rows = (await listMembers(verified(owner), { apiVersion: V, familyId })).data.members;
  const row = rows.find((m) => m.displayName === name);
  assert.ok(row?.memberRef, `memberRef for ${name}`);
  return row.memberRef;
}
async function expireTrial(familyId: string): Promise<void> {
  await db.doc(`families/${familyId}`).update({ trialEndsAt: Timestamp.fromMillis(clock.nowMillis() - 1) });
}

/** Mom owns F (The Parks) with Joe; Cara owns H with Joe. Names are set. */
async function households() {
  const MOM = uniqueUid("r2-mom");
  const JOE = uniqueUid("r2-joe");
  const CARA = uniqueUid("r2-cara");
  const F = await family(MOM, "The Parks");
  const H = await family(CARA, "The Cs");
  await join(JOE, MOM, F);
  await join(JOE, CARA, H);
  await named(MOM, "Mom");
  await named(JOE, "Joe");
  await named(CARA, "Cara");
  return { MOM, JOE, CARA, F, H };
}

// Every test builds its own households on empty emulators, so worker runs see only that test's jobs.
beforeEach(async () => {
  await clearFirestore();
  await clearAuth();
  clock.millis = T0;
  logs.length = 0;
});

describe("members.leave", () => {
  test("a member leaves: both edges REVOKED (LEFT), access ends at once, the other family is untouched", async () => {
    const { MOM, JOE, F, H } = await households();
    const opId = newOpId();
    const res = await leave(verified(JOE), leaveReq(F, opId));
    assert.deepEqual(res.data, { familyId: F, left: true });
    for (const path of [`families/${F}/members/${JOE}`, `users/${JOE}/memberships/${F}`]) {
      const d = await state(path);
      assert.equal(d?.["state"], "REVOKED");
      assert.equal(d?.["endReason"], "LEFT");
    }
    await expectDomainError(add(JOE, F, "Eggs"), "MEMBERSHIP_REVOKED");
    await expectDomainError(listMembers(verified(JOE), { apiVersion: V, familyId: F }), "MEMBERSHIP_REVOKED");
    assert.deepEqual((await listMembers(verified(MOM), { apiVersion: V, familyId: F })).data.members.map((m) => m.displayName), ["Mom"]);
    // Multi-family isolation: H is unchanged and still writable for Joe.
    assert.equal((await state(`families/${H}/members/${JOE}`))?.["state"], "ACTIVE");
    await add(JOE, H, "Bread");
    const joined = (await session(verified(JOE), { apiVersion: V })).data.joinedFamilies.map((f) => f.familyId);
    assert.deepEqual(joined, [H]);
    // A replay returns the original answer.
    assert.deepEqual((await leave(verified(JOE), leaveReq(F, opId))).data, res.data);
  });

  test("NC-150 detector: the owner cannot leave", async () => {
    const { MOM, F } = await households();
    await expectDomainError(leave(verified(MOM), leaveReq(F)), "OWNER_CANNOT_LEAVE");
    assert.equal((await state(`families/${F}/members/${MOM}`))?.["state"], "ACTIVE");
  });

  test("NC-151 detector: leaving one family never changes another family's membership", async () => {
    const { JOE, F, H } = await households();
    await leave(verified(JOE), leaveReq(F));
    assert.equal((await state(`families/${H}/members/${JOE}`))?.["state"], "ACTIVE");
    assert.equal((await state(`users/${JOE}/memberships/${H}`))?.["state"], "ACTIVE");
  });

  test("allowed during an expired (read-only) trial; a non-member gets NOT_FOUND; leaving twice is a success", async () => {
    const { JOE, F } = await households();
    await expireTrial(F);
    await expectDomainError(add(JOE, F, "Eggs"), "READ_ONLY");
    await leave(verified(JOE), leaveReq(F));
    await leave(verified(JOE), leaveReq(F));
    await expectDomainError(leave(verified(uniqueUid("r2-stranger")), leaveReq(F)), "NOT_FOUND");
  });
});

describe("members.remove (opaque memberRef)", () => {
  test("members.list gives the owner a memberRef for MEMBER rows only; never a uid, and nothing for members", async () => {
    const { MOM, JOE, F } = await households();
    const ownerView = (await listMembers(verified(MOM), { apiVersion: V, familyId: F })).data.members;
    assert.equal(ownerView.find((m) => m.role === "OWNER")?.memberRef, null);
    assert.match(ownerView.find((m) => m.role === "MEMBER")?.memberRef ?? "", /^[A-Za-z0-9_-]{22}$/);
    const memberView = (await listMembers(verified(JOE), { apiVersion: V, familyId: F })).data.members;
    assert.ok(memberView.every((m) => m.memberRef === null));
    // NC-155 detector: no uid appears anywhere in either answer.
    for (const view of [ownerView, memberView]) {
      const text = JSON.stringify(view);
      for (const uid of [MOM, JOE]) assert.ok(!text.includes(uid), `uid ${uid} leaked`);
    }
  });

  test("the owner removes Joe: REVOKED (REMOVED) on both edges, access ends, H untouched; items stay", async () => {
    const { MOM, JOE, F, H } = await households();
    const milk = await add(JOE, F, "Milk");
    await remove(verified(MOM), removeReq(F, await refOf(MOM, F, "Joe")));
    for (const path of [`families/${F}/members/${JOE}`, `users/${JOE}/memberships/${F}`]) assert.equal((await state(path))?.["endReason"], "REMOVED");
    await expectDomainError(add(JOE, F, "Eggs"), "MEMBERSHIP_REVOKED");
    assert.equal((await state(`families/${F}/listItems/${milk}`))?.["name"], "Milk");
    assert.equal((await state(`families/${H}/members/${JOE}`))?.["state"], "ACTIVE");
  });

  test("NC-152 detector: a member cannot remove anyone", async () => {
    const { MOM, JOE, F } = await households();
    const ref = await refOf(MOM, F, "Joe");
    await expectDomainError(remove(verified(JOE), removeReq(F, ref)), "OWNER_REQUIRED");
    assert.equal((await state(`families/${F}/members/${JOE}`))?.["state"], "ACTIVE");
  });

  test("NC-153 detector: the owner cannot be removed, even with a correctly derived reference", async () => {
    const { MOM, F } = await households();
    const joinedAt = (await state(`families/${F}/members/${MOM}`))?.["joinedAt"] as Timestamp;
    await expectDomainError(remove(verified(MOM), removeReq(F, memberRefFor(F, MOM, joinedAt.toMillis()))), "CANNOT_REMOVE_OWNER");
  });

  test("an unknown, stale or other-family reference gets MEMBER_NOT_FOUND; a re-joined member has a new reference", async () => {
    const { MOM, JOE, CARA, F, H } = await households();
    const old = await refOf(MOM, F, "Joe");
    await expectDomainError(remove(verified(MOM), removeReq(F, "A".repeat(22))), "MEMBER_NOT_FOUND");
    await expectDomainError(remove(verified(CARA), removeReq(H, old)), "MEMBER_NOT_FOUND");
    await remove(verified(MOM), removeReq(F, old));
    await expectDomainError(remove(verified(MOM), removeReq(F, old)), "MEMBER_NOT_FOUND");
    clock.advance(1000);
    await join(JOE, MOM, F);
    const fresh = await refOf(MOM, F, "Joe");
    assert.notEqual(fresh, old);
    await expectDomainError(remove(verified(MOM), removeReq(F, old)), "MEMBER_NOT_FOUND");
  });

  test("allowed during an expired (read-only) trial", async () => {
    const { MOM, F } = await households();
    await expireTrial(F);
    await remove(verified(MOM), removeReq(F, await refOf(MOM, F, "Joe")));
  });
});

describe("account.delete", () => {
  test("NC-158 detector: a sign-in older than 5 minutes, or none, is refused and changes nothing", async () => {
    const { JOE } = await households();
    await expectDomainError(deleter()(signedIn(JOE, RECENT_AUTH_MAX_AGE_MS), deleteReq()), "RECENT_SIGN_IN_REQUIRED");
    await expectDomainError(deleter()(verified(JOE), deleteReq()), "RECENT_SIGN_IN_REQUIRED");
    assert.equal((await db.doc(`accountDeletions/${deletionRecordId(JOE)}`).get()).exists, false);
    assert.ok((await adminAuth.getUser(JOE)).uid);
  });

  test("a member deletes their account: memberships revoked, every reference gone, Auth user deleted, families intact", async () => {
    const { MOM, JOE, CARA, F, H } = await households();
    const milk = await add(JOE, F, "Milk");
    const res = await deleter()(signedIn(JOE), deleteReq());
    assert.equal(res.data.deletion, "COMPLETED");
    await assert.rejects(adminAuth.getUser(JOE), (e: { code?: string }) => e.code === "auth/user-not-found");
    assert.deepEqual(await remainingReferences(db, JOE), []);
    // Shared items stay with the family, attribution removed (R-2).
    assert.equal((await state(`families/${F}/listItems/${milk}`))?.["name"], "Milk");
    assert.equal((await state(`families/${F}/items/${milk}`))?.["createdBy"], null);
    // Both families continue without Joe.
    assert.deepEqual((await listMembers(verified(MOM), { apiVersion: V, familyId: F })).data.members.map((m) => m.displayName), ["Mom"]);
    assert.deepEqual((await listMembers(verified(CARA), { apiVersion: V, familyId: H })).data.members.map((m) => m.displayName), ["Cara"]);
    await add(MOM, F, "Eggs");
    // R-4: the completed record keeps nothing identifying.
    const record = await state(`accountDeletions/${deletionRecordId(JOE)}`);
    assert.equal(record?.["state"], "COMPLETED");
    for (const k of ["uid", "familyIds", "ownedFamilyId"]) assert.ok(!(k in (record ?? {})), k);
  });

  test("while the guard lasts, a still-valid ID token cannot recreate data; the guard record is removed after it", async () => {
    const { MOM, JOE, F } = await households();
    await deleter()(signedIn(JOE), deleteReq());
    await expectDomainError(named(JOE, "Joe again"), "UNAUTHENTICATED");
    await expectDomainError(createFamily(verified(JOE), { apiVersion: V, opId: newOpId(), payload: {} }), "UNAUTHENTICATED");
    const code = (await createInvite(verified(MOM), { apiVersion: V, opId: newOpId(), familyId: F, familyEpoch: 1 })).data.code;
    await expectDomainError(acceptInvite(verified(JOE), { apiVersion: V, opId: newOpId(), code }), "UNAUTHENTICATED");
    await expectDomainError(preview(verified(JOE), { apiVersion: V, code }), "UNAUTHENTICATED");
    assert.deepEqual(await remainingReferences(db, JOE), []);
    clock.advance(DELETED_ACCOUNT_GUARD_MS);
    const work = await runAccountDeletionWork(workDeps());
    assert.ok(work.guardsRemoved >= 1);
    assert.equal((await db.doc(`accountDeletions/${deletionRecordId(JOE)}`).get()).exists, false);
  });

  test("NC-159 detector: an owner's deletion closes and waives the family at once; members lose access before any cleanup", async () => {
    const { MOM, JOE, F } = await households();
    await add(JOE, F, "Milk");
    // Cleanup fails immediately, so only the revocation transaction has run.
    const res = await deleter({ failBefore: () => { throw Object.assign(new Error("injected"), { code: "INJECTED" }); } })(signedIn(MOM), deleteReq());
    assert.equal(res.data.deletion, "IN_PROGRESS");
    assert.equal((await state(`families/${F}`))?.["lifecycleState"], "DELETION_PENDING");
    await expectDomainError(add(JOE, F, "Eggs"), "FAMILY_DELETION_PENDING");
    const entry = (await session(verified(JOE), { apiVersion: V })).data.joinedFamilies.find((f) => f.familyId === F);
    assert.equal(entry?.accessMode, "NONE");
    const job = await state(`purgeJobs/${F}`);
    assert.equal(job?.["state"], "PENDING");
    assert.equal((job?.["dueBy"] as Timestamp).toMillis(), T0 + PURGE_TARGET_MS);
    assert.equal((await adminAuth.getUser(MOM)).uid, MOM, "the Auth user is not deleted before cleanup");
  });

  test("owner deletion end to end: the purge leaves only a minimal record; members' sessions drop the family", async () => {
    const { MOM, JOE, F, H } = await households();
    const milk = await add(JOE, F, "Milk");
    assert.equal((await deleter()(signedIn(MOM), deleteReq())).data.deletion, "COMPLETED");
    assert.deepEqual(await runPurgeWork({ db, clock }), ["PURGED"]);
    const fam = await state(`families/${F}`);
    assert.deepEqual(Object.keys(fam ?? {}).sort(), ["closureCaseId", "contentPurgedAt", "familyEpoch", "lifecycleRevision", "lifecycleState", "ownerUid", "schemaVersion"]);
    assert.equal(fam?.["ownerUid"], "redacted");
    for (const sub of ["items", "listItems", "listMeta", "members"]) assert.equal((await db.collection(`families/${F}/${sub}`).get()).size, 0, sub);
    assert.equal((await state(`families/${F}/listItems/${milk}`)), undefined);
    assert.equal((await state(`users/${JOE}/memberships/${F}`))?.["endReason"], "FAMILY_DELETED");
    assert.deepEqual((await session(verified(JOE), { apiVersion: V })).data.joinedFamilies.map((f) => f.familyId), [H]);
    assert.deepEqual(await remainingReferences(db, MOM), []);
    assert.equal((await state(`purgeJobs/${F}`))?.["state"], "DONE");
    // Running the worker again does nothing.
    assert.deepEqual(await runPurgeWork({ db, clock }), []);
  });

  test("NC-157 detector: a failure before Auth deletion leaves the Auth user disabled (not deleted) and the worker finishes", async () => {
    const { JOE } = await households();
    const fail = (s: DeletionStep | "finalize") => { if (s === "dataDeleted") throw Object.assign(new Error("x"), { code: "INJECTED" }); };
    assert.equal((await deleter({ failBefore: fail })(signedIn(JOE), deleteReq())).data.deletion, "IN_PROGRESS");
    const user = await adminAuth.getUser(JOE);
    assert.equal(user.disabled, true, "disabled before any data is deleted");
    const rec = await state(`accountDeletions/${deletionRecordId(JOE)}`);
    assert.equal(rec?.["state"], "PENDING");
    assert.equal(rec?.["uid"], JOE, "the record keeps what the worker needs: no sign-in required");
    assert.deepEqual(rec?.["steps"], { authDisabled: true, dataDeleted: false, authDeleted: false });
    assert.equal(rec?.["lastErrorCode"], "INJECTED");
    // Not due yet: the backoff is respected.
    assert.deepEqual((await runAccountDeletionWork(workDeps())).outcomes, []);
    clock.advance(retryDelayMs(1));
    assert.deepEqual((await runAccountDeletionWork(workDeps())).outcomes, ["COMPLETED"]);
    await assert.rejects(adminAuth.getUser(JOE));
    assert.deepEqual(await remainingReferences(db, JOE), []);
  });

  test("a failure after Auth deletion leaves no stranded data: the worker finishes from the record alone", async () => {
    const { JOE } = await households();
    const fail = (s: DeletionStep | "finalize") => { if (s === "finalize") throw Object.assign(new Error("x"), { code: "INJECTED" }); };
    await deleter({ failBefore: fail })(signedIn(JOE), deleteReq());
    await assert.rejects(adminAuth.getUser(JOE), (e: { code?: string }) => e.code === "auth/user-not-found");
    const rec = await state(`accountDeletions/${deletionRecordId(JOE)}`);
    assert.equal(rec?.["state"], "PENDING");
    assert.deepEqual(rec?.["steps"], { authDisabled: true, dataDeleted: true, authDeleted: true });
    clock.advance(retryDelayMs(1));
    assert.deepEqual((await runAccountDeletionWork(workDeps())).outcomes, ["COMPLETED"]);
    assert.equal((await state(`accountDeletions/${deletionRecordId(JOE)}`))?.["uid"], undefined);
  });

  test("a failure at Auth deletion itself (data already gone) is retried by the worker", async () => {
    const { JOE } = await households();
    const fail = (s: DeletionStep | "finalize") => { if (s === "authDeleted") throw Object.assign(new Error("x"), { code: "INJECTED" }); };
    await deleter({ failBefore: fail })(signedIn(JOE), deleteReq());
    assert.deepEqual(await remainingReferences(db, JOE), []);
    assert.equal((await adminAuth.getUser(JOE)).disabled, true);
    clock.advance(retryDelayMs(1));
    assert.deepEqual((await runAccountDeletionWork(workDeps())).outcomes, ["COMPLETED"]);
    await assert.rejects(adminAuth.getUser(JOE));
  });

  test("calling account.delete again resumes the same record (idempotent)", async () => {
    const { JOE } = await households();
    let fail = true;
    const hook = (s: DeletionStep | "finalize") => { if (fail && s === "dataDeleted") throw Object.assign(new Error("x"), { code: "INJECTED" }); };
    await deleter({ failBefore: hook })(signedIn(JOE), deleteReq());
    fail = false;
    assert.equal((await deleter({ failBefore: hook })(signedIn(JOE), deleteReq())).data.deletion, "COMPLETED");
  });

  test("retries are bounded: FAILED_REVIEW after the maximum, reported as overdue, with no uid in the log", async () => {
    const { JOE } = await households();
    const broken: AccountAuthPort = { disable: async () => { throw Object.assign(new Error("down"), { code: "auth/internal-error" }); }, remove: async () => undefined };
    await deleter({ auth: broken })(signedIn(JOE), deleteReq());
    for (let i = 1; i < MAX_PROVIDER_ATTEMPTS; i++) {
      clock.advance(retryDelayMs(i));
      await runAccountDeletionWork(workDeps({ auth: broken }));
    }
    const rec = await state(`accountDeletions/${deletionRecordId(JOE)}`);
    assert.equal(rec?.["state"], "FAILED_REVIEW");
    assert.equal(rec?.["lastErrorCode"], "auth/internal-error");
    const report = await overdueDeletionWork({ db, clock, log: (m) => logs.push(m) });
    assert.ok(report.accountDeletions.includes(deletionRecordId(JOE)));
    assert.ok(logs.some((m) => /needs operator review/.test(m)));
    assert.ok(logs.every((m) => !m.includes(JOE)));
    // Access was revoked regardless, and the guard still blocks new data.
    await expectDomainError(named(JOE, "x"), "UNAUTHENTICATED");
  });

  test("a paid or unresolved billing obligation blocks deletion and changes nothing", async () => {
    const { MOM, JOE, F } = await households();
    await db.doc(`familyBilling/${F}`).set({ purchaseState: "ACTIVE", purchaseRef: `${FAKE_PAID_PREFIX}1` });
    await expectDomainError(deleter()(signedIn(MOM), deleteReq()), "ACCOUNT_DELETION_BLOCKED");
    assert.equal((await state(`families/${F}`))?.["lifecycleState"], "ACTIVE");
    assert.equal((await db.doc(`accountDeletions/${deletionRecordId(MOM)}`).get()).exists, false);
    assert.equal((await db.doc(`purgeJobs/${F}`).get()).exists, false);
    await add(JOE, F, "Milk");
  });
});

describe("content purge worker", () => {
  test("NC-160 detector: a purge job for a family that is not DELETION_PENDING deletes nothing", async () => {
    const { JOE, F } = await households();
    const milk = await add(JOE, F, "Milk");
    await db.doc(`purgeJobs/${F}`).set({ familyId: F, state: "PENDING", nextAttemptAt: Timestamp.fromMillis(T0), dueBy: Timestamp.fromMillis(T0 + PURGE_TARGET_MS), attempts: 0 });
    assert.equal(await purgeFamily({ db, clock, log: (m) => logs.push(m) }, db.doc(`purgeJobs/${F}`)), "FAILED_REVIEW");
    assert.equal((await state(`families/${F}/listItems/${milk}`))?.["name"], "Milk");
    assert.equal((await state(`families/${F}`))?.["lifecycleState"], "ACTIVE");
  });

  test("a failed purge is retried, and an unfinished job past 24 hours is reported overdue", async () => {
    const { MOM, F } = await households();
    await deleter()(signedIn(MOM), deleteReq());
    const failing = { db, clock, log: (m: string) => logs.push(m), failBeforeRecord: () => { throw Object.assign(new Error("x"), { code: "INJECTED" }); } };
    assert.deepEqual(await runPurgeWork(failing), ["RETRY_SCHEDULED"]);
    clock.advance(PURGE_TARGET_MS);
    assert.ok((await overdueDeletionWork({ db, clock, log: (m) => logs.push(m) })).purgeJobs.includes(F));
    assert.deepEqual(await runPurgeWork({ db, clock }), ["PURGED"]);
    assert.ok(!(await overdueDeletionWork({ db, clock, log: () => undefined })).purgeJobs.includes(F));
  });
});
