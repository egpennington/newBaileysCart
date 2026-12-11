/**
 * BC-ELIG-01 (register v1.29; A3-PLAY ELIG amendment; architecture document 14) against the Firestore and
 * Auth emulators, with the emulator-only test keys. ProofPoints PL-PP-WP03-72, -73, -79, -80, -81, -82,
 * -84 (server side), -85. Handlers are called directly with a FakeClock.
 */
import { strict as assert } from "node:assert";
import { beforeEach, describe, test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import { FakeBillingProvider } from "../../src/billing/fakeProvider.js";
import { notOfferedBillingRecord } from "../../src/billing/notOfferedProvider.js";
import { accountConfirmEmailHandler } from "../../src/commands/accountConfirmEmail.js";
import { accountDeleteHandler } from "../../src/commands/accountDelete.js";
import { accountGetSessionHandler } from "../../src/commands/accountGetSession.js";
import { familiesCreateHandler } from "../../src/commands/familiesCreate.js";
import { invitesAcceptHandler, invitesCreateHandler } from "../../src/commands/familySync.js";
import { invitesPreviewHandler } from "../../src/commands/invitesPreview.js";
import { membersRemoveHandler } from "../../src/commands/membersRemove.js";
import { membersListHandler } from "../../src/commands/membersList.js";
import { ELIGIBILITY_RETENTION_MS, MAX_BOUND_REFS } from "../../src/domain/eligibility.js";
import { emulatorKeyRing } from "../../src/eligibility/keys.js";
import type { KeyRing } from "../../src/eligibility/keys.js";
import { firebaseAuthPort } from "../../src/persistence/accountDeletion.js";
import { eligibilityKeyInUse, firebaseEligibilityAuthPort, migrateAccountToPrimary } from "../../src/persistence/eligibility.js";
import type { EligibilityDeps } from "../../src/persistence/eligibility.js";
import { expireEligibilityRecords, recoverUnpayableReservations } from "../../src/workers/eligibilityWorkers.js";
import { FakeClock, PROJECT, adminAuth, clearAuth, clearFirestore, db, expectDomainError, newOpId, uniqueUid } from "../support/emulator.js";

const T0 = Date.UTC(2026, 11, 11, 12, 0, 0, 0);
const DAY = 86_400_000;
const clock = new FakeClock(T0);
const V = "v0.4";

let ring: KeyRing = emulatorKeyRing(PROJECT);
const eligibility: EligibilityDeps = { keys: () => ring, auth: firebaseEligibilityAuthPort(adminAuth) };
const deps = { db, clock, eligibility };
const createFamily = familiesCreateHandler(deps);
const createInvite = invitesCreateHandler(deps);
const acceptInvite = invitesAcceptHandler(deps);
const confirmEmail = accountConfirmEmailHandler(deps);
const preview = invitesPreviewHandler(deps);
const remove = membersRemoveHandler(deps);
const listMembers = membersListHandler(deps);
const session = accountGetSessionHandler({ db, clock, integrityLog: () => undefined });
const deleter = accountDeleteHandler({ db, clock, provider: new FakeBillingProvider(), auth: firebaseAuthPort(adminAuth), log: () => undefined });

const verified = (uid: string) => ({ uid, emailVerified: true });
const signedIn = (uid: string) => ({ uid, emailVerified: true, authTimeSeconds: Math.floor(clock.nowMillis() / 1000) });

async function account(label: string, email: string, emailVerified = true): Promise<string> {
  const uid = uniqueUid(label);
  await adminAuth.createUser({ uid, email, emailVerified });
  return uid;
}
const create = (uid: string, name = "Fam") => createFamily(verified(uid), { apiVersion: V, opId: newOpId(), payload: { displayName: name } });
async function invite(owner: string, familyId: string): Promise<string> {
  const code = (await createInvite(verified(owner), { apiVersion: V, opId: newOpId(), familyId, familyEpoch: 1 })).data.code;
  assert.ok(code, "invite code");
  return code;
}
const accept = (uid: string, code: string) => acceptInvite(verified(uid), { apiVersion: V, opId: newOpId(), code });
const confirm = (uid: string) => confirmEmail(verified(uid), { apiVersion: V, opId: newOpId() });
const del = (uid: string) => deleter(signedIn(uid), { apiVersion: V, opId: newOpId() });
const state = async (path: string) => (await db.doc(path).get()).data();
const records = async () => (await db.collection("trialEligibility").get()).docs.map((d) => ({ id: d.id, ...d.data() }));

/** Every document of these collections, for zero-write checks. */
async function snapshotAll(): Promise<string> {
  const out: Record<string, unknown> = {};
  for (const c of ["families", "familyBilling", "users", "trialLedger", "idempotency", "trialEligibility", "invites"]) {
    out[c] = (await db.collection(c).get()).docs.map((d) => [d.id, d.data()]).sort();
  }
  return JSON.stringify(out);
}

/** An owner with a trial family and a member who accepted. */
async function familyWithMember() {
  const OWNER = await account("e-owner", `owner-${newOpId().slice(0, 6)}@example.com`);
  const MEMBER_EMAIL = `member-${newOpId().slice(0, 6)}@example.com`;
  const MEMBER = await account("e-member", MEMBER_EMAIL);
  const F = (await create(OWNER, "Kims")).data.familyId;
  await accept(MEMBER, await invite(OWNER, F));
  return { OWNER, MEMBER, MEMBER_EMAIL, F };
}

beforeEach(async () => {
  await clearFirestore();
  await clearAuth();
  clock.millis = T0;
  ring = emulatorKeyRing(PROJECT);
});

describe("E-1/E-2/E-3 trial eligibility (PL-PP-WP03-72)", () => {
  test("a new verified account gets the trial; TRIAL_CONSUMED is recorded on the account and on a record that holds no uid or email (NC-223 detector)", async () => {
    const email = "New.Customer@Example.com";
    const uid = await account("e-new", email);
    const res = await create(uid);
    assert.equal(res.data.lifecycleState, "ACTIVE");
    assert.deepEqual((await state(`users/${uid}`))?.["eligibilityFacts"], { trialConsumed: true });
    const recs = await records();
    assert.equal(recs.length, 1);
    const text = JSON.stringify(recs[0]);
    for (const forbidden of [uid, email, email.toLowerCase(), res.data.familyId, "Fam"]) assert.ok(!text.includes(forbidden), `record contains ${forbidden}`);
    assert.deepEqual(Object.keys(recs[0] ?? {}).sort(), ["expiresAt", "facts", "firstFactAt", "holders", "id", "keyId", "schemaVersion"]);
    assert.deepEqual((recs[0] as Record<string, unknown>)["facts"], { trialConsumed: true });
    assert.equal(((recs[0] as Record<string, unknown>)["holders"] as unknown[]).length, 1);
  });

  test("an accepted membership ends eligibility (NC-212 detector); joining stays free", async () => {
    const { MEMBER } = await familyWithMember();
    assert.deepEqual((await state(`users/${MEMBER}`))?.["eligibilityFacts"], { membershipAccepted: true });
    await expectDomainError(create(MEMBER), "SUBSCRIPTION_REQUIRED");
  });

  test("an invitation preview or an expired invitation records nothing (NC-216 detector)", async () => {
    const OWNER = await account("e-owner2", "o2@example.com");
    const GUEST = await account("e-guest", "guest@example.com");
    const F = (await create(OWNER)).data.familyId;
    const code = await invite(OWNER, F);
    await preview(verified(GUEST), { apiVersion: V, code });
    clock.advance(3 * DAY);
    await expectDomainError(accept(GUEST, code), "INVITE_INVALID");
    assert.equal((await state(`users/${GUEST}`))?.["eligibilityFacts"], undefined);
    assert.equal((await create(GUEST)).data.lifecycleState, "ACTIVE", "the guest still gets a trial");
  });

  test("SUBSCRIPTION_REQUIRED writes nothing at all (PL-PP-WP03-73; NC-218, NC-225 detectors)", async () => {
    const { MEMBER } = await familyWithMember();
    const before = await snapshotAll();
    await expectDomainError(create(MEMBER), "SUBSCRIPTION_REQUIRED");
    assert.equal(await snapshotAll(), before);
  });

  test("an owner whose ledger exists (pre-ELIG history) is refused too, before any reservation is written", async () => {
    const uid = await account("e-ledger", "ledger@example.com");
    await db.doc(`trialLedger/${uid}`).set({ consumedAt: Timestamp.fromMillis(T0 - DAY), familyId: "old", opId: newOpId() });
    const before = await snapshotAll();
    await expectDomainError(create(uid), "SUBSCRIPTION_REQUIRED");
    assert.equal(await snapshotAll(), before);
  });

  test("owner limit still comes first (OWNER_ALREADY_HAS_FAMILY before SUBSCRIPTION_REQUIRED)", async () => {
    const uid = await account("e-owner3", "o3@example.com");
    await create(uid);
    await expectDomainError(create(uid), "OWNER_ALREADY_HAS_FAMILY");
  });

  test("an unverified Auth record binds nothing, even if the caller's token says verified (NC-227 detector)", async () => {
    const uid = await account("e-unv", "unv@example.com", false);
    await expectDomainError(confirm(uid), "EMAIL_VERIFICATION_REQUIRED");
  });
});

describe("re-registration and expiry (PL-PP-WP03-79, -82; D-ELIG-G1)", () => {
  test("deleted then re-registered with the same address (case differs): no new trial (NC-213, NC-214, NC-219 detectors)", async () => {
    const a = await account("e-a", "same@example.com");
    await create(a);
    await del(a);
    const rec = (await records())[0] as Record<string, unknown>;
    assert.deepEqual(rec["holders"], []);
    assert.equal((rec["expiresAt"] as Timestamp).toMillis(), T0 + ELIGIBILITY_RETENTION_MS);
    clock.advance(10 * DAY);
    const b = await account("e-b", "  SAME@Example.COM ");
    const before = await snapshotAll();
    await expectDomainError(create(b), "SUBSCRIPTION_REQUIRED");
    assert.equal(await snapshotAll(), before, "the refusal adopts and writes nothing (NC-225 detector)");
  });

  test("confirming before expiry adopts the history for the account's lifetime (NC-224 detector)", async () => {
    const a = await account("e-a2", "keep@example.com");
    await create(a);
    await del(a);
    clock.millis = T0 + ELIGIBILITY_RETENTION_MS - DAY; // one day before expiry
    const b = await account("e-b2", "keep@example.com");
    assert.equal((await confirm(b)).data.bound, 1);
    assert.deepEqual((await state(`users/${b}`))?.["eligibilityFacts"], { trialConsumed: true, adoptedPriorHistory: true });
    clock.millis = T0 + 2 * ELIGIBILITY_RETENTION_MS; // long after the old expiry
    await expireEligibilityRecords({ db, clock });
    await expectDomainError(create(b), "SUBSCRIPTION_REQUIRED");
  });

  test("confirming after expiry: a new trial (accepted limitation; no grace period)", async () => {
    const a = await account("e-a3", "late@example.com");
    await create(a);
    await del(a);
    clock.millis = T0 + ELIGIBILITY_RETENTION_MS + 1;
    const b = await account("e-b3", "late@example.com");
    assert.equal((await confirm(b)).data.bound, 0);
    assert.equal((await create(b)).data.lifecycleState, "ACTIVE");
  });

  test("a stopped worker never extends ineligibility: an expired record still stored doesn't count (NC-232 detector)", async () => {
    const a = await account("e-a4", "stopped@example.com");
    await create(a);
    await del(a);
    clock.millis = T0 + ELIGIBILITY_RETENTION_MS + DAY;
    assert.equal((await records()).length, 1, "worker hasn't run");
    const b = await account("e-b4", "stopped@example.com");
    assert.equal((await create(b)).data.lifecycleState, "ACTIVE");
  });

  test("the worker deletes released records at expiry, never held ones or ones re-held at the same time (NC-215, NC-240 detectors); overdue count reported (NC-241)", async () => {
    const a = await account("e-a5", "w1@example.com");
    const c = await account("e-c5", "w2@example.com");
    await create(a);
    await create(c); // held by c, stays
    await del(a);
    clock.millis = T0 + ELIGIBILITY_RETENTION_MS - 1;
    assert.equal((await expireEligibilityRecords({ db, clock })).deleted, 0, "not before expiresAt");
    clock.millis = T0 + ELIGIBILITY_RETENTION_MS;
    const report = await expireEligibilityRecords({ db, clock });
    assert.equal(report.deleted, 1);
    assert.equal(report.overdue, 0);
    assert.equal((await records()).length, 1, "c's held record stays");
    // A released record re-held just before the run is not deleted.
    const d = await account("e-d5", "w3@example.com");
    await create(d);
    await del(d);
    const e = await account("e-e5", "w3@example.com");
    clock.millis += ELIGIBILITY_RETENTION_MS - DAY;
    await confirm(e);
    clock.millis += 2 * DAY;
    assert.equal((await expireEligibilityRecords({ db, clock })).deleted, 0);
    // Re-held between the worker's query and its delete (NC-240): the expired record no longer counts, so a
    // new account with that address gets a trial, and its TRIAL_CONSUMED fact lands on the same stored
    // record. The worker's transaction re-reads it and keeps it.
    const f = await account("e-f5", "w4@example.com");
    await create(f);
    await del(f);
    const g = await account("e-g5", "w4@example.com");
    clock.millis += ELIGIBILITY_RETENTION_MS + DAY;
    const raced = await expireEligibilityRecords({ db, clock, afterQuery: async () => void (await create(g)) });
    assert.equal(raced.deleted, 0, "a record adopted after the query is never deleted");
    const gRef = ((await state(`users/${g}`))?.["eligibilityRefs"] as { id: string; holder: string }[])[0];
    assert.deepEqual((await state(`trialEligibility/${gRef?.id}`))?.["holders"], [gRef?.holder], "g's new trial fact is kept");
    // Overdue: a released record a day past expiry that the worker can't remove is counted.
    await db.collection("trialEligibility").doc("k1.overdue-probe").set({ keyId: "k1", facts: {}, holders: [], expiresAt: Timestamp.fromMillis(clock.nowMillis() - 2 * DAY), schemaVersion: 1 });
    const r2 = await expireEligibilityRecords({ db, clock }, 0);
    assert.equal(r2.overdue, 1);
  });
});

describe("email changes and shared holds (PL-PP-WP03-80; D-ELIG-E1)", () => {
  test("a changed address is bound too; deletion releases every bound address (NC-228 detector)", async () => {
    const OWNER = await account("e-o6", "o6@example.com");
    const F = (await create(OWNER)).data.familyId;
    const m = await account("e-m6", "first@example.com");
    await accept(m, await invite(OWNER, F));
    await adminAuth.updateUser(m, { email: "second@example.com", emailVerified: true });
    const H = (await create(await account("e-o6b", "o6b@example.com"))).data.familyId;
    const ownerH = (await state(`families/${H}`))?.["ownerUid"] as string;
    await accept(m, await invite(ownerH, H));
    const refs = (await state(`users/${m}`))?.["eligibilityRefs"] as unknown[];
    assert.equal(refs.length, 2);
    await del(m);
    const released = (await records()).filter((r) => (r as Record<string, unknown>)["expiresAt"] !== null);
    assert.equal(released.length, 2, "both of the member's addresses released");
  });

  test(`the ${MAX_BOUND_REFS}-address cap releases the evicted address at once; the account stays ineligible (NC-229 detector)`, async () => {
    const OWNER = await account("e-o7", "o7@example.com");
    const F = (await create(OWNER)).data.familyId;
    const m = await account("e-m7", "addr0@example.com");
    await accept(m, await invite(OWNER, F));
    for (let i = 1; i <= MAX_BOUND_REFS; i++) {
      await adminAuth.updateUser(m, { email: `addr${i}@example.com`, emailVerified: true });
      const G = (await create(await account(`e-g7${i}`, `g7-${i}@example.com`))).data.familyId;
      const gOwner = (await state(`families/${G}`))?.["ownerUid"] as string;
      await accept(m, await invite(gOwner, G));
    }
    assert.equal(((await state(`users/${m}`))?.["eligibilityRefs"] as unknown[]).length, MAX_BOUND_REFS);
    const evicted = (await records()).filter((r) => {
      const x = r as Record<string, unknown>;
      return (x["facts"] as Record<string, unknown>)["membershipAccepted"] === true && x["expiresAt"] !== null;
    });
    assert.equal(evicted.length, 1, "the first address was released on eviction");
    await expectDomainError(create(m), "SUBSCRIPTION_REQUIRED");
  });

  test("two accounts holding one address: deleting one never releases the other's hold (NC-242 detector)", async () => {
    const OWNER = await account("e-o8", "o8@example.com");
    const F = (await create(OWNER)).data.familyId;
    const a = await account("e-a8", "shared@example.com");
    await accept(a, await invite(OWNER, F));
    await adminAuth.updateUser(a, { email: "moved@example.com", emailVerified: true });
    const c = await account("e-c8", "shared@example.com"); // the address is free in Auth now
    assert.equal((await confirm(c)).data.bound, 1);
    await del(a);
    // The shared record, found through c's own bound ref (not any record that happens to have one holder).
    const cRef = ((await state(`users/${c}`))?.["eligibilityRefs"] as { id: string; holder: string }[])[0];
    const shared = await state(`trialEligibility/${cRef?.id}`);
    assert.deepEqual(shared?.["holders"], [cRef?.holder], "the shared record keeps exactly c's hold");
    assert.equal(shared?.["expiresAt"], null);
    await expectDomainError(create(c), "SUBSCRIPTION_REQUIRED");
  });
});

describe("key rotation (PL-PP-WP03-81; D-ELIG-K1)", () => {
  test("lookups use every live key (NC-230); the sole holder migrates on touch; a deleted account's record stays on the old key and blocks retirement (NC-231)", async () => {
    const live = await account("e-live", "live@example.com");
    const gone = await account("e-gone", "gone@example.com");
    await create(live);
    await create(gone);
    await del(gone);
    ring = emulatorKeyRing(PROJECT, ["k1", "k2"], "k2");
    // Re-registration of the deleted address is still refused through the k1 record.
    await expectDomainError(create(await account("e-again", "gone@example.com")), "SUBSCRIPTION_REQUIRED");
    // Bulk migration of the active account moves its k1 record to k2.
    assert.equal(await migrateAccountToPrimary(db, eligibility, live, clock.nowMillis()), 1);
    const ids = (await records()).map((r) => r.id.split(".")[0]).sort();
    assert.deepEqual(ids, ["k1", "k2"], "live moved to k2; the deleted account's record stays on k1");
    assert.equal(await eligibilityKeyInUse(db, "k1"), 1, "k1 can't be retired yet");
    clock.millis = T0 + ELIGIBILITY_RETENTION_MS;
    await expireEligibilityRecords({ db, clock });
    assert.equal(await eligibilityKeyInUse(db, "k1"), 0, "k1 retirable once its last record is gone");
  });
});

describe("concurrency (PL-PP-WP03-72; NC-217 detector)", () => {
  test("create and accept by one person at the same time never lose a fact (x20)", async () => {
    for (let i = 0; i < 20; i++) {
      const OWNER = await account(`e-oc${i}`, `oc${i}@example.com`);
      const F = (await create(OWNER)).data.familyId;
      const code = await invite(OWNER, F);
      const p = await account(`e-pc${i}`, `pc${i}@example.com`);
      const [c, a] = await Promise.allSettled([create(p), accept(p, code)]);
      assert.equal(a.status, "fulfilled", `iteration ${i}: accept`);
      const facts = (await state(`users/${p}`))?.["eligibilityFacts"] as Record<string, unknown>;
      assert.equal(facts["membershipAccepted"], true, `iteration ${i}`);
      if (c.status === "fulfilled") assert.equal(facts["trialConsumed"], true, `iteration ${i}: create committed first`);
      else assert.equal((c.reason as { code?: string }).code, "SUBSCRIPTION_REQUIRED", `iteration ${i}: accept committed first`);
    }
  });
});

describe("concurrency on a shared record (PL-PP-WP03-72, -80; NC-217 detector)", () => {
  test("one account releasing and another adopting the same address at the same time never lose either change (x10, forced interleaving)", async () => {
    const OWNER = await account("e-osr", "osr@example.com");
    const F = (await create(OWNER)).data.familyId;
    for (let i = 0; i < 10; i++) {
      const a = await account(`e-asr${i}`, `sr${i}@example.com`);
      await accept(a, await invite(OWNER, F));
      await adminAuth.updateUser(a, { email: `sr${i}-moved@example.com`, emailVerified: true });
      const c = await account(`e-csr${i}`, `sr${i}@example.com`);
      // Hold c's confirmEmail transaction open between its read and its write while a's deletion commits
      // (bounded, so a transactional read that blocks the deletion can't deadlock the test).
      let deletion: Promise<unknown> = Promise.resolve();
      let first = true;
      const held = accountConfirmEmailHandler({
        db,
        clock,
        eligibility: {
          ...eligibility,
          afterRead: async () => {
            if (!first) return;
            first = false;
            deletion = del(a);
            await Promise.race([deletion, new Promise((r) => setTimeout(r, 1500))]);
          },
        },
      });
      await held(verified(c), { apiVersion: V, opId: newOpId() });
      await deletion;
      const cRefs = ((await state(`users/${c}`))?.["eligibilityRefs"] ?? []) as { id: string; holder: string }[];
      assert.equal(cRefs.length, 1, `iteration ${i}: c bound the shared record`);
      const rec = await state(`trialEligibility/${cRefs[0]?.id}`);
      assert.deepEqual(rec?.["holders"], [cRefs[0]?.holder], `iteration ${i}: exactly c's hold (a's release and c's adoption both kept)`);
      assert.equal(rec?.["expiresAt"], null, `iteration ${i}: held, so no expiry`);
    }
  });
});

describe("session hints (PL-PP-WP03-84 server side; CM-ELIG-05)", () => {
  test("a removed member: endedMembership and PRIOR_MEMBERSHIP, from server state alone", async () => {
    const { OWNER, MEMBER, F } = await familyWithMember();
    const ref = (await listMembers(verified(OWNER), { apiVersion: V, familyId: F })).data.members.find((m) => m.role === "MEMBER")?.memberRef as string;
    await remove(verified(OWNER), { apiVersion: V, opId: newOpId(), familyId: F, familyEpoch: 1, memberRef: ref });
    const s = (await session(verified(MEMBER), { apiVersion: V })).data;
    assert.equal(s.endedMembership, true);
    assert.deepEqual(s.eligibility, { trial: "INELIGIBLE", reason: "PRIOR_MEMBERSHIP" });
    assert.equal(s.trialEligible, false);
  });
  test("a re-registered address with history: ineligible but never 'ended membership' (NC-236 detector, server side)", async () => {
    const a = await account("e-a9", "hist@example.com");
    await create(a);
    await del(a);
    const b = await account("e-b9", "hist@example.com");
    await confirm(b);
    const s = (await session(verified(b), { apiVersion: V })).data;
    assert.equal(s.endedMembership, false);
    assert.deepEqual(s.eligibility, { trial: "INELIGIBLE", reason: "PRIOR_TRIAL" });
  });
  test("a new account: eligible, no ended membership", async () => {
    const s = (await session(verified(await account("e-n9", "n9@example.com")), { apiVersion: V })).data;
    assert.deepEqual([s.eligibility, s.endedMembership, s.trialEligible], [{ trial: "ELIGIBLE", reason: "NONE" }, false, true]);
  });
});

describe("G-02 reservation recovery and F-1 preservation (PL-PP-WP03-85)", () => {
  async function seedReservation(owner: string, billing: Record<string, unknown> | null, expiresAt: number): Promise<string> {
    const F = db.collection("families").doc().id;
    const now = Timestamp.fromMillis(T0 - 2 * DAY);
    await db.doc(`families/${F}`).set({ ownerUid: owner, lifecycleState: "UNENTITLED_AWAITING_PAYMENT", familyEpoch: 1, createdAt: now, reservationCreatedAt: now, reservationExpiresAt: Timestamp.fromMillis(expiresAt), schemaVersion: 1 });
    if (billing) await db.doc(`familyBilling/${F}`).set(billing);
    await db.doc(`families/${F}/members/${owner}`).set({ role: "OWNER", state: "ACTIVE", joinedAt: now });
    await db.doc(`users/${owner}/memberships/${F}`).set({ role: "OWNER", state: "ACTIVE", joinedAt: now });
    await db.doc(`users/${owner}`).set({ ownedFamilyId: F, ownerClaimedAt: now, schemaVersion: 1 });
    await db.doc(`trialLedger/${owner}`).set({ consumedAt: now, familyId: "earlier", opId: newOpId() });
    return F;
  }

  test("an expired NOT_OFFERED reservation is released; the owner can act again (gets SUBSCRIPTION_REQUIRED, not OWNER_ALREADY_HAS_FAMILY) (NC-237 detector)", async () => {
    const owner = await account("e-res", "res@example.com");
    const F = await seedReservation(owner, notOfferedBillingRecord(Timestamp.fromMillis(T0 - 2 * DAY), 1), T0 - DAY);
    await expectDomainError(create(owner), "OWNER_ALREADY_HAS_FAMILY"); // the stranded state (G-02)
    assert.deepEqual(await recoverUnpayableReservations({ db, clock }), ["RELEASED"]);
    assert.equal((await state(`families/${F}`))?.["lifecycleState"], "DELETION_PENDING");
    assert.equal((await state(`users/${owner}`))?.["ownedFamilyId"], null);
    const audits = (await db.collection("ownershipReleaseAudits").where("familyId", "==", F).get()).docs;
    assert.equal(audits[0]?.get("trigger"), "RESERVATION_VOID_NOT_OFFERED");
    await expectDomainError(create(owner), "SUBSCRIPTION_REQUIRED");
  });

  test("not yet expired, or any billing state other than the explicit NOT_OFFERED record, is left alone (NC-238 detector)", async () => {
    const o1 = await account("e-res1", "r1@example.com");
    const o2 = await account("e-res2", "r2@example.com");
    const o3 = await account("e-res3", "r3@example.com");
    const F1 = await seedReservation(o1, notOfferedBillingRecord(Timestamp.fromMillis(T0), 1), T0 + DAY);
    const F2 = await seedReservation(o2, { purchaseState: "PENDING", purchaseRef: "p-1", billingMode: "PLAY" }, T0 - DAY);
    const F3 = await seedReservation(o3, null, T0 - DAY);
    const outcomes = (await recoverUnpayableReservations({ db, clock })).sort();
    assert.deepEqual(outcomes, ["NOT_EXPIRED", "NOT_NOT_OFFERED", "NOT_NOT_OFFERED"]);
    for (const F of [F1, F2, F3]) assert.equal((await state(`families/${F}`))?.["lifecycleState"], "UNENTITLED_AWAITING_PAYMENT");
  });

  test("F-1 boundaries preserved: a member's deletion leaves the family ACTIVE and releases only the member's eligibility (NC-239 detector)", async () => {
    const { OWNER, MEMBER, F } = await familyWithMember();
    await del(MEMBER);
    assert.equal((await state(`families/${F}`))?.["lifecycleState"], "ACTIVE");
    const recs = (await records()) as Record<string, unknown>[];
    assert.equal(recs.filter((r) => (r["holders"] as unknown[]).length === 0).length, 1, "only the member's record released");
    assert.equal(recs.filter((r) => (r["holders"] as unknown[]).length === 1).length, 1, "the owner's record still held");
    assert.ok((await adminAuth.getUser(OWNER)).uid);
  });
});
