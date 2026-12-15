/**
 * BC-PLAY-READY-01 R4a (PL-PP-WP03-64; NC-168, NC-169, NC-170, NC-171): the "billing not offered"
 * provider (PL P4), the deletion-work leases, and the hosted scheduled ticks, against the Firestore
 * and Auth emulators. Handlers and workers are called directly with a FakeClock.
 */
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { beforeEach, describe, test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import type { DocumentReference } from "firebase-admin/firestore";
import { BILLING_MODE_NOT_OFFERED, notOfferedBillingProvider } from "../../src/billing/notOfferedProvider.js";
import { accountDeleteHandler } from "../../src/commands/accountDelete.js";
import type { AccountDeleteDeps } from "../../src/commands/accountDelete.js";
import { familiesCloseHandler } from "../../src/commands/familiesClose.js";
import { familiesCreateHandler } from "../../src/commands/familiesCreate.js";
import { invitesAcceptHandler, invitesCreateHandler, itemsAddHandler } from "../../src/commands/familySync.js";
import { RECOVERY_WINDOW_MS } from "../../src/domain/family.js";
import { retryDelayMs } from "../../src/domain/lifecycle.js";
import { issueConfirmationToken } from "../../src/persistence/lifecycleStore.js";
import type { AccountAuthPort } from "../../src/persistence/accountDeletion.js";
import { deletionRecordId, firebaseAuthPort, remainingReferences } from "../../src/persistence/accountDeletion.js";
import { WORK_LEASE_MS, processAccountDeletion, purgeFamily } from "../../src/workers/deletionWorkers.js";
import { runDeletionTick, runLifecycleTick } from "../../src/workers/scheduledWork.js";
import { operatorDeleteAccount } from "../../src/ops/operatorAccountDeletion.js";
import { FakeClock, adminAuth, clearAuth, clearFirestore, db, expectDomainError, newOpId, uniqueUid } from "../support/emulator.js";

const T0 = Date.UTC(2026, 11, 7, 12, 0, 0, 0);
const clock = new FakeClock(T0);
const V = "v0.4";
const createFamily = familiesCreateHandler({ db, clock });
const createInvite = invitesCreateHandler({ db, clock });
const acceptInvite = invitesAcceptHandler({ db, clock });
const addItem = itemsAddHandler({ db, clock });
const notOffered = notOfferedBillingProvider(db);
const realAuth = firebaseAuthPort(adminAuth);
const logs: string[] = [];

const verified = (uid: string) => ({ uid, emailVerified: true });
const signedIn = (uid: string) => ({ uid, emailVerified: true, authTimeSeconds: Math.floor(clock.nowMillis() / 1000) });
const deleteReq = () => ({ apiVersion: V, opId: newOpId() });
const state = async (path: string) => (await db.doc(path).get()).data();
const injected = () => {
  throw Object.assign(new Error("injected"), { code: "INJECTED" });
};

function deleter(over: Partial<AccountDeleteDeps> = {}) {
  return accountDeleteHandler({ db, clock, provider: notOffered, auth: realAuth, log: (m) => logs.push(m), ...over });
}
const workDeps = (over: { auth?: AccountAuthPort } = {}) => ({ db, clock, auth: over.auth ?? realAuth, log: (m: string) => logs.push(m) });

async function family(owner: string): Promise<string> {
  await adminAuth.createUser({ uid: owner }).catch(() => undefined);
  return (await createFamily(verified(owner), { apiVersion: V, opId: newOpId(), payload: { displayName: "The Parks" } })).data.familyId;
}
async function withMember(): Promise<{ MOM: string; JOE: string; F: string }> {
  const MOM = uniqueUid("r4a-mom");
  const JOE = uniqueUid("r4a-joe");
  const F = await family(MOM);
  await adminAuth.createUser({ uid: JOE }).catch(() => undefined);
  const code = (await createInvite(verified(MOM), { apiVersion: V, opId: newOpId(), familyId: F, familyEpoch: 1 })).data.code;
  await acceptInvite(verified(JOE), { apiVersion: V, opId: newOpId(), code });
  await addItem(verified(JOE), { apiVersion: V, opId: newOpId(), familyId: F, familyEpoch: 1, itemId: randomUUID(), name: "Milk", category: "DAIRY", operationCreatedAtMs: clock.nowMillis() });
  return { MOM, JOE, F };
}

beforeEach(async () => {
  await clearFirestore();
  await clearAuth();
  clock.millis = T0;
  logs.length = 0;
});

describe("families.create writes the explicit NOT_OFFERED billing record (PL P4)", () => {
  test("exactly purchaseState NONE, purchaseRef null, billingMode NOT_OFFERED, createdAt, schemaVersion", async () => {
    const F = await family(uniqueUid("r4a-owner"));
    const rec = await state(`familyBilling/${F}`);
    assert.deepEqual(Object.keys(rec ?? {}).sort(), ["billingMode", "createdAt", "purchaseRef", "purchaseState", "schemaVersion"]);
    assert.equal(rec?.["purchaseState"], "NONE");
    assert.equal(rec?.["purchaseRef"], null);
    assert.equal(rec?.["billingMode"], BILLING_MODE_NOT_OFFERED);
    assert.equal((rec?.["createdAt"] as Timestamp).toMillis(), T0);
  });
});

describe("NOT_OFFERED provider: owner deletion works; anything but the explicit record fails closed", () => {
  test("an owner of a family created with the record deletes their account; the family closes at once", async () => {
    const { MOM, JOE, F } = await withMember();
    assert.equal(await notOffered.checkLiability({ familyId: F, ownerUid: MOM, purchaseRef: null }), "NONE");
    assert.equal((await deleter()(signedIn(MOM), deleteReq())).data.deletion, "COMPLETED");
    assert.equal((await state(`families/${F}`))?.["lifecycleState"], "DELETION_PENDING");
    const caseId = (await state(`families/${F}`))?.["closureCaseId"] as string;
    assert.equal((await state(`closureCases/${caseId}`))?.["liabilitySource"], "NOT_OFFERED");
    await expectDomainError(addItem(verified(JOE), { apiVersion: V, opId: newOpId(), familyId: F, familyEpoch: 1, itemId: randomUUID(), name: "Eggs", category: "DAIRY", operationCreatedAtMs: clock.nowMillis() }), "FAMILY_DELETION_PENDING");
  });

  const variants: ReadonlyArray<readonly [string, Record<string, unknown> | null]> = [
    ["missing record", null],
    ["PENDING", { purchaseState: "PENDING", purchaseRef: null, billingMode: "NOT_OFFERED" }],
    ["ACTIVE", { purchaseState: "ACTIVE", purchaseRef: "fake-paid-x", billingMode: "NOT_OFFERED" }],
    ["unknown state", { purchaseState: "REFUNDED", purchaseRef: null, billingMode: "NOT_OFFERED" }],
    ["lower-case none", { purchaseState: "none", purchaseRef: null, billingMode: "NOT_OFFERED" }],
    ["purchaseRef set", { purchaseState: "NONE", purchaseRef: "ref-1", billingMode: "NOT_OFFERED" }],
    ["purchaseRef absent", { purchaseState: "NONE", billingMode: "NOT_OFFERED" }],
    ["billingMode absent (the 3A seed shape)", { purchaseState: "NONE", purchaseRef: null }],
    ["billingMode other", { purchaseState: "NONE", purchaseRef: null, billingMode: "OFFERED" }],
    ["unknown extra field", { purchaseState: "NONE", purchaseRef: null, billingMode: "NOT_OFFERED", orderId: "GPA.1" }],
    ["createdAt not a timestamp", { purchaseState: "NONE", purchaseRef: null, billingMode: "NOT_OFFERED", createdAt: "2026-12-07" }],
  ];
  for (const [label, record] of variants) {
    test(`NC-168 detector: ${label} -> ACCOUNT_DELETION_BLOCKED, nothing changes`, async () => {
      const { MOM, JOE, F } = await withMember();
      if (record === null) await db.doc(`familyBilling/${F}`).delete();
      else await db.doc(`familyBilling/${F}`).set(record);
      assert.equal(await notOffered.checkLiability({ familyId: F, ownerUid: MOM, purchaseRef: null }), "UNRESOLVED");
      await expectDomainError(deleter()(signedIn(MOM), deleteReq()), "ACCOUNT_DELETION_BLOCKED");
      assert.equal((await state(`families/${F}`))?.["lifecycleState"], "ACTIVE");
      assert.equal((await db.doc(`accountDeletions/${deletionRecordId(MOM)}`).get()).exists, false);
      assert.equal((await db.doc(`purgeJobs/${F}`).get()).exists, false);
      assert.equal((await state(`users/${JOE}/memberships/${F}`))?.["state"], "ACTIVE");
    });
  }

  test("families.close with the NOT_OFFERED provider: zero liability, straight to CLOSING", async () => {
    const MOM = uniqueUid("r4a-close");
    const F = await family(MOM);
    const close = familiesCloseHandler({ db, clock, provider: notOffered });
    const token = (await issueConfirmationToken(db, clock.nowMillis(), { uid: MOM, familyId: F, action: "families.close", familyEpoch: 1 })).token;
    const res = await close(verified(MOM), { apiVersion: V, opId: newOpId(), familyId: F, familyEpoch: 1, confirmationToken: token });
    assert.equal(res.data.lifecycleState, "CLOSING");
  });

  test("cancellation is never possible", async () => {
    await assert.rejects(notOffered.requestCancellation({ caseId: "c", familyId: "f", purchaseRef: null }));
  });
});

describe("deletion-work leases: overlapping runs (PL requirement 3)", () => {
  async function pendingRecord(): Promise<{ JOE: string; ref: DocumentReference }> {
    const { JOE } = await withMember();
    assert.equal((await deleter({ failBefore: injected })(signedIn(JOE), deleteReq())).data.deletion, "IN_PROGRESS");
    clock.advance(retryDelayMs(1));
    return { JOE, ref: db.doc(`accountDeletions/${deletionRecordId(JOE)}`) };
  }

  test("NC-169 detector: two concurrent runs on one record: exactly one does the work, no failure is recorded", async () => {
    const { JOE, ref } = await pendingRecord();
    const outcomes = await Promise.all([processAccountDeletion(workDeps(), ref), processAccountDeletion(workDeps(), ref)]);
    assert.equal(outcomes.filter((o) => o === "COMPLETED").length, 1, JSON.stringify(outcomes));
    assert.ok(outcomes.every((o) => o === "COMPLETED" || o === "IN_PROGRESS" || o === "NOT_PENDING"), JSON.stringify(outcomes));
    const rec = await state(ref.path);
    assert.equal(rec?.["state"], "COMPLETED");
    assert.equal(rec?.["uid"], undefined);
    assert.deepEqual(await remainingReferences(db, JOE), []);
  });

  test("two overlapping scheduled ticks: one completes the record, neither reports a failure", async () => {
    const { ref } = await pendingRecord();
    const [a, b] = await Promise.all([runDeletionTick({ ...workDeps(), tickLog: () => undefined }), runDeletionTick({ ...workDeps(), tickLog: () => undefined })]);
    assert.equal((a.accountDeletions["COMPLETED"] ?? 0) + (b.accountDeletions["COMPLETED"] ?? 0), 1);
    for (const r of [a, b]) {
      assert.equal(r.accountDeletions["RETRY_SCHEDULED"], undefined);
      assert.equal(r.accountDeletions["FAILED_REVIEW"], undefined);
    }
    assert.equal((await state(ref.path))?.["state"], "COMPLETED");
  });

  test("a live lease blocks a second run; after the lease expires the next run takes over and finishes", async () => {
    const { ref } = await pendingRecord();
    await ref.update({ leaseId: "other-run", leaseUntil: Timestamp.fromMillis(clock.nowMillis() + WORK_LEASE_MS) });
    assert.equal(await processAccountDeletion(workDeps(), ref), "IN_PROGRESS");
    assert.equal((await state(ref.path))?.["attempts"], 1, "nothing written");
    clock.advance(WORK_LEASE_MS);
    assert.equal(await processAccountDeletion(workDeps(), ref), "COMPLETED");
  });

  test("NC-170 detector: a run that lost its lease records no failure on the record", async () => {
    const { ref } = await pendingRecord();
    const before = await state(ref.path);
    // The Auth step simulates a takeover by another run (lease replaced), then this run fails.
    const run = processAccountDeletion(
      {
        ...workDeps(),
        auth: {
          disable: async () => {
            await ref.update({ leaseId: "takeover" });
            throw Object.assign(new Error("lost"), { code: "LOST" });
          },
          remove: async () => undefined,
        },
      },
      ref,
    );
    assert.equal(await run, "IN_PROGRESS");
    const after = await state(ref.path);
    assert.equal(after?.["attempts"], before?.["attempts"]);
    assert.equal(after?.["lastErrorCode"], before?.["lastErrorCode"]);
    assert.equal(after?.["state"], "PENDING");
  });

  test("a purge job is claimed too: concurrent purges purge once", async () => {
    const { MOM, F } = await withMember();
    await deleter()(signedIn(MOM), deleteReq());
    const job = db.doc(`purgeJobs/${F}`);
    const outcomes = await Promise.all([purgeFamily({ db, clock }, job), purgeFamily({ db, clock }, job)]);
    assert.equal(outcomes.filter((o) => o === "PURGED").length, 1, JSON.stringify(outcomes));
    assert.ok(outcomes.every((o) => o === "PURGED" || o === "IN_PROGRESS" || o === "NOT_PENDING"), JSON.stringify(outcomes));
    const done = await state(job.path);
    assert.equal(done?.["state"], "DONE");
    assert.equal(done?.["leaseId"], undefined);
  });
});

describe("scheduled ticks: measurable evidence (PL-PP-WP03-64)", () => {
  test("deletion tick: an owner deletion whose inline cleanup failed is finished, the family purged, counts logged without IDs", async () => {
    const { MOM, JOE, F } = await withMember();
    assert.equal((await deleter({ failBefore: injected })(signedIn(MOM), deleteReq())).data.deletion, "IN_PROGRESS");
    clock.advance(retryDelayMs(1));
    const lines: Array<Record<string, string | number>> = [];
    const report = await runDeletionTick({ ...workDeps(), tickLog: (m, f) => lines.push({ m, ...f }) });
    assert.deepEqual(report.accountDeletions, { COMPLETED: 1 });
    assert.deepEqual(report.purges, { PURGED: 1 });
    assert.equal(lines.length, 1);
    assert.equal(lines[0]?.["m"], "scheduled-work");
    assert.equal(lines[0]?.["job"], "deletion");
    assert.equal(lines[0]?.["account_COMPLETED"], 1);
    assert.equal(lines[0]?.["purge_PURGED"], 1);
    const text = JSON.stringify(lines);
    for (const id of [MOM, JOE, F]) assert.ok(!text.includes(id), "no identifiers in the tick log");
    assert.deepEqual(await remainingReferences(db, MOM), []);
    // A second tick finds nothing to do.
    const again = await runDeletionTick({ ...workDeps(), tickLog: () => undefined });
    assert.deepEqual(again.accountDeletions, {});
    assert.deepEqual(again.purges, {});
  });

  test("lifecycle tick: a CLOSING family past its recovery deadline enters DELETION_PENDING; the next deletion tick purges it", async () => {
    const MOM = uniqueUid("r4a-life");
    const F = await family(MOM);
    const close = familiesCloseHandler({ db, clock, provider: notOffered });
    const token = (await issueConfirmationToken(db, clock.nowMillis(), { uid: MOM, familyId: F, action: "families.close", familyEpoch: 1 })).token;
    await close(verified(MOM), { apiVersion: V, opId: newOpId(), familyId: F, familyEpoch: 1, confirmationToken: token });
    const deps = { db, clock, provider: notOffered, log: (m: string) => logs.push(m), tickLog: () => undefined };
    assert.deepEqual((await runLifecycleTick(deps)).recovery, { NOT_DUE: 1 });
    clock.advance(RECOVERY_WINDOW_MS);
    const lines: Array<Record<string, string | number>> = [];
    const report = await runLifecycleTick({ ...deps, tickLog: (m, f) => lines.push({ m, ...f }) });
    assert.deepEqual(report.recovery, { DELETION_PENDING: 1 });
    assert.equal(report.overduePurgeJobs, 0);
    assert.equal(lines[0]?.["job"], "lifecycle");
    assert.ok(!JSON.stringify(lines).includes(F));
    assert.equal((await state(`families/${F}`))?.["lifecycleState"], "DELETION_PENDING");
    assert.deepEqual((await runDeletionTick({ ...workDeps(), tickLog: () => undefined })).purges, { PURGED: 1 });
    // The family is no longer CLOSING, so the lifecycle tick has nothing left to do.
    assert.deepEqual((await runLifecycleTick(deps)).recovery, {});
  });

  test("lifecycle tick reports overdue work: an unfinished purge past 24 hours is counted", async () => {
    const { MOM, F } = await withMember();
    await deleter()(signedIn(MOM), deleteReq());
    await purgeFamily({ db, clock, failBeforeRecord: injected, log: () => undefined }, db.doc(`purgeJobs/${F}`));
    clock.advance(24 * 60 * 60 * 1000);
    const report = await runLifecycleTick({ db, clock, provider: notOffered, log: () => undefined, tickLog: () => undefined });
    assert.equal(report.overduePurgeJobs, 1);
  });
});

describe("account deletion without the app: operator path (PL requirement 2)", () => {
  const users = {
    byEmail: async (e: string) => {
      try {
        const u = await adminAuth.getUserByEmail(e);
        return { uid: u.uid, emailVerified: u.emailVerified };
      } catch {
        return null;
      }
    },
  };
  const operator = () => ({ db, clock, provider: notOffered, auth: realAuth, log: (m: string) => logs.push(m), users });

  test("a member's request: the same deletion as in the app; output has the record hash, never the uid", async () => {
    const { JOE, F } = await withMember();
    await adminAuth.updateUser(JOE, { email: "joe@example.test" });
    const res = await operatorDeleteAccount(operator(), " Joe@Example.test ", "joe@example.test");
    assert.deepEqual(res, { outcome: "COMPLETED", record: deletionRecordId(JOE) });
    assert.ok(!JSON.stringify(res).includes(JOE));
    // Completed deletion removes every reference (as the in-app path, R2), so the edge is gone, not revoked.
    assert.equal(await state(`users/${JOE}/memberships/${F}`), undefined);
    assert.equal(await state(`families/${F}/members/${JOE}`), undefined);
    await assert.rejects(adminAuth.getUser(JOE), /no user record|user-not-found/i);
    assert.deepEqual(await remainingReferences(db, JOE), []);
    assert.equal((await state(`families/${F}`))?.["lifecycleState"], "ACTIVE", "the family stays");
  });

  test("an owner's request closes the family exactly as the in-app path does", async () => {
    const { MOM, F } = await withMember();
    await adminAuth.updateUser(MOM, { email: "mom@example.test" });
    assert.equal((await operatorDeleteAccount(operator(), "mom@example.test", "mom@example.test")).outcome, "COMPLETED");
    assert.equal((await state(`families/${F}`))?.["lifecycleState"], "DELETION_PENDING");
  });

  test("an unknown address changes nothing; a confirmation that differs, or a non-address, is refused", async () => {
    const { JOE, F } = await withMember();
    await adminAuth.updateUser(JOE, { email: "joe@example.test" });
    assert.deepEqual(await operatorDeleteAccount(operator(), "nobody@example.test", "nobody@example.test"), { outcome: "NO_ACCOUNT" });
    await assert.rejects(operatorDeleteAccount(operator(), "joe@example.test", "jo@example.test"), /confirmation/);
    await assert.rejects(operatorDeleteAccount(operator(), "joe", "joe"), /not an email/);
    assert.equal((await state(`users/${JOE}/memberships/${F}`))?.["state"], "ACTIVE");
    assert.equal((await db.doc(`accountDeletions/${deletionRecordId(JOE)}`).get()).exists, false);
  });
});
