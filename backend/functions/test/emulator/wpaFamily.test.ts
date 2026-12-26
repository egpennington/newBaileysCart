/**
 * WP-A family participation Slice 1 (spec r3; PL CM-WPA-FAMILY-IMPL-01), against the Firestore and Auth
 * emulators. Handlers are called directly with a FakeClock. Consent policies here are SYNTHETIC test
 * fixtures: production wiring enables no method (FORGE: scripts/forge/tests/wp-a-family.test.mjs).
 */
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { beforeEach, describe, test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import type { DocumentReference } from "firebase-admin/firestore";
import { FakeBillingProvider } from "../../src/billing/fakeProvider.js";
import { accountDeleteHandler } from "../../src/commands/accountDelete.js";
import { accountRegisterHandler } from "../../src/commands/accountRegister.js";
import { accountSetProfileHandler } from "../../src/commands/accountSetProfile.js";
import {
  childrenActivateHandler,
  childrenDeleteHandler,
  childrenInviteHandler,
  childrenIssueCodeHandler,
  childrenListHandler,
  childrenRedeemHandler,
  childrenWithdrawHandler,
} from "../../src/commands/children.js";
import type { ChildrenDeps } from "../../src/commands/children.js";
import { familiesCreateHandler } from "../../src/commands/familiesCreate.js";
import { invitesAcceptHandler, invitesCreateHandler, itemsAddHandler } from "../../src/commands/familySync.js";
import { invitesPreviewHandler } from "../../src/commands/invitesPreview.js";
import { membersLeaveHandler } from "../../src/commands/membersLeave.js";
import { membersListHandler } from "../../src/commands/membersList.js";
import { accountGetSessionHandler } from "../../src/commands/accountGetSession.js";
import type { DomainErrorCode } from "../../src/contract/errors.js";
import { emulatorKeyRing } from "../../src/eligibility/keys.js";
import { emulatorChildEmailKeyRing } from "../../src/eligibility/childEmailKeys.js";
import { recordConsentGrant } from "../../src/ops/recordConsent.js";
import { REDACTED_UID, deletionRecordId, firebaseAuthPort, remainingReferences } from "../../src/persistence/accountDeletion.js";
import { NO_CONSENT_METHODS, REDEEM_LEASE_MS, SETUP_CODE_TTL_MS, emailHashOf, firebaseServerAuthPort, setupCodeHash } from "../../src/persistence/childRecords.js";
import { runAccountDeletionWork } from "../../src/workers/deletionWorkers.js";
import type { ConsentMethod, ConsentPolicy } from "../../src/persistence/childRecords.js";
import { firebaseEligibilityAuthPort } from "../../src/persistence/eligibility.js";
import type { EligibilityDeps } from "../../src/persistence/eligibility.js";
import { AUTH_HOST, FakeClock, PROJECT, adminAuth, clearAuth, clearFirestore, db, expectDomainError, newOpId, testPassword, uniqueUid } from "../support/emulator.js";

const T0 = Date.UTC(2026, 11, 22, 12, 0, 0, 0);
const clock = new FakeClock(T0);
const V = "v0.4";
const eligibility: EligibilityDeps = { keys: () => emulatorKeyRing(PROJECT), auth: firebaseEligibilityAuthPort(adminAuth) };
const serverAuth = firebaseServerAuthPort(adminAuth);

/** SYNTHETIC consent policy (test-only): both proposed methods enabled. */
const SYNTHETIC: ConsentPolicy = {
  enabled: new Set<ConsentMethod>(["GUARDIAN_DECLARATION", "SIGNED_FORM"]),
  methodFor: NO_CONSENT_METHODS.methodFor,
};
const childDeps = (over: Partial<ChildrenDeps> = {}): ChildrenDeps => ({
  db,
  clock,
  consent: SYNTHETIC,
  childEmailKeys: () => emulatorChildEmailKeyRing(PROJECT),
  auth: serverAuth,
  deletion: { provider: new FakeBillingProvider(), auth: firebaseAuthPort(adminAuth) },
  ...over,
});
const syncDeps = { db, clock, eligibility };
const createFamily = familiesCreateHandler(syncDeps);
const register = accountRegisterHandler({ db, clock, auth: serverAuth, childEmailKeys: () => emulatorChildEmailKeyRing(PROJECT) });
const verified = (uid: string) => ({ uid, emailVerified: true, authTimeSeconds: Math.floor(clock.nowMillis() / 1000) });
const unverified = (uid: string) => ({ uid, emailVerified: false, authTimeSeconds: Math.floor(clock.nowMillis() / 1000) });
const NO_SOURCE = { source: null };

async function account(label: string): Promise<string> {
  const uid = uniqueUid(label);
  await adminAuth.createUser({ uid, email: `${uid}@example.com`, emailVerified: true });
  return uid;
}

async function ownerWithFamily() {
  const OWNER = await account("mom");
  const fam = (await createFamily(verified(OWNER), { apiVersion: V, opId: newOpId(), payload: { displayName: "Parks" } })).data;
  return { OWNER, F: fam.familyId };
}

const inviteReq = (familyId: string, email: string, ageGroup: "CHILD_11_12" | "TEEN_13_17", over: Record<string, unknown> = {}) => ({
  apiVersion: V,
  opId: newOpId(),
  familyId,
  familyEpoch: 1,
  childName: "Maya",
  email,
  ageGroup,
  guardianDeclaration: true,
  ...over,
});
const redeemReq = (code: string, email: string, password = testPassword(), opId = newOpId()) => ({ apiVersion: V, opId, code, email, password });

/** Every document in the database as canonical JSON (Timestamps as millis). */
async function snapshotEverything(): Promise<string> {
  const out: [string, unknown][] = [];
  const norm = (v: unknown): unknown =>
    v instanceof Timestamp ? { ts: v.toMillis() } : Array.isArray(v) ? v.map(norm) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, norm(x)])) : v;
  async function walk(refs: DocumentReference[]): Promise<void> {
    for (const ref of refs) {
      const snap = await ref.get();
      if (snap.exists) out.push([ref.path, norm(snap.data())]);
      for (const sub of await ref.listCollections()) await walk(await sub.listDocuments());
    }
  }
  for (const col of await db.listCollections()) await walk(await col.listDocuments());
  out.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify(out);
}

/** The domain code a call is rejected with, or "SUCCEEDED" (so a detector fails on a labelled assertion). */
async function outcome(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "SUCCEEDED";
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
}

async function refusedWithoutMutation(call: () => Promise<unknown>, code: DomainErrorCode, label: string): Promise<void> {
  const before = await snapshotEverything();
  assert.equal(await outcome(call()), code, `${label}: refused with ${code}`);
  assert.equal(await snapshotEverything(), before, `${label}: the refusal changed nothing`);
}

async function authUserByEmail(email: string) {
  try {
    return await adminAuth.getUserByEmail(email);
  } catch {
    return null;
  }
}

/** Password sign-in against the Auth emulator's REST endpoint (proves which password an account has). */
async function signInWorks(email: string, password: string): Promise<boolean> {
  const r = await fetch(`http://${AUTH_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  return r.status === 200;
}

/** A teen invited (declaration, synthetic), redeemed and activated: the whole happy path. */
async function activeTeen(deps = childDeps()) {
  const { OWNER, F } = await ownerWithFamily();
  const email = `${uniqueUid("teen")}@example.com`;
  const inv = (await childrenInviteHandler(deps)(verified(OWNER), inviteReq(F, email, "TEEN_13_17"))).data;
  assert.ok(inv.code);
  await childrenRedeemHandler(deps)(NO_SOURCE, redeemReq(inv.code, email));
  const child = (await authUserByEmail(email))!;
  await childrenActivateHandler(deps)(verified(child.uid), { apiVersion: V, opId: newOpId() });
  return { OWNER, F, email, childRef: inv.childRef, CHILD: child.uid };
}

beforeEach(async () => {
  clock.millis = T0;
  await clearFirestore();
  await clearAuth();
});

describe("account.register: server registration with the neutral age screen (criteria 2, 21)", () => {
  const dob18 = "2008-12-22"; // 18th birthday is today at UTC-12 (T0 = 2026-12-22T12:00Z)
  test("an adult gets an unverified account and only ageBand + attestedAt; the date of birth is nowhere", async () => {
    const res = await register(NO_SOURCE, { apiVersion: V, opId: newOpId(), dateOfBirth: dob18, email: "adult@example.com", password: "adult-pass-1" });
    assert.deepEqual(res.data, { state: "SUBMITTED" });
    const u = (await authUserByEmail("adult@example.com"))!;
    assert.equal(u.emailVerified, false, "never verified by the server");
    const doc = (await db.doc(`users/${u.uid}`).get()).data()!;
    assert.deepEqual(Object.keys(doc).sort(), ["ageBand", "attestedAt", "schemaVersion"]);
    assert.equal(doc["ageBand"], "ADULT");
    const all = await snapshotEverything();
    for (const needle of [dob18, "2008", "adult-pass-1"]) assert.ok(!all.includes(needle), `${needle} stored`);
    assert.ok(!JSON.stringify(res).includes(dob18) && !JSON.stringify(res).includes("adult-pass-1"));
    assert.ok(await signInWorks("adult@example.com", "adult-pass-1"));
  });
  test("under 18 (one day short at UTC-12) is refused and NOTHING is stored", async () => {
    clock.millis = Date.UTC(2026, 11, 22, 11, 0); // still 21 December at UTC-12
    await refusedWithoutMutation(
      () => register(NO_SOURCE, { apiVersion: V, opId: newOpId(), dateOfBirth: dob18, email: "kid@example.com", password: "kid-pass-12" }),
      "AGE_REQUIREMENT_NOT_MET",
      "under 18",
    );
    assert.equal(await authUserByEmail("kid@example.com"), null, "no Auth account");
  });
  test("an implausible date is refused without naming it", async () => {
    const e = await expectDomainError(register(NO_SOURCE, { apiVersion: V, opId: newOpId(), dateOfBirth: "2027-01-01", email: "x@example.com", password: "xxxxxxxx" }), "VALIDATION_FAILED");
    assert.deepEqual(e.details, { field: "dateOfBirth", reason: "NOT_PLAUSIBLE" });
  });
  test("an existing email gets the same answer and the account is untouched (TB1-OBS-01: no second oracle)", async () => {
    await adminAuth.createUser({ uid: "existing-1", email: "taken@example.com", password: "original-pw-1", emailVerified: true });
    const before = await snapshotEverything();
    const res = await register(NO_SOURCE, { apiVersion: V, opId: newOpId(), dateOfBirth: "1990-05-05", email: "taken@example.com", password: "attacker-pw-1" }).catch((e: { code?: string }) => ({ data: { refused: e.code } }));
    assert.deepEqual(res.data, { state: "SUBMITTED" }, "same response as a new account");
    // D7: the whole envelope matches a new account's, apart from the echoed opId and the server time.
    const fresh = await register(NO_SOURCE, { apiVersion: V, opId: newOpId(), dateOfBirth: "1990-05-05", email: "fresh@example.com", password: "fresh-pw-123" });
    const shape = (e: unknown) => { const { opId: _o, serverTime: _t, ...rest } = e as Record<string, unknown>; return rest; };
    assert.deepEqual(shape(res), shape(fresh), "D7: identical envelope for an existing and a new email");
    const u = (await authUserByEmail("taken@example.com"))!;
    assert.equal(u.uid, "existing-1");
    assert.ok(await signInWorks("taken@example.com", "original-pw-1"), "password unchanged");
    const after = JSON.parse(await snapshotEverything()) as [string, unknown][];
    const freshUid = (await authUserByEmail("fresh@example.com"))!.uid;
    assert.deepEqual(after.filter(([p]) => !p.startsWith("publicThrottles/") && p !== `users/${freshUid}`), (JSON.parse(before) as [string, unknown][]).filter(([p]) => !p.startsWith("publicThrottles/")), "no user document written or left behind");
  });
  test("rate limit: the sixth attempt for one email within the hour is RATE_LIMITED", async () => {
    for (let i = 0; i < 5; i++) await register(NO_SOURCE, { apiVersion: V, opId: newOpId(), dateOfBirth: "1990-05-05", email: "spam@example.com", password: "spam-pass-1" });
    assert.equal(await outcome(register(NO_SOURCE, { apiVersion: V, opId: newOpId(), dateOfBirth: "1990-05-05", email: "spam@example.com", password: "spam-pass-1" })), "RATE_LIMITED", "sixth attempt in the hour");
    clock.advance(3_600_000);
    await register(NO_SOURCE, { apiVersion: V, opId: newOpId(), dateOfBirth: "1990-05-05", email: "spam@example.com", password: "spam-pass-1" });
  });
});

describe("consent methods fail closed (PL: unapproved methods disabled)", () => {
  test("production policy: children.invite is refused and writes nothing", async () => {
    const { OWNER, F } = await ownerWithFamily();
    await refusedWithoutMutation(() => childrenInviteHandler(childDeps({ consent: NO_CONSENT_METHODS }))(verified(OWNER), inviteReq(F, "c@example.com", "TEEN_13_17")), "CONSENT_METHOD_UNAVAILABLE", "no method (teen)");
    await refusedWithoutMutation(() => childrenInviteHandler(childDeps({ consent: NO_CONSENT_METHODS }))(verified(OWNER), inviteReq(F, "c@example.com", "CHILD_11_12")), "CONSENT_METHOD_UNAVAILABLE", "no method (under 13)");
  });
  test("a non-owner member cannot invite a child", async () => {
    const { OWNER, F } = await ownerWithFamily();
    const code = (await invitesCreateHandler(syncDeps)(verified(OWNER), { apiVersion: V, opId: newOpId(), familyId: F, familyEpoch: 1 })).data.code!;
    const DAD = await account("dad");
    await invitesAcceptHandler(syncDeps)(verified(DAD), { apiVersion: V, opId: newOpId(), code });
    await refusedWithoutMutation(() => childrenInviteHandler(childDeps())(verified(DAD), inviteReq(F, "c@example.com", "TEEN_13_17")), "OWNER_REQUIRED", "member");
  });
  test("SIGNED_FORM (under 13): PENDING until the operator records evidence; only then a code; expiry after 7 days", async () => {
    const deps = childDeps();
    const { OWNER, F } = await ownerWithFamily();
    const inv = (await childrenInviteHandler(deps)(verified(OWNER), inviteReq(F, "maya@example.com", "CHILD_11_12"))).data;
    assert.equal(inv.consentState, "PENDING_VERIFICATION");
    assert.equal(inv.code, null);
    await expectDomainError(childrenIssueCodeHandler(deps)(verified(OWNER), { apiVersion: V, opId: newOpId(), childRef: inv.childRef }), "CONSENT_NOT_GRANTED");
    assert.equal(await recordConsentGrant({ db, clock, consent: NO_CONSENT_METHODS }, inv.childRef, "SIGNED_FORM", "form-0001-abc"), "METHOD_NOT_ENABLED", "production policy refuses");
    assert.equal(await recordConsentGrant({ db, clock, consent: SYNTHETIC }, inv.childRef, "GUARDIAN_DECLARATION", "form-0001-abc"), "METHOD_NOT_ENABLED", "an immediate method is never operator-recorded");
    assert.equal(await recordConsentGrant({ db, clock, consent: SYNTHETIC }, inv.childRef, "SIGNED_FORM", "form-0001-abc"), "GRANTED");
    const code = (await childrenIssueCodeHandler(deps)(verified(OWNER), { apiVersion: V, opId: newOpId(), childRef: inv.childRef })).data.code!;
    assert.deepEqual((await childrenRedeemHandler(deps)(NO_SOURCE, redeemReq(code, "maya@example.com"))).data, { state: "PENDING_VERIFICATION" });
    // A second invitation left pending expires after RD-4's 7 days.
    const late = (await childrenInviteHandler(deps)(verified(OWNER), inviteReq(F, "sam@example.com", "CHILD_11_12"))).data;
    clock.advance(7 * 86_400_000);
    assert.equal(await recordConsentGrant({ db, clock, consent: SYNTHETIC }, late.childRef, "SIGNED_FORM", "form-0002-abc"), "EXPIRED");
  });
});

describe("children.redeem and children.activate (criteria 3, 4, 5, 9)", () => {
  test("teen happy path: unverified account, PENDING membership, activation only with a verified token, no eligibility record", async () => {
    const deps = childDeps();
    const { OWNER, F } = await ownerWithFamily();
    const inv = (await childrenInviteHandler(deps)(verified(OWNER), inviteReq(F, "teen@example.com", "TEEN_13_17"))).data;
    assert.equal(inv.consentState, "GRANTED");
    const res = await childrenRedeemHandler(deps)(NO_SOURCE, redeemReq(inv.code!, "teen@example.com", "teen-pass-123"));
    assert.deepEqual(res.data, { state: "PENDING_VERIFICATION" }, "only the state; no uid, token or link");
    const child = (await authUserByEmail("teen@example.com"))!;
    assert.equal(child.emailVerified, false, "created unverified");
    assert.equal((await db.doc(`families/${F}/members/${child.uid}`).get()).get("state"), "PENDING_VERIFICATION");
    const user = (await db.doc(`users/${child.uid}`).get()).data()!;
    assert.equal(user["ageBand"], "TEEN_13_17");
    assert.equal(user["guardianUid"], OWNER);
    assert.equal(await outcome(childrenActivateHandler(deps)(unverified(child.uid), { apiVersion: V, opId: newOpId() })), "EMAIL_VERIFICATION_REQUIRED", "activation needs email_verified");
    const act = await childrenActivateHandler(deps)(verified(child.uid), { apiVersion: V, opId: newOpId() });
    assert.equal(act.data.state, "ACTIVE");
    assert.equal((await db.doc(`families/${F}/members/${child.uid}`).get()).get("state"), "ACTIVE");
    assert.equal((await db.doc(`users/${child.uid}/memberships/${F}`).get()).get("state"), "ACTIVE");
    assert.equal(user["eligibilityFacts"], undefined, "no eligibility fact for a child");
    assert.equal((await db.collection("trialEligibility").get()).size, 1, "only the owner's record");
    const all = await snapshotEverything();
    assert.ok(!all.includes("teen-pass-123") && !all.includes("teen@example.com"), "no password or plaintext email stored");
    const list = (await childrenListHandler(deps)(verified(OWNER), { apiVersion: V })).data.children;
    assert.deepEqual(list.map((c) => [c.childRef, c.consentState, c.membershipState, c.codeState]), [[inv.childRef, "GRANTED", "ACTIVE", "ACTIVE"]]);
  });
  test("every failure is the same SETUP_CODE_INVALID; 5 failures lock the code; codes are not interchangeable", async () => {
    const deps = childDeps();
    const { OWNER, F } = await ownerWithFamily();
    const inv = (await childrenInviteHandler(deps)(verified(OWNER), inviteReq(F, "teen@example.com", "TEEN_13_17"))).data;
    assert.equal(await outcome(childrenRedeemHandler(deps)(NO_SOURCE, redeemReq("0000000000000000", "teen@example.com"))), "SETUP_CODE_INVALID", "unknown code");
    const ordinary = (await invitesCreateHandler(syncDeps)(verified(OWNER), { apiVersion: V, opId: newOpId(), familyId: F, familyEpoch: 1 })).data.code!;
    assert.equal(await outcome(childrenRedeemHandler(deps)(NO_SOURCE, redeemReq(ordinary, "teen@example.com"))), "SETUP_CODE_INVALID", "an invitation code is not a setup code");
    const stranger = await account("stranger");
    assert.equal(await outcome(invitesAcceptHandler(syncDeps)(verified(stranger), { apiVersion: V, opId: newOpId(), code: inv.code! })), "INVITE_INVALID", "a setup code is not an invitation code");
    for (let i = 0; i < 5; i++) assert.equal(await outcome(childrenRedeemHandler(deps)(NO_SOURCE, redeemReq(inv.code!, `wrong${i}@example.com`))), "SETUP_CODE_INVALID", "a wrong email is refused");
    assert.equal(await outcome(childrenRedeemHandler(deps)(NO_SOURCE, redeemReq(inv.code!, "teen@example.com"))), "SETUP_CODE_INVALID", "locked after 5 failures");
    assert.equal(await authUserByEmail("teen@example.com"), null, "locked: no account created");
    // Reissue gives a fresh code and kills the old one.
    const fresh = (await childrenIssueCodeHandler(deps)(verified(OWNER), { apiVersion: V, opId: newOpId(), childRef: inv.childRef })).data.code!;
    assert.equal((await db.doc(`childSetupCodes/${setupCodeHash(inv.code!)}`).get()).get("state"), "DEAD");
    await childrenRedeemHandler(deps)(NO_SOURCE, redeemReq(fresh, "teen@example.com"));
  });
  test("an expired code is refused (48 hours)", async () => {
    const deps = childDeps();
    const { OWNER, F } = await ownerWithFamily();
    const inv = (await childrenInviteHandler(deps)(verified(OWNER), inviteReq(F, "teen@example.com", "TEEN_13_17"))).data;
    clock.advance(SETUP_CODE_TTL_MS);
    await expectDomainError(childrenRedeemHandler(deps)(NO_SOURCE, redeemReq(inv.code!, "teen@example.com")), "SETUP_CODE_INVALID");
  });
  test("lease: another opId is refused during it; a claim that never created an account is released after it", async () => {
    let crash = true;
    const deps = childDeps({ afterClaim: async () => { if (crash) throw new Error("crash after claim"); } });
    const { OWNER, F } = await ownerWithFamily();
    const inv = (await childrenInviteHandler(deps)(verified(OWNER), inviteReq(F, "teen@example.com", "TEEN_13_17"))).data;
    await assert.rejects(childrenRedeemHandler(deps)(NO_SOURCE, redeemReq(inv.code!, "teen@example.com", "first-pass-1")), /crash after claim/);
    crash = false;
    assert.equal(await outcome(childrenRedeemHandler(deps)(NO_SOURCE, redeemReq(inv.code!, "teen@example.com", "second-pass-1"))), "SETUP_CODE_INVALID", "another opId during the lease");
    clock.advance(REDEEM_LEASE_MS);
    await childrenRedeemHandler(deps)(NO_SOURCE, redeemReq(inv.code!, "teen@example.com", "second-pass-1"));
    assert.ok(await signInWorks("teen@example.com", "second-pass-1"));
  });
  test("an orphan account (created, never committed) is deleted, never activated for another claimant", async () => {
    let crash = true;
    const deps = childDeps({ afterCreate: async () => { if (crash) throw new Error("crash after create"); } });
    const { OWNER, F } = await ownerWithFamily();
    const inv = (await childrenInviteHandler(deps)(verified(OWNER), inviteReq(F, "teen@example.com", "TEEN_13_17"))).data;
    await assert.rejects(childrenRedeemHandler(deps)(NO_SOURCE, redeemReq(inv.code!, "teen@example.com", "orphan-pass-1")), /crash after create/);
    const orphan = (await authUserByEmail("teen@example.com"))!;
    crash = false;
    clock.advance(REDEEM_LEASE_MS);
    await childrenRedeemHandler(deps)(NO_SOURCE, redeemReq(inv.code!, "teen@example.com", "owner-of-inbox-1"));
    const now = (await authUserByEmail("teen@example.com"))!;
    assert.notEqual(now.uid, orphan.uid, "the orphan was deleted and a new account created");
    assert.ok(!(await signInWorks("teen@example.com", "orphan-pass-1")), "the first claimant's password does not work");
    assert.ok(await signInWorks("teen@example.com", "owner-of-inbox-1"));
  });
  test("the same opId replays without changing the password; a different opId is refused", async () => {
    const deps = childDeps();
    const { OWNER, F } = await ownerWithFamily();
    const inv = (await childrenInviteHandler(deps)(verified(OWNER), inviteReq(F, "teen@example.com", "TEEN_13_17"))).data;
    const op = newOpId();
    await childrenRedeemHandler(deps)(NO_SOURCE, redeemReq(inv.code!, "teen@example.com", "real-pass-123", op));
    assert.deepEqual((await childrenRedeemHandler(deps)(NO_SOURCE, redeemReq(inv.code!, "teen@example.com", "other-pass-123", op))).data, { state: "PENDING_VERIFICATION" });
    assert.ok(await signInWorks("teen@example.com", "real-pass-123"));
    assert.ok(!(await signInWorks("teen@example.com", "other-pass-123")));
    await expectDomainError(childrenRedeemHandler(deps)(NO_SOURCE, redeemReq(inv.code!, "teen@example.com", "x-pass-1234")), "SETUP_CODE_INVALID");
  });
  test("an email that already has an account is refused; the account is untouched and the code is not consumed (criterion 6)", async () => {
    const deps = childDeps();
    const { OWNER, F } = await ownerWithFamily();
    await adminAuth.createUser({ uid: "legacy-1", email: "used@example.com", password: "legacy-pw-1" });
    const inv = (await childrenInviteHandler(deps)(verified(OWNER), inviteReq(F, "used@example.com", "TEEN_13_17"))).data;
    await expectDomainError(childrenRedeemHandler(deps)(NO_SOURCE, redeemReq(inv.code!, "used@example.com", "new-pass-123")), "SETUP_CODE_INVALID");
    assert.equal((await authUserByEmail("used@example.com"))!.uid, "legacy-1");
    assert.ok(await signInWorks("used@example.com", "legacy-pw-1"));
    const code = (await db.doc(`childSetupCodes/${setupCodeHash(inv.code!)}`).get()).data()!;
    assert.equal(code["state"], "ISSUED", "the code is not consumed by a conflict");
    assert.equal(code["claim"], null);
  });
});

describe("race cleanup never deletes an unrelated or pre-existing account (CM-WPA-SLICE1-REVIEW-01)", () => {
  /** Plant a stale claim (lease expired) naming `uid`, as if another redemption had claimed the code. */
  async function plantClaim(code: string, uid: string, email: string) {
    const ring = emulatorChildEmailKeyRing(PROJECT);
    await db.doc(`childSetupCodes/${setupCodeHash(code)}`).update({
      state: "CLAIMED",
      claim: { opId: randomUUID(), emailHash: emailHashOf(ring, email), uid, claimedAt: Timestamp.fromMillis(clock.nowMillis() - REDEEM_LEASE_MS - 1000), leaseUntil: Timestamp.fromMillis(clock.nowMillis() - 1000) },
    });
  }
  test("a claim naming an existing account with another email: the account is kept and the claim stays", async () => {
    const deps = childDeps();
    const { OWNER, F } = await ownerWithFamily();
    const inv = (await childrenInviteHandler(deps)(verified(OWNER), inviteReq(F, "teen@example.com", "TEEN_13_17"))).data;
    await adminAuth.createUser({ uid: "bystander-1", email: "bystander@example.com", password: "bystander-pw" });
    await plantClaim(inv.code!, "bystander-1", "teen@example.com");
    assert.equal(await outcome(childrenRedeemHandler(deps)(NO_SOURCE, redeemReq(inv.code!, "teen@example.com"))), "SETUP_CODE_INVALID");
    assert.ok(await authUserByEmail("bystander@example.com"), "an unrelated account is never deleted");
    assert.equal((await db.doc(`childSetupCodes/${setupCodeHash(inv.code!)}`).get()).get("state"), "CLAIMED", "fail closed: the claim stays (the parent can reissue)");
  });
  test("a claim naming an account with the child's email that already has data: kept", async () => {
    const deps = childDeps();
    const { OWNER, F } = await ownerWithFamily();
    const inv = (await childrenInviteHandler(deps)(verified(OWNER), inviteReq(F, "teen@example.com", "TEEN_13_17"))).data;
    await adminAuth.createUser({ uid: "used-1", email: "teen@example.com", password: "used-pw-123" });
    await db.doc("users/used-1").set({ displayName: "Existing" });
    await plantClaim(inv.code!, "used-1", "teen@example.com");
    assert.equal(await outcome(childrenRedeemHandler(deps)(NO_SOURCE, redeemReq(inv.code!, "teen@example.com"))), "SETUP_CODE_INVALID");
    assert.equal((await authUserByEmail("teen@example.com"))?.uid, "used-1", "an account with committed data is never deleted");
  });
  test("D2: a pre-existing account at the claim's uid (same email, created before the claim) is never adopted on UID_EXISTS", async () => {
    const deps = childDeps();
    const { OWNER, F } = await ownerWithFamily();
    const inv = (await childrenInviteHandler(deps)(verified(OWNER), inviteReq(F, "teen@example.com", "TEEN_13_17"))).data;
    await adminAuth.createUser({ uid: "preexisting-1", email: "teen@example.com", password: "pre-pw-1234" });
    const op = randomUUID();
    const ring = emulatorChildEmailKeyRing(PROJECT);
    await db.doc(`childSetupCodes/${setupCodeHash(inv.code!)}`).update({
      state: "CLAIMED",
      // The claim is (as far as the server can tell) newer than the account: provenance must refuse.
      claim: { opId: op, emailHash: emailHashOf(ring, "teen@example.com"), uid: "preexisting-1", claimedAt: Timestamp.fromMillis(Date.now() + 60_000), leaseUntil: Timestamp.fromMillis(clock.nowMillis() + REDEEM_LEASE_MS) },
    });
    assert.equal(await outcome(childrenRedeemHandler(deps)(NO_SOURCE, redeemReq(inv.code!, "teen@example.com", "new-pass-123", op))), "SETUP_CODE_INVALID");
    assert.equal((await db.doc("users/preexisting-1").get()).exists, false, "D2: a pre-existing account is never adopted");
    assert.equal((await db.doc(`families/${F}/members/preexisting-1`).get()).exists, false);
    assert.ok(await signInWorks("teen@example.com", "pre-pw-1234"), "its password is unchanged");
  });
  test("an email conflict creates nothing under the claim's uid, deletes nothing, and a later redemption still cannot touch the existing account", async () => {
    const deps = childDeps();
    const { OWNER, F } = await ownerWithFamily();
    await adminAuth.createUser({ uid: "legacy-2", email: "used@example.com", password: "legacy-pw-2" });
    const inv = (await childrenInviteHandler(deps)(verified(OWNER), inviteReq(F, "used@example.com", "TEEN_13_17"))).data;
    for (let i = 0; i < 3; i++) {
      assert.equal(await outcome(childrenRedeemHandler(deps)(NO_SOURCE, redeemReq(inv.code!, "used@example.com", `try-pass-${i}xx`))), "SETUP_CODE_INVALID");
      clock.advance(REDEEM_LEASE_MS);
    }
    assert.equal((await authUserByEmail("used@example.com"))?.uid, "legacy-2");
    assert.ok(await signInWorks("used@example.com", "legacy-pw-2"), "the existing account and its password are untouched");
    assert.equal((await adminAuth.listUsers()).users.length, 2, "only the owner and the existing account exist");
  });
});

describe("children.delete: one revocation transaction with the durable record; interruption recovery (CM-WPA-SLICE1-REVIEW-01, D3)", () => {
  async function under13(deps: ChildrenDeps) {
    const { OWNER, F } = await ownerWithFamily();
    const inv = (await childrenInviteHandler(deps)(verified(OWNER), inviteReq(F, "kid@example.com", "CHILD_11_12"))).data;
    await recordConsentGrant({ db, clock, consent: SYNTHETIC }, inv.childRef, "SIGNED_FORM", "form-0009-abc");
    const code = (await childrenIssueCodeHandler(deps)(verified(OWNER), { apiVersion: V, opId: newOpId(), childRef: inv.childRef })).data.code!;
    await childrenRedeemHandler(deps)(NO_SOURCE, redeemReq(code, "kid@example.com"));
    const CHILD = (await authUserByEmail("kid@example.com"))!.uid;
    await childrenActivateHandler(deps)(verified(CHILD), { apiVersion: V, opId: newOpId() });
    return { OWNER, F, CHILD, childRef: inv.childRef };
  }
  test("cleanup interrupted: access already ended, the PENDING record is durable, the worker finishes, nothing remains", async () => {
    let fail = true;
    const deps = childDeps({ deletionFailBefore: (step) => { if (fail && step === "dataDeleted") throw new Error("interrupted"); } });
    const { OWNER, F, CHILD, childRef } = await under13(deps);
    const res = await childrenDeleteHandler(deps)(verified(OWNER), { apiVersion: V, opId: newOpId(), childRef });
    assert.equal(res.data.deletion, "IN_PROGRESS", "interrupted cleanup reports IN_PROGRESS");
    assert.equal((await db.doc(`families/${F}/members/${CHILD}`).get()).get("state"), "REVOKED", "access ended at the revocation commit");
    const record = (await db.doc(`accountDeletions/${deletionRecordId(CHILD)}`).get()).data()!;
    assert.equal(record["state"], "PENDING", "durable deletion intent");
    assert.equal(record["uid"], CHILD);
    assert.deepEqual(record["familyIds"], [F]);
    assert.equal((await adminAuth.getUser(CHILD)).disabled, true, "the account is disabled before the interruption");
    assert.equal(await outcome(childrenActivateHandler(deps)(verified(CHILD), { apiVersion: V, opId: newOpId() })), "UNAUTHENTICATED", "no new data for an account being deleted");
    fail = false;
    clock.advance(60 * 60_000);
    await runAccountDeletionWork({ db, clock, auth: firebaseAuthPort(adminAuth) });
    assert.equal((await db.doc(`accountDeletions/${deletionRecordId(CHILD)}`).get()).get("state"), "COMPLETED");
    assert.equal(await authUserByEmail("kid@example.com"), null);
    assert.deepEqual(await remainingReferences(db, CHILD), [], "the worker leaves no reference");
  });
  test("the record is written in the revocation transaction even when cleanup fails at its first step; a repeat answers idempotently", async () => {
    let fail = true;
    const deps = childDeps({ deletionFailBefore: (step) => { if (fail && step === "authDisabled") throw new Error("down"); } });
    const { OWNER, CHILD, childRef } = await under13(deps);
    const op = newOpId();
    assert.equal((await childrenDeleteHandler(deps)(verified(OWNER), { apiVersion: V, opId: op, childRef })).data.deletion, "IN_PROGRESS");
    assert.equal((await db.doc(`accountDeletions/${deletionRecordId(CHILD)}`).get()).get("state"), "PENDING", "record committed with the revocation");
    assert.equal((await db.doc(`consents/${childRef}`).get()).get("state"), "WITHDRAWN");
    fail = false;
    clock.advance(60 * 60_000);
    assert.equal((await childrenDeleteHandler(deps)(verified(OWNER), { apiVersion: V, opId: op, childRef })).data.deletion, "COMPLETED", "the same request finishes the cleanup");
    assert.deepEqual(await remainingReferences(db, CHILD), []);
  });
});

describe("interrupted registration recovers safely (CM-WPA-SLICE1-REVIEW-01, D8)", () => {
  test("a stop after the write-ahead leaves an inert document with nothing personal; registering again gives exactly one account", async () => {
    const crashing = accountRegisterHandler({ db, clock, auth: serverAuth, childEmailKeys: () => emulatorChildEmailKeyRing(PROJECT), afterWriteAhead: async () => { throw new Error("stop"); } });
    await assert.rejects(crashing(NO_SOURCE, { apiVersion: V, opId: newOpId(), dateOfBirth: "1990-05-05", email: "late@example.com", password: "late-pass-1" }), /stop/);
    assert.equal(await authUserByEmail("late@example.com"), null, "no Auth account from the interrupted attempt");
    const orphans = (await db.collection("users").get()).docs.filter((d) => d.get("ageBand") === "ADULT");
    assert.equal(orphans.length, 1);
    // Slice 4 (D-S4-6): the write-ahead also carries the registeringUntil marker (a timestamp, nothing personal).
    assert.deepEqual(Object.keys(orphans[0]!.data()).sort(), ["ageBand", "attestedAt", "registeringUntil", "schemaVersion"], "D8: the inert document holds nothing personal");
    await register(NO_SOURCE, { apiVersion: V, opId: newOpId(), dateOfBirth: "1990-05-05", email: "late@example.com", password: "late-pass-1" });
    const u = (await authUserByEmail("late@example.com"))!;
    assert.notEqual(u.uid, orphans[0]!.id, "the retry uses a new uid; the inert document is never an account");
    assert.ok(await signInWorks("late@example.com", "late-pass-1"), "D8: registering again works");
    assert.deepEqual(Object.keys((await db.doc(`users/${u.uid}`).get()).data()!).sort(), ["ageBand", "attestedAt", "schemaVersion"]);
  });
  test("a createUser failure removes the write-ahead document", async () => {
    const failingAuth = { ...serverAuth, create: async () => { throw new Error("auth down"); } };
    const r = accountRegisterHandler({ db, clock, auth: failingAuth, childEmailKeys: () => emulatorChildEmailKeyRing(PROJECT) });
    await assert.rejects(r(NO_SOURCE, { apiVersion: V, opId: newOpId(), dateOfBirth: "1990-05-05", email: "x@example.com", password: "x-pass-123" }), /auth down/);
    assert.equal((await db.collection("users").get()).size, 0, "nothing left behind");
  });
});

describe("under-13 self-deletion is authorized server-side (CM-WPA-SLICE1-REVIEW-01, D6)", () => {
  test("an under-13 child's own account.delete is never refused; consent is withdrawn and no reference remains", async () => {
    const deps = childDeps();
    const { OWNER, F } = await ownerWithFamily();
    const inv = (await childrenInviteHandler(deps)(verified(OWNER), inviteReq(F, "kid@example.com", "CHILD_11_12"))).data;
    await recordConsentGrant({ db, clock, consent: SYNTHETIC }, inv.childRef, "SIGNED_FORM", "form-0010-abc");
    const code = (await childrenIssueCodeHandler(deps)(verified(OWNER), { apiVersion: V, opId: newOpId(), childRef: inv.childRef })).data.code!;
    await childrenRedeemHandler(deps)(NO_SOURCE, redeemReq(code, "kid@example.com"));
    const CHILD = (await authUserByEmail("kid@example.com"))!.uid;
    await childrenActivateHandler(deps)(verified(CHILD), { apiVersion: V, opId: newOpId() });
    const del = accountDeleteHandler({ db, clock, provider: new FakeBillingProvider(), auth: firebaseAuthPort(adminAuth) });
    assert.equal((await del(verified(CHILD), { apiVersion: V, opId: newOpId() })).data.deletion, "COMPLETED", "D6: deletion right preserved");
    assert.equal(await authUserByEmail("kid@example.com"), null);
    assert.deepEqual(await remainingReferences(db, CHILD), []);
    assert.equal((await db.doc(`consents/${inv.childRef}`).get()).get("state"), "WITHDRAWN");
    const list = (await childrenListHandler(deps)(verified(OWNER), { apiVersion: V })).data.children;
    assert.deepEqual(list.map((c) => [c.consentState, c.membershipState]), [["WITHDRAWN", null]], "the guardian sees the withdrawal");
  });
});

describe("PENDING_VERIFICATION grants no family access (CM-WPA-SLICE1-REVIEW-01, D11)", () => {
  test("a redeemed but unactivated child, even with a verified token, is refused every family command", async () => {
    const deps = childDeps();
    const { OWNER, F } = await ownerWithFamily();
    const inv = (await childrenInviteHandler(deps)(verified(OWNER), inviteReq(F, "teen@example.com", "TEEN_13_17"))).data;
    await childrenRedeemHandler(deps)(NO_SOURCE, redeemReq(inv.code!, "teen@example.com"));
    const CHILD = (await authUserByEmail("teen@example.com"))!.uid;
    const item = { apiVersion: V, opId: newOpId(), familyId: F, familyEpoch: 1, itemId: randomUUID(), name: "Milk", category: "DAIRY", operationCreatedAtMs: clock.nowMillis() };
    await refusedWithoutMutation(() => itemsAddHandler(syncDeps)(verified(CHILD), item), "MEMBERSHIP_REVOKED", "D11 items.add");
    await refusedWithoutMutation(() => membersListHandler(syncDeps)(verified(CHILD), { apiVersion: V, familyId: F }), "MEMBERSHIP_REVOKED", "D11 members.list");
    await refusedWithoutMutation(() => invitesCreateHandler(syncDeps)(verified(CHILD), { apiVersion: V, opId: newOpId(), familyId: F, familyEpoch: 1 }), "MEMBERSHIP_REVOKED", "D11 invites.create");
    const session = (await accountGetSessionHandler({ db, clock, integrityLog: () => undefined })(verified(CHILD), { apiVersion: V })).data;
    assert.deepEqual(session.joinedFamilies, [], "D11: no family in the session");
    assert.equal(session.selectedFamilySuggestion, null);
    assert.equal(session.endedMembership, false, "pending is not an ended membership");
  });
});

describe("account.getSession child block (Slice 2)", () => {
  test("only a child account gets `child`; it reports PENDING_VERIFICATION, then ACTIVE, then NONE after withdrawal", async () => {
    const deps = childDeps();
    const session = accountGetSessionHandler({ db, clock, integrityLog: () => undefined });
    const { OWNER, F } = await ownerWithFamily();
    assert.equal("child" in (await session(verified(OWNER), { apiVersion: V })).data, false, "adult sessions are unchanged");
    const inv = (await childrenInviteHandler(deps)(verified(OWNER), inviteReq(F, "teen@example.com", "TEEN_13_17", { childName: "Maya" }))).data;
    await childrenRedeemHandler(deps)(NO_SOURCE, redeemReq(inv.code!, "teen@example.com"));
    const CHILD = (await authUserByEmail("teen@example.com"))!.uid;
    const child = async () => ((await session(unverified(CHILD), { apiVersion: V })).data as unknown as { child?: { ageGroup: string; name: string | null; membership: string } }).child;
    assert.deepEqual(await child(), { ageGroup: "TEEN_13_17", name: "Maya", membership: "PENDING_VERIFICATION" });
    await childrenActivateHandler(deps)(verified(CHILD), { apiVersion: V, opId: newOpId() });
    assert.equal((await child())?.membership, "ACTIVE");
    await childrenWithdrawHandler(deps)(verified(OWNER), { apiVersion: V, opId: newOpId(), childRef: inv.childRef });
    assert.equal((await child())?.membership, "NONE");
  });
});

describe("restrictions (criterion 7)", () => {
  test("a child account is refused by families.create, invites.accept, invites.preview, members.leave and account.setProfile", async () => {
    const { OWNER, F, CHILD } = await activeTeen();
    const code = (await invitesCreateHandler(syncDeps)(verified(OWNER), { apiVersion: V, opId: newOpId(), familyId: F, familyEpoch: 1 })).data.code!;
    const calls: [string, () => Promise<unknown>][] = [
      ["families.create", () => createFamily(verified(CHILD), { apiVersion: V, opId: newOpId(), payload: {} })],
      ["invites.accept", () => invitesAcceptHandler(syncDeps)(verified(CHILD), { apiVersion: V, opId: newOpId(), code })],
      ["invites.preview", () => invitesPreviewHandler(syncDeps)(verified(CHILD), { apiVersion: V, code })],
      ["members.leave", () => membersLeaveHandler(syncDeps)(verified(CHILD), { apiVersion: V, opId: newOpId(), familyId: F, familyEpoch: 1 })],
      ["account.setProfile", () => accountSetProfileHandler(syncDeps)(verified(CHILD), { apiVersion: V, opId: newOpId(), payload: { displayName: "X" } })],
    ];
    for (const [label, call] of calls) await refusedWithoutMutation(call, "CHILD_ACCOUNT_RESTRICTED", label);
  });
});

describe("withdrawal and deletion (criteria 8, 17)", () => {
  test("withdrawal ends access in one commit: list commands and replays refused; refresh tokens revoked", async () => {
    const deps = childDeps();
    const { OWNER, F, CHILD, childRef } = await activeTeen(deps);
    const addItem = itemsAddHandler(syncDeps);
    const earlier = { apiVersion: V, opId: newOpId(), familyId: F, familyEpoch: 1, itemId: randomUUID(), name: "Milk", category: "DAIRY", operationCreatedAtMs: clock.nowMillis() };
    await addItem(verified(CHILD), earlier);
    clock.advance(2000);
    await expectDomainError(childrenWithdrawHandler(deps)({ uid: OWNER, emailVerified: true, authTimeSeconds: Math.floor((clock.nowMillis() - 10 * 60_000) / 1000) }, { apiVersion: V, opId: newOpId(), childRef }), "RECENT_SIGN_IN_REQUIRED");
    const validAfterBefore = Date.parse((await adminAuth.getUser(CHILD)).tokensValidAfterTime ?? "") || 0;
    await new Promise((r) => setTimeout(r, 1100)); // tokensValidAfterTime has one-second resolution
    const res = await childrenWithdrawHandler(deps)(verified(OWNER), { apiVersion: V, opId: newOpId(), childRef });
    assert.equal(res.data.consentState, "WITHDRAWN");
    assert.equal((await db.doc(`families/${F}/members/${CHILD}`).get()).get("endReason"), "CONSENT_WITHDRAWN", "membership revoked at withdrawal");
    assert.equal(await outcome(addItem(verified(CHILD), { ...earlier, opId: newOpId(), itemId: randomUUID() })), "MEMBERSHIP_REVOKED", "a new operation after withdrawal");
    assert.equal(await outcome(addItem(verified(CHILD), earlier)), "MEMBERSHIP_REVOKED", "a replay of an earlier commit after withdrawal");
    const revokedAt = Date.parse((await adminAuth.getUser(CHILD)).tokensValidAfterTime ?? "") || 0;
    assert.ok(revokedAt > validAfterBefore, "refresh tokens revoked just now");
    await expectDomainError(childrenWithdrawHandler(deps)(verified(await account("other")), { apiVersion: V, opId: newOpId(), childRef }), "CHILD_NOT_FOUND");
  });
  test("children.delete (under 13): access ends, the account is deleted and no reference to the child remains", async () => {
    const deps = childDeps();
    const { OWNER, F } = await ownerWithFamily();
    const inv = (await childrenInviteHandler(deps)(verified(OWNER), inviteReq(F, "kid@example.com", "CHILD_11_12"))).data;
    await recordConsentGrant({ db, clock, consent: SYNTHETIC }, inv.childRef, "SIGNED_FORM", "form-0003-abc");
    const code = (await childrenIssueCodeHandler(deps)(verified(OWNER), { apiVersion: V, opId: newOpId(), childRef: inv.childRef })).data.code!;
    await childrenRedeemHandler(deps)(NO_SOURCE, redeemReq(code, "kid@example.com"));
    const CHILD = (await authUserByEmail("kid@example.com"))!.uid;
    await childrenActivateHandler(deps)(verified(CHILD), { apiVersion: V, opId: newOpId() });
    const res = await childrenDeleteHandler(deps)(verified(OWNER), { apiVersion: V, opId: newOpId(), childRef: inv.childRef });
    assert.equal(res.data.deletion, "COMPLETED");
    assert.equal(await authUserByEmail("kid@example.com"), null);
    assert.deepEqual(await remainingReferences(db, CHILD), [], "no reference to the child remains");
    const consent = (await db.doc(`consents/${inv.childRef}`).get()).data()!;
    assert.equal(consent["childUid"], REDACTED_UID);
    assert.equal(consent["emailHash"], null);
    assert.equal(consent["childDisplayName"], null);
    assert.equal(consent["state"], "WITHDRAWN");
  });
  test("children.delete on a teen is refused in Slice 1 (guardian authority over teens: legal L-6)", async () => {
    const deps = childDeps();
    const { OWNER, childRef } = await activeTeen(deps);
    await refusedWithoutMutation(() => childrenDeleteHandler(deps)(verified(OWNER), { apiVersion: V, opId: newOpId(), childRef }), "CHILD_ACCOUNT_RESTRICTED", "teen delete");
  });
  test("the guardian's own account deletion leaves no reference to the guardian; consent withdrawn, code dead", async () => {
    const deps = childDeps();
    const { OWNER, F } = await ownerWithFamily();
    const inv = (await childrenInviteHandler(deps)(verified(OWNER), inviteReq(F, "teen@example.com", "TEEN_13_17"))).data;
    const del = accountDeleteHandler({ db, clock, provider: new FakeBillingProvider(), auth: firebaseAuthPort(adminAuth) });
    assert.equal((await del(verified(OWNER), { apiVersion: V, opId: newOpId() })).data.deletion, "COMPLETED");
    assert.deepEqual(await remainingReferences(db, OWNER), [], "no reference to the guardian remains");
    const consent = (await db.doc(`consents/${inv.childRef}`).get()).data()!;
    assert.equal(consent["guardianUid"], REDACTED_UID);
    assert.equal(consent["state"], "WITHDRAWN");
    assert.equal((await db.doc(`childSetupCodes/${setupCodeHash(inv.code!)}`).get()).get("state"), "DEAD");
    await expectDomainError(childrenRedeemHandler(deps)(NO_SOURCE, redeemReq(inv.code!, "teen@example.com")), "SETUP_CODE_INVALID");
  });
});
