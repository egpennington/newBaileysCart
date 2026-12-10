/**
 * BC-R4b F-1 (PL authorization 2026-12-09; PL rules 1-6, register v1.27; PL-PP-WP03-70, D2): personal
 * account deletion versus owner-authorized family deletion, against the Firestore and Auth emulators.
 * No handler changed in F-1: these tests pin the existing behaviour to the PL's rules.
 *
 *   rule 6  every signed-in user, partly registered included, can delete their own account;
 *   rule 5  a member's deletion leaves the family, its shared data and every other account unchanged
 *           (NC-203, NC-204 detectors);
 *   rule 3  an owner's deletion closes the family; members keep their accounts, profiles and trial
 *           records (NC-207, NC-208 detectors);
 *   rule 4  former members can create their own family (trial rules unchanged) or join another;
 *   rule 1  a member has no command that deletes the family or another account.
 *
 * Households: Mom owns The Parks (F) with Joe and Ann; Cara owns The Cs (H), with Joe, and is also a
 * member of F. Each test builds its own households on empty emulators.
 */
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { beforeEach, describe, test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import { FakeBillingProvider } from "../../src/billing/fakeProvider.js";
import { accountDeleteHandler } from "../../src/commands/accountDelete.js";
import { accountGetSessionHandler } from "../../src/commands/accountGetSession.js";
import { accountSetProfileHandler } from "../../src/commands/accountSetProfile.js";
import { familiesCreateHandler } from "../../src/commands/familiesCreate.js";
import { familiesPrepareLifecycleConfirmationHandler } from "../../src/commands/familiesPrepareLifecycleConfirmation.js";
import { invitesAcceptHandler, invitesCreateHandler, itemsAddHandler } from "../../src/commands/familySync.js";
import { membersListHandler } from "../../src/commands/membersList.js";
import { membersRemoveHandler } from "../../src/commands/membersRemove.js";
import { TRIAL_DURATION_MS } from "../../src/domain/family.js";
import { deletionRecordId, firebaseAuthPort, remainingReferences } from "../../src/persistence/accountDeletion.js";
import { runPurgeWork } from "../../src/workers/deletionWorkers.js";
import { DEMO_ENV } from "../support/lifecycle.js";
import { FakeClock, adminAuth, clearAuth, clearFirestore, db, expectDomainError, newOpId, uniqueUid } from "../support/emulator.js";

const T0 = Date.UTC(2026, 11, 9, 12, 0, 0, 0);
const clock = new FakeClock(T0);
const deps = { db, clock };
const V = "v0.4";
const createFamily = familiesCreateHandler(deps);
const createInvite = invitesCreateHandler(deps);
const acceptInvite = invitesAcceptHandler(deps);
const setProfile = accountSetProfileHandler(deps);
const listMembers = membersListHandler(deps);
const addItem = itemsAddHandler(deps);
const remove = membersRemoveHandler(deps);
const prepare = familiesPrepareLifecycleConfirmationHandler({ db, clock, provider: new FakeBillingProvider(), env: DEMO_ENV });
const session = accountGetSessionHandler({ db, clock, integrityLog: () => undefined });
const deleter = accountDeleteHandler({ db, clock, provider: new FakeBillingProvider(), auth: firebaseAuthPort(adminAuth), log: () => undefined });

const verified = (uid: string) => ({ uid, emailVerified: true });
/** Signed in just now (recent sign-in), verified or not. */
const signedIn = (uid: string, emailVerified = true) => ({ uid, emailVerified, authTimeSeconds: Math.floor(clock.nowMillis() / 1000) });
const deleteReq = () => ({ apiVersion: V, opId: newOpId() });
const state = async (path: string) => (await db.doc(path).get()).data();

async function family(owner: string, name: string): Promise<string> {
  await adminAuth.createUser({ uid: owner }).catch(() => undefined);
  return (await createFamily(verified(owner), { apiVersion: V, opId: newOpId(), payload: { displayName: name } })).data.familyId;
}
async function join(uid: string, owner: string, familyId: string): Promise<void> {
  await adminAuth.createUser({ uid }).catch(() => undefined);
  const code = (await createInvite(verified(owner), { apiVersion: V, opId: newOpId(), familyId, familyEpoch: 1 })).data.code;
  await acceptInvite(verified(uid), { apiVersion: V, opId: newOpId(), code });
}
const named = (uid: string, displayName: string, emailVerified = true) =>
  setProfile({ uid, emailVerified }, { apiVersion: V, opId: newOpId(), payload: { displayName } });
async function add(uid: string, familyId: string, name: string): Promise<string> {
  const itemId = randomUUID();
  await addItem(verified(uid), { apiVersion: V, opId: newOpId(), familyId, familyEpoch: 1, itemId, name, category: "DAIRY" });
  return itemId;
}

async function households() {
  const MOM = uniqueUid("f1-mom");
  const JOE = uniqueUid("f1-joe");
  const ANN = uniqueUid("f1-ann");
  const CARA = uniqueUid("f1-cara");
  const F = await family(MOM, "The Parks");
  const H = await family(CARA, "The Cs");
  await join(JOE, MOM, F);
  await join(ANN, MOM, F);
  await join(CARA, MOM, F);
  await join(JOE, CARA, H);
  for (const [uid, name] of [[MOM, "Mom"], [JOE, "Joe"], [ANN, "Ann"], [CARA, "Cara"]] as const) await named(uid, name);
  return { MOM, JOE, ANN, CARA, F, H };
}

/** Every document of one user that another user's deletion must leave byte-for-byte unchanged. */
async function personal(uid: string) {
  const user = await state(`users/${uid}`);
  const ledger = await state(`trialLedger/${uid}`);
  const edges = (await db.collection(`users/${uid}/memberships`).get()).docs.map((d) => [d.id, d.data()]);
  const auth = await adminAuth.getUser(uid).then((u) => ({ uid: u.uid, disabled: u.disabled }), () => null);
  return { user, ledger, edges, auth };
}
/** A family's document, members and items. */
async function familyState(fid: string) {
  const doc = await state(`families/${fid}`);
  const members = (await db.collection(`families/${fid}/members`).get()).docs.map((d) => [d.id, d.data()]);
  const items = (await db.collection(`families/${fid}/items`).get()).docs.map((d) => [d.id, d.data()]);
  const listItems = (await db.collection(`families/${fid}/listItems`).get()).docs.map((d) => [d.id, d.data()]);
  return { doc, members, items, listItems };
}

beforeEach(async () => {
  await clearFirestore();
  await clearAuth();
  clock.millis = T0;
});

describe("F-1 rule 6: every signed-in user can delete their own account", () => {
  const cases: [string, (uid: string) => Promise<void>, boolean][] = [
    ["just signed up: unverified, no name, no family", async () => undefined, false],
    ["named but unverified, no family", async (uid) => void (await named(uid, "Newbie", false)), false],
    ["verified and named, no family", async (uid) => void (await named(uid, "Solo")), true],
  ];
  for (const [label, setup, emailVerified] of cases) {
    test(`${label}: deleted, nothing left`, async () => {
      const uid = uniqueUid("f1-partial");
      await adminAuth.createUser({ uid, emailVerified });
      await setup(uid);
      const res = await deleter(signedIn(uid, emailVerified), deleteReq());
      assert.equal(res.data.deletion, "COMPLETED");
      await assert.rejects(adminAuth.getUser(uid), (e: { code?: string }) => e.code === "auth/user-not-found");
      assert.deepEqual(await remainingReferences(db, uid), []);
      assert.equal(await state(`users/${uid}`), undefined);
      const record = await state(`accountDeletions/${deletionRecordId(uid)}`);
      assert.equal(record?.["state"], "COMPLETED");
      for (const k of ["uid", "familyIds", "ownedFamilyId"]) assert.ok(!(k in (record ?? {})), k);
    });
  }

  test("recent sign-in is still required for a partly registered account", async () => {
    const uid = uniqueUid("f1-partial-stale");
    await adminAuth.createUser({ uid });
    await expectDomainError(deleter({ uid, emailVerified: false }, deleteReq()), "RECENT_SIGN_IN_REQUIRED");
    assert.equal((await adminAuth.getUser(uid)).uid, uid);
  });

  test("a partly registered account's deletion changes no one else", async () => {
    const { MOM, JOE, F } = await households();
    const before = { mom: await personal(MOM), joe: await personal(JOE), f: await familyState(F) };
    const uid = uniqueUid("f1-partial-iso");
    await adminAuth.createUser({ uid });
    await deleter(signedIn(uid, false), deleteReq());
    assert.deepEqual({ mom: await personal(MOM), joe: await personal(JOE), f: await familyState(F) }, before);
  });
});

describe("F-1 rule 5: a member's deletion is personal only (NC-203, NC-204 detectors)", () => {
  test("Joe deletes his account: both families, their data and every other account are unchanged", async () => {
    const { MOM, JOE, ANN, CARA, F, H } = await households();
    const milk = await add(JOE, F, "Milk");
    const eggs = await add(ANN, F, "Eggs");
    const before = {
      mom: await personal(MOM), ann: await personal(ANN), cara: await personal(CARA),
      f: await familyState(F), h: await familyState(H),
    };
    assert.equal((await deleter(signedIn(JOE), deleteReq())).data.deletion, "COMPLETED");

    // Every other account: Auth user, profile, trial record and membership edges byte-for-byte.
    assert.deepEqual(await personal(MOM), before.mom, "Mom (owner of F)");
    assert.deepEqual(await personal(ANN), before.ann, "Ann (member of F)");
    assert.deepEqual(await personal(CARA), before.cara, "Cara (owner of H, member of F)");

    for (const [fid, was] of [[F, before.f], [H, before.h]] as const) {
      const now = await familyState(fid);
      assert.deepEqual(now.doc, was.doc, `${fid}: the family document (state, epoch, owner, trial) is unchanged`);
      assert.equal(now.doc?.["lifecycleState"], "ACTIVE");
      // Only Joe's own member row ends; every other row is unchanged.
      assert.deepEqual(now.members.filter(([id]) => id !== JOE), was.members.filter(([id]) => id !== JOE), `${fid}: other member rows`);
      assert.deepEqual(now.listItems.map(([id]) => id).sort(), was.listItems.map(([id]) => id).sort(), `${fid}: no list item removed`);
    }
    // Shared data stays; only Joe's attribution goes (R-2).
    assert.equal((await state(`families/${F}/listItems/${milk}`))?.["name"], "Milk");
    assert.equal((await state(`families/${F}/items/${milk}`))?.["createdBy"], null);
    assert.deepEqual(await state(`families/${F}/items/${eggs}`), before.f.items.find(([id]) => id === eggs)?.[1], "Ann's item untouched");
    // The family keeps working for everyone else.
    await add(ANN, F, "Bread");
    assert.deepEqual((await listMembers(verified(MOM), { apiVersion: V, familyId: F })).data.members.map((m) => m.displayName).sort(), ["Ann", "Cara", "Mom"]);
  });
});

describe("F-1 rules 2 and 3: an owner's deletion closes the family; members keep their accounts (NC-207, NC-208 detectors)", () => {
  test("Mom deletes her account: F closes and is purged; Joe, Ann and Cara keep accounts, profiles and trial records", async () => {
    const { MOM, JOE, ANN, CARA, F, H } = await households();
    await add(JOE, F, "Milk");
    const before = { joe: await personal(JOE), ann: await personal(ANN), cara: await personal(CARA), h: await familyState(H) };
    assert.equal(before.joe.ledger, undefined, "Joe never used a trial");
    assert.ok(before.cara.ledger, "Cara used her trial for H");

    assert.equal((await deleter(signedIn(MOM), deleteReq())).data.deletion, "COMPLETED");
    assert.equal((await state(`families/${F}`))?.["lifecycleState"], "DELETION_PENDING");
    assert.deepEqual(await runPurgeWork({ db, clock }), ["PURGED"]);

    for (const [who, uid, was] of [["Joe", JOE, before.joe], ["Ann", ANN, before.ann], ["Cara", CARA, before.cara]] as const) {
      const now = await personal(uid);
      assert.deepEqual(now.auth, was.auth, `${who}: Auth user kept, not disabled`);
      assert.deepEqual(now.user, was.user, `${who}: profile kept`);
      assert.deepEqual(now.ledger, was.ledger, `${who}: trial record unchanged (no inheritance, no reset)`);
      // Their F membership ended with the family; every other edge is unchanged.
      assert.equal((await state(`users/${uid}/memberships/${F}`))?.["endReason"], "FAMILY_DELETED", `${who}: F edge`);
      assert.deepEqual(now.edges.filter(([id]) => id !== F), was.edges.filter(([id]) => id !== F), `${who}: other edges`);
      assert.ok(!(await session(verified(uid), { apiVersion: V })).data.joinedFamilies.some((f) => f.familyId === F), `${who}: F gone from session`);
    }
    assert.deepEqual(await familyState(H), before.h, "Cara's own family H is unchanged");
    assert.equal(await state(`users/${JOE}`).then((u) => u?.["ownedFamilyId"] ?? null), null, "no ownership passed to a member");
    assert.equal(await state(`users/${ANN}`).then((u) => u?.["ownedFamilyId"] ?? null), null, "no ownership passed to a member");
  });
});

describe("F-1 rule 4: former members start or join another family under unchanged trial rules", () => {
  test("after Mom's deletion: Joe creates a family with a fresh 21-day trial; Ann (trial used) gets no new trial; Joe can join H", async () => {
    const { MOM, JOE, ANN, CARA, H } = await households();
    await db.doc(`trialLedger/${ANN}`).set({ consumedAt: Timestamp.fromMillis(T0 - 86_400_000), familyId: "earlier", opId: newOpId() });
    await deleter(signedIn(MOM), deleteReq());
    await runPurgeWork({ db, clock });

    const joes = (await createFamily(verified(JOE), { apiVersion: V, opId: newOpId(), payload: { displayName: "Joe's" } })).data.familyId;
    const jf = await state(`families/${joes}`);
    assert.equal(jf?.["lifecycleState"], "ACTIVE");
    assert.equal(jf?.["ownerUid"], JOE);
    assert.equal(jf?.["trialEndsAt"].toMillis(), T0 + TRIAL_DURATION_MS);
    assert.equal((await state(`trialLedger/${JOE}`))?.["familyId"], joes);

    const anns = (await createFamily(verified(ANN), { apiVersion: V, opId: newOpId(), payload: { displayName: "Ann's" } })).data.familyId;
    assert.equal((await state(`families/${anns}`))?.["lifecycleState"], "UNENTITLED_AWAITING_PAYMENT", "a used trial is not renewed");
    assert.equal((await state(`trialLedger/${ANN}`))?.["familyId"], "earlier");

    // Joe is still a member of H; Ann joins H with an invite.
    const code = (await createInvite(verified(CARA), { apiVersion: V, opId: newOpId(), familyId: H, familyEpoch: 1 })).data.code;
    await acceptInvite(verified(ANN), { apiVersion: V, opId: newOpId(), code });
    const annFamilies = (await session(verified(ANN), { apiVersion: V })).data.joinedFamilies.map((f) => f.familyId).sort();
    assert.deepEqual(annFamilies, [anns, H].sort());
  });
});

describe("F-1 rule 1: a member cannot delete the family or another account", () => {
  test("close, remove and a targeted delete are all refused, and nothing changes", async () => {
    const { MOM, JOE, ANN, F } = await households();
    const before = { mom: await personal(MOM), ann: await personal(ANN), f: await familyState(F) };
    await expectDomainError(prepare(signedIn(JOE), { apiVersion: V, opId: newOpId(), familyId: F, action: "CLOSE" }), "OWNER_REQUIRED");
    // The owner check comes before the reference is resolved (membersRemove.ts), so any well-formed reference.
    await expectDomainError(remove(verified(JOE), { apiVersion: V, opId: newOpId(), familyId: F, familyEpoch: 1, memberRef: "A".repeat(22) }), "OWNER_REQUIRED");
    await expectDomainError(deleter(signedIn(JOE), { ...deleteReq(), uid: MOM }), "VALIDATION_FAILED");
    await expectDomainError(deleter(signedIn(JOE), { ...deleteReq(), familyId: F }), "VALIDATION_FAILED");
    assert.deepEqual({ mom: await personal(MOM), ann: await personal(ANN), f: await familyState(F) }, before);
    assert.equal((await adminAuth.getUser(JOE)).uid, JOE, "the refused requests did not delete Joe either");
  });
});
