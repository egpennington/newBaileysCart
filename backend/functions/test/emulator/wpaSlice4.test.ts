/**
 * WP-A family participation Slice 4 (spec r7 §11, criteria 22-41; CM-WPA-SLICE4-IMPL-01), against the Firestore
 * and Auth emulators. Handlers are called directly with a FakeClock. Consent policies, feature flags and
 * retention policies here are SYNTHETIC test fixtures: production wiring enables none of them
 * (FORGE: scripts/forge/tests/wp-a-family.test.mjs).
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
import { childrenExportHandler, childrenGetHandler } from "../../src/commands/childAccess.js";
import {
  accountConfirmAdultHandler,
  accountRequestAdulthoodHandler,
  childrenObjectAdulthoodHandler,
  childrenReinviteHandler,
  childrenRejoinHandler,
  childrenReleaseHandler,
  childrenSetAgeGroupHandler,
  completeAdulthoodRequests,
  resolveAdulthoodSupport,
  ADULTHOOD_BASIS,
} from "../../src/commands/childLifecycle.js";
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
import { invitesAcceptHandler, invitesCreateHandler, itemsAddHandler, itemsEditHandler } from "../../src/commands/familySync.js";
import { membersListHandler } from "../../src/commands/membersList.js";
import { membersRemoveHandler } from "../../src/commands/membersRemove.js";
import type { DomainErrorCode } from "../../src/contract/errors.js";
import { emulatorKeyRing } from "../../src/eligibility/keys.js";
import { emulatorChildEmailKeyRing } from "../../src/eligibility/childEmailKeys.js";
import { recordConsentGrant } from "../../src/ops/recordConsent.js";
import { REDACTED_UID, deletionRecordId, firebaseAuthPort, remainingReferences } from "../../src/persistence/accountDeletion.js";
import { ADULTHOOD_WAITING_PERIOD_MS, CHILD_GROUP_MIN_RELEASE_MS, NO_CONSENT_METHODS, PRODUCTION_CHILD_FEATURES, firebaseServerAuthPort, setupCodeHash } from "../../src/persistence/childRecords.js";
import type { ChildFeatures, ConsentMethod, ConsentPolicy } from "../../src/persistence/childRecords.js";
import { firebaseEligibilityAuthPort } from "../../src/persistence/eligibility.js";
import type { EligibilityDeps } from "../../src/persistence/eligibility.js";
import { CHILD_RETENTION_CATEGORIES, CHILD_RETENTION_POLICY, childRetentionLogFields, runChildRetention } from "../../src/workers/childRetention.js";
import type { ChildRetentionCategory, ChildRetentionPolicy } from "../../src/workers/childRetention.js";
import { runAccountDeletionWork } from "../../src/workers/deletionWorkers.js";
import { FakeClock, PROJECT, adminAuth, clearAuth, clearFirestore, db, expectDomainError, newOpId, testPassword, uniqueUid } from "../support/emulator.js";

const T0 = Date.UTC(2026, 11, 23, 12, 0, 0, 0);
const DAY = 86_400_000;
const clock = new FakeClock(T0);
const V = "v0.4";
const eligibility: EligibilityDeps = { keys: () => emulatorKeyRing(PROJECT), auth: firebaseEligibilityAuthPort(adminAuth) };
const serverAuth = firebaseServerAuthPort(adminAuth);

/** SYNTHETIC consent policy (test-only). */
const SYNTHETIC: ConsentPolicy = { enabled: new Set<ConsentMethod>(["GUARDIAN_DECLARATION", "SIGNED_FORM"]), methodFor: NO_CONSENT_METHODS.methodFor };
/** SYNTHETIC features (test-only): every legally dependent feature on. */
const ALL_ON: ChildFeatures = { parentalAccess: true, adulthoodRelease: true, adulthoodSelfRelease: true, ageGroupChange: true, parentalExportSupport: true };
const childDeps = (over: Partial<ChildrenDeps> = {}): ChildrenDeps => ({
  db,
  clock,
  consent: SYNTHETIC,
  childEmailKeys: () => emulatorChildEmailKeyRing(PROJECT),
  auth: serverAuth,
  deletion: { provider: new FakeBillingProvider(), auth: firebaseAuthPort(adminAuth) },
  ...over,
});
const on = (over: Partial<ChildrenDeps> = {}) => childDeps({ features: ALL_ON, ...over });
const syncDeps = { db, clock, eligibility };
const createFamily = familiesCreateHandler(syncDeps);
const verified = (uid: string) => ({ uid, emailVerified: true, authTimeSeconds: Math.floor(clock.nowMillis() / 1000) });
const stale = (uid: string) => ({ uid, emailVerified: true, authTimeSeconds: Math.floor((clock.nowMillis() - 10 * 60_000) / 1000) });
const unverified = (uid: string) => ({ uid, emailVerified: false, authTimeSeconds: Math.floor(clock.nowMillis() / 1000) });
const NO_SOURCE = { source: null };
const ref = (childRef: string) => ({ apiVersion: V, opId: newOpId(), childRef });
const DOB_ADULT = "2001-03-04";
const DOB_MINOR = "2012-03-04";

async function account(label: string): Promise<string> {
  const uid = uniqueUid(label);
  await adminAuth.createUser({ uid, email: `${uid}@example.com`, emailVerified: true });
  return uid;
}
async function ownerWithFamily(label = "mom") {
  const OWNER = await account(label);
  const fam = (await createFamily(verified(OWNER), { apiVersion: V, opId: newOpId(), payload: { displayName: "Parks" } })).data;
  return { OWNER, F: fam.familyId };
}
const epochOf = async (familyId: string) => (await db.doc(`families/${familyId}`).get()).get("familyEpoch") as number;
const inviteReq = (familyId: string, email: string, ageGroup: "CHILD_11_12" | "TEEN_13_17") => ({ apiVersion: V, opId: newOpId(), familyId, familyEpoch: 1, childName: "Maya", email, ageGroup, guardianDeclaration: true });
const redeemReq = (code: string, email: string) => ({ apiVersion: V, opId: newOpId(), code, email, password: testPassword() });
const reinviteReq = async (familyId: string, childRef: string) => ({ apiVersion: V, opId: newOpId(), familyId, familyEpoch: await epochOf(familyId), childRef });
const rejoinReq = (code: string) => ({ apiVersion: V, opId: newOpId(), code });

async function uidByEmail(email: string): Promise<string> {
  return (await adminAuth.getUserByEmail(email)).uid;
}

/** An invited, redeemed and activated child (synthetic consent; SIGNED_FORM recorded for under-13s). */
async function activeChild(band: "CHILD_11_12" | "TEEN_13_17" = "TEEN_13_17", deps = childDeps(), family?: { OWNER: string; F: string }) {
  const { OWNER, F } = family ?? (await ownerWithFamily());
  const email = `${uniqueUid("kid")}@example.com`;
  const inv = (await childrenInviteHandler(deps)(verified(OWNER), inviteReq(F, email, band))).data;
  let code = inv.code;
  if (code === null) {
    await recordConsentGrant({ db, clock, consent: SYNTHETIC }, inv.childRef, "SIGNED_FORM", `form-${randomUUID().slice(0, 8)}`);
    code = (await childrenIssueCodeHandler(deps)(verified(OWNER), ref(inv.childRef))).data.code!;
  }
  await childrenRedeemHandler(deps)(NO_SOURCE, redeemReq(code, email));
  const CHILD = await uidByEmail(email);
  await adminAuth.updateUser(CHILD, { emailVerified: true });
  await childrenActivateHandler(deps)(verified(CHILD), { apiVersion: V, opId: newOpId() });
  return { OWNER, F, email, childRef: inv.childRef, CHILD };
}

/** A withdrawn child, re-invited: returns the new consent and its rejoin code. */
async function reinvited(band: "CHILD_11_12" | "TEEN_13_17" = "TEEN_13_17", deps = childDeps()) {
  const c = await activeChild(band, deps);
  await childrenWithdrawHandler(deps)(verified(c.OWNER), ref(c.childRef));
  let r = (await childrenReinviteHandler(deps)(verified(c.OWNER), await reinviteReq(c.F, c.childRef))).data;
  if (r.code === null) {
    await recordConsentGrant({ db, clock, consent: SYNTHETIC }, r.childRef, "SIGNED_FORM", `form-${randomUUID().slice(0, 8)}`);
    r = { ...r, code: (await childrenIssueCodeHandler(deps)(verified(c.OWNER), ref(r.childRef))).data.code };
  }
  return { ...c, priorRef: c.childRef, newRef: r.childRef, code: r.code! };
}

const norm = (v: unknown): unknown =>
  v instanceof Timestamp ? { ts: v.toMillis() } : Array.isArray(v) ? v.map(norm) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, norm(x)])) : v;

/** Every document (path, data, and optionally update time) as canonical JSON. */
async function snapshotEverything(opts: { readonly withUpdateTimes?: boolean; readonly except?: (path: string) => boolean } = {}): Promise<string> {
  const out: [string, unknown][] = [];
  async function walk(refs: DocumentReference[]): Promise<void> {
    for (const r of refs) {
      const snap = await r.get();
      if (snap.exists && !(opts.except?.(r.path) ?? false)) out.push([r.path, opts.withUpdateTimes ? { d: norm(snap.data()), u: snap.updateTime?.toMillis() } : norm(snap.data())]);
      for (const sub of await r.listCollections()) await walk(await sub.listDocuments());
    }
  }
  for (const col of await db.listCollections()) await walk(await col.listDocuments());
  out.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify(out);
}

async function outcome(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "SUCCEEDED";
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
}

async function refusedWithoutMutation(call: () => Promise<unknown>, code: DomainErrorCode | string, label: string, except?: (path: string) => boolean): Promise<void> {
  const before = await snapshotEverything(except ? { except } : {});
  assert.equal(await outcome(call()), code, `${label}: refused with ${code}`);
  assert.equal(await snapshotEverything(except ? { except } : {}), before, `${label}: the refusal changed nothing`);
}

/** Auth records without sign-in metadata (criterion 24: rejoin changes no Auth account). */
async function authExport(): Promise<string> {
  const users = (await adminAuth.listUsers(1000)).users.map((u) => ({
    uid: u.uid,
    email: u.email,
    emailVerified: u.emailVerified,
    disabled: u.disabled,
    passwordHash: u.passwordHash ?? null,
    passwordSalt: u.passwordSalt ?? null,
    tokensValidAfterTime: u.tokensValidAfterTime ?? null,
    created: u.metadata.creationTime,
  }));
  return JSON.stringify(users.sort((a, b) => a.uid.localeCompare(b.uid)));
}

const isThrottle = (p: string) => p.startsWith("publicThrottles/");

beforeEach(async () => {
  clock.millis = T0;
  await clearFirestore();
  await clearAuth();
});

// =============================================================================================
// R-RI: re-invitation (criteria 22-27)
// =============================================================================================

describe("R-RI children.reinvite refusals (criterion 22)", () => {
  test("refused with CHILD_NOT_FOUND and nothing written unless the caller is the guardian of a removed child whose account exists", async () => {
    const deps = childDeps();
    const c = await activeChild("TEEN_13_17", deps);
    await refusedWithoutMutation(async () => childrenReinviteHandler(deps)(verified(c.OWNER), await reinviteReq(c.F, c.childRef)), "CHILD_NOT_FOUND", "a child still active in the family");
    await childrenWithdrawHandler(deps)(verified(c.OWNER), ref(c.childRef));
    const other = await ownerWithFamily("dad");
    await refusedWithoutMutation(async () => childrenReinviteHandler(deps)(verified(other.OWNER), await reinviteReq(other.F, c.childRef)), "CHILD_NOT_FOUND", "another guardian, own family");
    const fresh = (await childrenInviteHandler(deps)(verified(c.OWNER), inviteReq(c.F, "never@example.com", "TEEN_13_17"))).data;
    await childrenWithdrawHandler(deps)(verified(c.OWNER), ref(fresh.childRef));
    await refusedWithoutMutation(async () => childrenReinviteHandler(deps)(verified(c.OWNER), await reinviteReq(c.F, fresh.childRef)), "CHILD_NOT_FOUND", "a consent that never created an account");
    // The child's users document no longer names this guardian (as after a guardian change or release).
    await db.doc(`users/${c.CHILD}`).update({ guardianUid: "someone-else" });
    await refusedWithoutMutation(async () => childrenReinviteHandler(deps)(verified(c.OWNER), await reinviteReq(c.F, c.childRef)), "CHILD_NOT_FOUND", "users.guardianUid is another guardian");
    await db.doc(`users/${c.CHILD}`).update({ guardianUid: c.OWNER });
    const ok = await childrenReinviteHandler(deps)(verified(c.OWNER), await reinviteReq(c.F, c.childRef));
    assert.equal(ok.data.consentState, "GRANTED");
    await refusedWithoutMutation(async () => childrenReinviteHandler(deps)(verified(c.OWNER), await reinviteReq(c.F, c.childRef)), "CHILD_NOT_FOUND", "a superseded consent");
  });
  test("a deleted child account cannot be re-invited; production policy refuses with CONSENT_METHOD_UNAVAILABLE and writes nothing", async () => {
    const deps = childDeps();
    const kid = await activeChild("CHILD_11_12", deps);
    await childrenDeleteHandler(deps)(verified(kid.OWNER), ref(kid.childRef));
    await refusedWithoutMutation(async () => childrenReinviteHandler(deps)(verified(kid.OWNER), await reinviteReq(kid.F, kid.childRef)), "CHILD_NOT_FOUND", "deleted child");
    const teen = await activeChild("TEEN_13_17", deps);
    await childrenWithdrawHandler(deps)(verified(teen.OWNER), ref(teen.childRef));
    const prod = childDeps({ consent: NO_CONSENT_METHODS });
    await refusedWithoutMutation(async () => childrenReinviteHandler(prod)(verified(teen.OWNER), await reinviteReq(teen.F, teen.childRef)), "CONSENT_METHOD_UNAVAILABLE", "production consent policy");
    await refusedWithoutMutation(async () => childrenReinviteHandler(deps)(stale(teen.OWNER), await reinviteReq(teen.F, teen.childRef)), "RECENT_SIGN_IN_REQUIRED", "stale sign-in");
  });
});

describe("R-RI children.rejoin (criteria 23, 24, 26)", () => {
  test("the signed-in, verified account named by the consent rejoins; no Auth account is created, deleted or changed", async () => {
    const deps = childDeps();
    const r = await reinvited("TEEN_13_17", deps);
    // NC-442 attempt 1 MISSED: tokensValidAfterTime has one-second resolution and the withdrawal just revoked
    // the sessions, so a revocation by rejoin in the same second was invisible. Wait past the second first.
    await new Promise((r) => setTimeout(r, 1100));
    const authBefore = await authExport();
    const usersBefore = (await db.collection("users").get()).size;
    assert.equal(await outcome(childrenRejoinHandler(deps)(unverified(r.CHILD), rejoinReq(r.code))), "EMAIL_VERIFICATION_REQUIRED", "verified email required");
    const res = await childrenRejoinHandler(deps)(verified(r.CHILD), rejoinReq(r.code));
    assert.deepEqual([res.data.familyId, res.data.state], [r.F, "ACTIVE"]);
    assert.equal(await authExport(), authBefore, "no Auth account created, deleted or changed (criterion 24)");
    assert.equal((await db.collection("users").get()).size, usersBefore, "no users document created");
    assert.equal((await db.doc(`families/${r.F}/members/${r.CHILD}`).get()).get("state"), "ACTIVE");
    assert.equal((await db.doc(`users/${r.CHILD}/memberships/${r.F}`).get()).get("state"), "ACTIVE");
    const user = (await db.doc(`users/${r.CHILD}`).get()).data()!;
    assert.deepEqual([user["ageBand"], user["guardianUid"], user["consentId"]], ["TEEN_13_17", r.OWNER, r.newRef]);
    assert.equal(user["eligibilityFacts"], undefined, "no eligibility record (criterion 26)");
    assert.equal((await db.collection("trialEligibility").get()).size, 1, "only the owner's record");
    // Collaborates, then the usual restrictions and withdrawal apply.
    await itemsAddHandler(syncDeps)(verified(r.CHILD), { apiVersion: V, opId: newOpId(), familyId: r.F, familyEpoch: await epochOf(r.F), itemId: randomUUID(), name: "Bread", category: "DRY", operationCreatedAtMs: clock.nowMillis() });
    assert.equal(await outcome(accountSetProfileHandler(syncDeps)(verified(r.CHILD), { apiVersion: V, opId: newOpId(), payload: { displayName: "X" } })), "CHILD_ACCOUNT_RESTRICTED");
    const list = (await childrenListHandler(deps)(verified(r.OWNER), { apiVersion: V })).data.children;
    assert.deepEqual(list.map((c) => [c.childRef, c.consentState, c.membershipState, c.reinvitable]), [[r.newRef, "GRANTED", "ACTIVE", false]], "the superseded consent is not listed");
    await childrenWithdrawHandler(deps)(verified(r.OWNER), ref(r.newRef));
    assert.equal((await db.doc(`families/${r.F}/members/${r.CHILD}`).get()).get("endReason"), "CONSENT_WITHDRAWN");
    assert.equal((await childrenListHandler(deps)(verified(r.OWNER), { apiVersion: V })).data.children[0]?.reinvitable, true, "removed again: Invite again offered");
  });
  test("the same code presented by any other account is refused with nothing changed but the failure count; 5 failures lock it", async () => {
    const deps = childDeps();
    const r = await reinvited("TEEN_13_17", deps);
    // A sibling: same guardian, also removed, so only the uid binding tells the two accounts apart.
    const sibling = await activeChild("TEEN_13_17", deps, { OWNER: r.OWNER, F: r.F });
    await childrenWithdrawHandler(deps)(verified(r.OWNER), ref(sibling.childRef));
    const other = await activeChild("TEEN_13_17", deps);
    const adult = await account("adult");
    const codeDoc = db.doc(`childSetupCodes/${setupCodeHash(r.code)}`);
    for (const [i, uid] of [sibling.CHILD, other.CHILD, adult].entries()) {
      const before = await snapshotEverything({ except: (p) => p === codeDoc.path });
      assert.equal(await outcome(childrenRejoinHandler(deps)(verified(uid), rejoinReq(r.code))), "SETUP_CODE_INVALID", `account ${i} refused`);
      assert.equal(await snapshotEverything({ except: (p) => p === codeDoc.path }), before, `account ${i}: nothing else changed`);
      assert.equal((await codeDoc.get()).get("failedAttempts"), i + 1, `account ${i}: counted`);
    }
    await childrenRejoinHandler(deps)(verified(adult), rejoinReq(r.code)).catch(() => undefined);
    await childrenRejoinHandler(deps)(verified(adult), rejoinReq(r.code)).catch(() => undefined);
    assert.equal(await outcome(childrenRejoinHandler(deps)(verified(r.CHILD), rejoinReq(r.code))), "SETUP_CODE_INVALID", "locked after 5 failures, even for the right account");
  });
  test("an under-13 child rejoins after a recorded consent; children.delete then works as for a first invitation", async () => {
    const deps = childDeps();
    const r = await reinvited("CHILD_11_12", deps);
    await childrenRejoinHandler(deps)(verified(r.CHILD), rejoinReq(r.code));
    const del = await childrenDeleteHandler(deps)(verified(r.OWNER), ref(r.newRef));
    assert.equal(del.data.deletion, "COMPLETED");
    assert.deepEqual(await remainingReferences(db, r.CHILD), [], "nothing remains (prior and new consents scrubbed)");
    for (const id of [r.priorRef, r.newRef]) assert.equal((await db.doc(`consents/${id}`).get()).get("childUid"), REDACTED_UID);
  });
  test("a child removed with members.remove (consent still GRANTED) can be re-invited; the old consent is closed", async () => {
    const deps = childDeps();
    const c = await activeChild("TEEN_13_17", deps);
    const memberRef = (await membersListHandler({ db, clock })(verified(c.OWNER), { apiVersion: V, familyId: c.F })).data.members.find((m) => m.role === "MEMBER")?.memberRef as string;
    await membersRemoveHandler(syncDeps)(verified(c.OWNER), { apiVersion: V, opId: newOpId(), familyId: c.F, familyEpoch: await epochOf(c.F), memberRef });
    assert.equal((await childrenListHandler(deps)(verified(c.OWNER), { apiVersion: V })).data.children[0]?.reinvitable, true);
    const r = (await childrenReinviteHandler(deps)(verified(c.OWNER), await reinviteReq(c.F, c.childRef))).data;
    const prior = (await db.doc(`consents/${c.childRef}`).get()).data()!;
    assert.deepEqual([prior["state"], prior["supersededBy"]], ["WITHDRAWN", r.childRef]);
    await childrenRejoinHandler(deps)(verified(c.CHILD), rejoinReq(r.code!));
    assert.equal((await db.doc(`families/${c.F}/members/${c.CHILD}`).get()).get("state"), "ACTIVE");
  });
});

describe("R-RI setup and rejoin codes are not interchangeable; rejoin codes die like setup codes (criterion 25)", () => {
  test("children.redeem refuses a rejoin code and children.rejoin refuses a setup code (both counted)", async () => {
    const deps = childDeps();
    const r = await reinvited("TEEN_13_17", deps);
    assert.equal(await outcome(childrenRedeemHandler(deps)(NO_SOURCE, redeemReq(r.code, r.email))), "SETUP_CODE_INVALID", "redeem refuses a rejoin code");
    assert.equal((await db.doc(`childSetupCodes/${setupCodeHash(r.code)}`).get()).get("failedAttempts"), 1);
    const setup = (await childrenInviteHandler(deps)(verified(r.OWNER), inviteReq(r.F, "new-kid@example.com", "TEEN_13_17"))).data;
    assert.equal(await outcome(childrenRejoinHandler(deps)(verified(r.CHILD), rejoinReq(setup.code!))), "SETUP_CODE_INVALID", "rejoin refuses a setup code");
    assert.equal((await db.doc(`childSetupCodes/${setupCodeHash(setup.code!)}`).get()).get("failedAttempts"), 1);
  });
  test("a rejoin code dies on reissue, on withdrawal and on the guardian's deletion", async () => {
    const deps = childDeps();
    const r = await reinvited("TEEN_13_17", deps);
    const next = (await childrenIssueCodeHandler(deps)(verified(r.OWNER), ref(r.newRef))).data.code!;
    assert.equal((await db.doc(`childSetupCodes/${setupCodeHash(r.code)}`).get()).get("deadReason"), "REISSUED");
    assert.equal(await outcome(childrenRejoinHandler(deps)(verified(r.CHILD), rejoinReq(r.code))), "SETUP_CODE_INVALID", "old code dead");
    assert.equal((await db.doc(`childSetupCodes/${setupCodeHash(next)}`).get()).get("purpose"), "REJOIN", "the reissued code is a rejoin code");
    await childrenWithdrawHandler(deps)(verified(r.OWNER), ref(r.newRef));
    assert.equal((await db.doc(`childSetupCodes/${setupCodeHash(next)}`).get()).get("deadReason"), "WITHDRAWN");
    const again = (await childrenReinviteHandler(deps)(verified(r.OWNER), await reinviteReq(r.F, r.newRef))).data;
    await accountDeleteHandler({ db, clock, provider: new FakeBillingProvider(), auth: firebaseAuthPort(adminAuth) })(verified(r.OWNER), { apiVersion: V, opId: newOpId() });
    assert.equal((await db.doc(`childSetupCodes/${setupCodeHash(again.code!)}`).get()).get("state"), "DEAD", "guardian deleted: code dead");
    assert.equal(await outcome(childrenRejoinHandler(deps)(verified(r.CHILD), rejoinReq(again.code!))), "SETUP_CODE_INVALID");
  });
});

// =============================================================================================
// R-PA: parental access and export (criteria 28-31)
// =============================================================================================

/** A family with an adult member (Zed) and an active child; items by all three, one of Zed's edited by the child. */
async function busyFamily(deps: ChildrenDeps) {
  const c = await activeChild("TEEN_13_17", deps);
  const ZED = await account("zed");
  await adminAuth.updateUser(ZED, { email: "zed.private@example.com" });
  const code = (await invitesCreateHandler(syncDeps)(verified(c.OWNER), { apiVersion: V, opId: newOpId(), familyId: c.F, familyEpoch: 1 })).data.code;
  await invitesAcceptHandler(syncDeps)(verified(ZED), { apiVersion: V, opId: newOpId(), code });
  await accountSetProfileHandler(syncDeps)(verified(ZED), { apiVersion: V, opId: newOpId(), payload: { displayName: "Zedediah" } });
  const add = (uid: string, name: string, itemId = randomUUID()) => itemsAddHandler(syncDeps)(verified(uid), { apiVersion: V, opId: newOpId(), familyId: c.F, familyEpoch: 1, itemId, name, category: "MISC", operationCreatedAtMs: clock.nowMillis() }).then(() => itemId);
  await add(c.CHILD, "Cereal");
  await add(c.OWNER, "Coffee");
  const zedItem = await add(ZED, "Zed secret item");
  await itemsEditHandler(syncDeps)(verified(c.CHILD), { apiVersion: V, opId: newOpId(), familyId: c.F, familyEpoch: 1, itemId: zedItem, patch: { checked: true }, operationCreatedAtMs: clock.nowMillis() });
  return { ...c, ZED, zedItem };
}

describe("R-PA disabled in production (criterion 31)", () => {
  test("with PARENTAL_ACCESS_ENABLED off both refuse with PARENTAL_ACCESS_UNAVAILABLE and write nothing", async () => {
    assert.equal(PRODUCTION_CHILD_FEATURES.parentalAccess, false);
    const deps = childDeps();
    const c = await activeChild("TEEN_13_17", deps);
    await refusedWithoutMutation(() => childrenGetHandler(deps)(verified(c.OWNER), ref(c.childRef)), "PARENTAL_ACCESS_UNAVAILABLE", "get");
    await refusedWithoutMutation(() => childrenExportHandler(deps)(verified(c.OWNER), ref(c.childRef)), "PARENTAL_ACCESS_UNAVAILABLE", "export");
    await refusedWithoutMutation(() => childrenExportHandler(deps)(verified(c.OWNER), { nonsense: true }), "PARENTAL_ACCESS_UNAVAILABLE", "flag before parsing");
  });
});

describe("R-PA guardian authority (criterion 28)", () => {
  test("only the guardian, verified, signed in within 5 minutes; anyone else gets CHILD_NOT_FOUND", async () => {
    const deps = on();
    const c = await busyFamily(deps);
    for (const [label, fn] of [["get", childrenGetHandler(deps)], ["export", childrenExportHandler(deps)]] as const) {
      await expectDomainError(fn(verified(c.ZED), ref(c.childRef)), "CHILD_NOT_FOUND");
      await expectDomainError(fn(verified(c.CHILD), ref(c.childRef)), "CHILD_NOT_FOUND");
      await expectDomainError(fn(verified((await ownerWithFamily("x")).OWNER), ref(c.childRef)), "CHILD_NOT_FOUND");
      await expectDomainError(fn(unverified(c.OWNER), ref(c.childRef)), "EMAIL_VERIFICATION_REQUIRED");
      await expectDomainError(fn(stale(c.OWNER), ref(c.childRef)), "RECENT_SIGN_IN_REQUIRED");
      assert.ok((await fn(verified(c.OWNER), ref(c.childRef))).data, `${label}: the guardian`);
    }
    const info = (await childrenGetHandler(deps)(verified(c.OWNER), ref(c.childRef))).data;
    assert.deepEqual([info.childName, info.email, info.ageGroup, info.consent["state"], info.membership?.["state"]], ["Maya", c.email, "TEEN_13_17", "GRANTED", "ACTIVE"]);
    assert.deepEqual(info.items.map((i) => i["name"]), ["Cereal"], "only the child's own current items");
  });
});

describe("R-PA export scope and isolation (criteria 29, 30)", () => {
  test("the export holds every record remainingReferences finds for the child and nothing naming another member; it writes nothing", async () => {
    const deps = on();
    const c = await busyFamily(deps);
    const before = await snapshotEverything({ withUpdateTimes: true });
    const exp = (await childrenExportHandler(deps)(verified(c.OWNER), ref(c.childRef))).data;
    assert.equal(await snapshotEverything({ withUpdateTimes: true }), before, "read-only: data and update times unchanged (criterion 30)");
    const expected = [...new Set(await remainingReferences(db, c.CHILD))].sort();
    assert.deepEqual(exp.records.map((r) => r.source), expected, "the export covers exactly what deletion removes");
    assert.equal(exp.authAccount?.email, c.email);
    const text = JSON.stringify(exp);
    for (const secret of [c.ZED, c.OWNER, "zed.private@example.com", "Zedediah", "Zed secret item", "Coffee"]) assert.ok(!text.includes(secret), `the export does not contain ${secret}`);
    const zedRecord = exp.records.find((r) => r.source.endsWith(c.zedItem));
    assert.ok(zedRecord, "the item the child changed is listed");
    assert.deepEqual(Object.keys(zedRecord!.data).sort(), ["createdByChild", "lastChangedByChild", "updatedAt"], "another member's item: only the fact of the child's change");
    const idem = exp.records.filter((r) => r.source.startsWith("idempotency/"));
    assert.ok(idem.length > 0 && idem.every((r) => Object.keys(r.data).every((k) => k === "command" || k === "committedAt")), "change records: command and time only");
  });
});

// =============================================================================================
// R-AD: age group and adulthood (criteria 32-36)
// =============================================================================================

describe("R-AD disabled in production (criteria 33, 35)", () => {
  test("with the flags off every release path refuses with ADULTHOOD_RELEASE_UNAVAILABLE and writes nothing", async () => {
    assert.deepEqual([PRODUCTION_CHILD_FEATURES.adulthoodRelease, PRODUCTION_CHILD_FEATURES.adulthoodSelfRelease], [false, false]);
    const deps = childDeps();
    const c = await activeChild("TEEN_13_17", deps);
    await refusedWithoutMutation(() => childrenReleaseHandler(deps)(verified(c.OWNER), ref(c.childRef)), "ADULTHOOD_RELEASE_UNAVAILABLE", "children.release");
    await refusedWithoutMutation(() => accountConfirmAdultHandler(deps)(verified(c.CHILD), { apiVersion: V, opId: newOpId(), dateOfBirth: DOB_ADULT }), "ADULTHOOD_RELEASE_UNAVAILABLE", "account.confirmAdult");
    await refusedWithoutMutation(() => accountRequestAdulthoodHandler(deps)(verified(c.CHILD), { apiVersion: V, opId: newOpId(), dateOfBirth: DOB_ADULT }), "ADULTHOOD_RELEASE_UNAVAILABLE", "account.requestAdulthood");
    await refusedWithoutMutation(() => childrenObjectAdulthoodHandler(deps)(verified(c.OWNER), ref(c.childRef)), "ADULTHOOD_RELEASE_UNAVAILABLE", "children.objectAdulthood");
    await db.doc(`users/${c.CHILD}`).update({ adulthoodRequest: { state: "PENDING", requestedAt: Timestamp.fromMillis(T0), completesAt: Timestamp.fromMillis(T0 - 1), objectedAt: null, reason: null } });
    const snap = await snapshotEverything();
    assert.deepEqual(await completeAdulthoodRequests({ db, clock }), { selected: 0, released: 0, toSupport: 0, skipped: 0 }, "worker selects nothing");
    assert.equal(await resolveAdulthoodSupport({ db, clock }, c.CHILD, "RELEASE", "verify-0001-abc"), "UNAVAILABLE");
    assert.equal(await snapshotEverything(), snap, "nothing written");
  });
});

describe("CM-S4-01 age-group change", () => {
  test("disabled in production: AGE_GROUP_CHANGE_UNAVAILABLE and nothing written", async () => {
    assert.equal(PRODUCTION_CHILD_FEATURES.ageGroupChange, false);
    const deps = childDeps();
    const c = await activeChild("CHILD_11_12", deps);
    await refusedWithoutMutation(() => childrenSetAgeGroupHandler(deps)(verified(c.OWNER), { ...ref(c.childRef), ageGroup: "TEEN_13_17" }), "AGE_GROUP_CHANGE_UNAVAILABLE", "flag off");
  });
  test("never moves a child out of the under-13 retention cascade: refused unless an ACTIVE member on the live consent", async () => {
    const deps = on();
    const r = await reinvited("CHILD_11_12", deps);
    await refusedWithoutMutation(() => childrenSetAgeGroupHandler(deps)(verified(r.OWNER), { ...ref(r.priorRef), ageGroup: "TEEN_13_17" }), "CONSENT_NOT_GRANTED", "withdrawn consent");
    await refusedWithoutMutation(() => childrenSetAgeGroupHandler(deps)(verified(r.OWNER), { ...ref(r.newRef), ageGroup: "TEEN_13_17" }), "AGE_GROUP_CHANGE_REFUSED", "awaiting rejoin: not an active member, not the live consent");
    await childrenRejoinHandler(deps)(verified(r.CHILD), rejoinReq(r.code));
    const m = await activeChild("CHILD_11_12", deps);
    const memberRef = (await membersListHandler({ db, clock })(verified(m.OWNER), { apiVersion: V, familyId: m.F })).data.members.find((x) => x.role === "MEMBER")?.memberRef as string;
    await membersRemoveHandler(syncDeps)(verified(m.OWNER), { apiVersion: V, opId: newOpId(), familyId: m.F, familyEpoch: await epochOf(m.F), memberRef });
    assert.equal((await db.doc(`consents/${m.childRef}`).get()).get("state"), "GRANTED", "removal keeps the consent");
    await refusedWithoutMutation(() => childrenSetAgeGroupHandler(deps)(verified(m.OWNER), { ...ref(m.childRef), ageGroup: "TEEN_13_17" }), "AGE_GROUP_CHANGE_REFUSED", "removed from the family");
    assert.equal((await childrenSetAgeGroupHandler(deps)(verified(r.OWNER), { ...ref(r.newRef), ageGroup: "TEEN_13_17" })).data.ageGroup, "TEEN_13_17", "after rejoining, an active member can move up");
  });
  test("no release is recorded as independently verified adulthood (CM-S4-02)", () => {
    assert.ok(Object.values(ADULTHOOD_BASIS).every((b) => !/VERIFIED/.test(b)), "no basis names verification");
  });
});

describe("R-AD two-party release (criteria 32-34)", () => {
  test("refusals store nothing about the date (only the attempt counter); a completed release is an ordinary adult account", async () => {
    const deps = on();
    const c = await activeChild("TEEN_13_17", deps);
    const confirm = (dob: string) => accountConfirmAdultHandler(deps)(verified(c.CHILD), { apiVersion: V, opId: newOpId(), dateOfBirth: dob });
    await refusedWithoutMutation(() => confirm(DOB_ADULT), "RELEASE_REFUSED", "no guardian step", isThrottle);
    await childrenReleaseHandler(deps)(verified(c.OWNER), ref(c.childRef));
    await refusedWithoutMutation(() => confirm(DOB_MINOR), "RELEASE_REFUSED", "under-18 date of birth", isThrottle);
    await refusedWithoutMutation(() => confirm("1800-01-01"), "RELEASE_REFUSED", "implausible date", isThrottle);
    await refusedWithoutMutation(() => accountConfirmAdultHandler(deps)(verified(c.OWNER), { apiVersion: V, opId: newOpId(), dateOfBirth: DOB_ADULT }), "RELEASE_REFUSED", "the guardian cannot confirm for the child", isThrottle);
    const memberBefore = (await db.doc(`families/${c.F}/members/${c.CHILD}`).get()).data();
    assert.equal((await confirm(DOB_ADULT)).data.ageBand, "ADULT");
    const user = (await db.doc(`users/${c.CHILD}`).get()).data()!;
    assert.equal(user["ageBand"], "ADULT");
    assert.ok(user["attestedAt"] instanceof Timestamp);
    for (const gone of ["guardianUid", "consentId", "childGroupSetAt", "adulthoodRequest"]) assert.equal(user[gone], undefined, `${gone} removed`);
    assert.equal(user["adulthoodBasis"], "GUARDIAN_AND_SELF_DECLARED", "the two-party basis is recorded (CM-S4-02)");
    assert.equal((await db.doc(`consents/${c.childRef}`).get()).get("state"), "RELEASED");
    assert.deepEqual((await db.doc(`families/${c.F}/members/${c.CHILD}`).get()).data(), memberBefore, "family membership unchanged");
    const all = await snapshotEverything();
    assert.ok(!all.includes(DOB_ADULT) && !all.includes("2001"), "no date of birth stored");
    // Restrictions lifted; the guardian's authority ends.
    assert.equal(await outcome(accountSetProfileHandler(syncDeps)(verified(c.CHILD), { apiVersion: V, opId: newOpId(), payload: { displayName: "Maya P" } })), "SUCCEEDED");
    await expectDomainError(childrenGetHandler(deps)(verified(c.OWNER), ref(c.childRef)), "CHILD_NOT_FOUND");
    await refusedWithoutMutation(() => childrenWithdrawHandler(deps)(verified(c.OWNER), ref(c.childRef)), "CHILD_NOT_FOUND", "a released consent cannot be withdrawn: the adult keeps their membership");
    await refusedWithoutMutation(() => childrenDeleteHandler(deps)(verified(c.OWNER), ref(c.childRef)), "CHILD_NOT_FOUND", "nor deleted by the former guardian");
  });
  test("an under-13 account can never be released; a former 11-12 account only 5 years after that group was set (criteria 33, 36)", async () => {
    const deps = on();
    const c = await activeChild("CHILD_11_12", deps);
    await refusedWithoutMutation(() => childrenReleaseHandler(deps)(verified(c.OWNER), ref(c.childRef)), "RELEASE_REFUSED", "CHILD_11_12 release");
    await refusedWithoutMutation(() => accountRequestAdulthoodHandler(deps)(verified(c.CHILD), { apiVersion: V, opId: newOpId(), dateOfBirth: DOB_ADULT }), "RELEASE_REFUSED", "CHILD_11_12 self path", isThrottle);
    await refusedWithoutMutation(() => childrenSetAgeGroupHandler(deps)(stale(c.OWNER), { ...ref(c.childRef), ageGroup: "TEEN_13_17" }), "RECENT_SIGN_IN_REQUIRED", "stale");
    const stranger = await account("other");
    await refusedWithoutMutation(() => childrenSetAgeGroupHandler(deps)(verified(stranger), { ...ref(c.childRef), ageGroup: "TEEN_13_17" }), "CHILD_NOT_FOUND", "not the guardian");
    await refusedWithoutMutation(() => childrenSetAgeGroupHandler(deps)(verified(c.OWNER), { ...ref(c.childRef), ageGroup: "ADULT" }), "VALIDATION_FAILED", "never straight to adult");
    await childrenSetAgeGroupHandler(deps)(verified(c.OWNER), { ...ref(c.childRef), ageGroup: "TEEN_13_17" });
    const user = (await db.doc(`users/${c.CHILD}`).get()).data()!;
    assert.equal(user["ageBand"], "TEEN_13_17");
    assert.equal((user["childGroupSetAt"] as Timestamp).toMillis(), T0, "the 11-12 start is kept for the guard");
    assert.equal((await db.doc(`consents/${c.childRef}`).get()).get("ageBand"), "TEEN_13_17", "the consent follows (guardian delete rules)");
    await refusedWithoutMutation(() => childrenSetAgeGroupHandler(deps)(verified(c.OWNER), { ...ref(c.childRef), ageGroup: "TEEN_13_17" }), "AGE_GROUP_CHANGE_REFUSED", "already a teen");
    await refusedWithoutMutation(() => childrenDeleteHandler(deps)(verified(c.OWNER), ref(c.childRef)), "CHILD_ACCOUNT_RESTRICTED", "now a teen: guardian delete refused (L-6)");
    await refusedWithoutMutation(() => childrenReleaseHandler(deps)(verified(c.OWNER), ref(c.childRef)), "RELEASE_REFUSED", "release before 5 years");
    clock.advance(CHILD_GROUP_MIN_RELEASE_MS);
    await childrenReleaseHandler(deps)(verified(c.OWNER), ref(c.childRef));
    assert.equal((await accountConfirmAdultHandler(deps)(verified(c.CHILD), { apiVersion: V, opId: newOpId(), dateOfBirth: DOB_ADULT })).data.ageBand, "ADULT");
  });
  test("the guardian's step expires; the attempt counter limits date-of-birth guesses", async () => {
    const deps = on();
    const c = await activeChild("TEEN_13_17", deps);
    await childrenReleaseHandler(deps)(verified(c.OWNER), ref(c.childRef));
    clock.advance(31 * DAY);
    await refusedWithoutMutation(() => accountConfirmAdultHandler(deps)(verified(c.CHILD), { apiVersion: V, opId: newOpId(), dateOfBirth: DOB_ADULT }), "RELEASE_REFUSED", "expired guardian step", isThrottle);
    for (let i = 0; i < 4; i++) await accountConfirmAdultHandler(deps)(verified(c.CHILD), { apiVersion: V, opId: newOpId(), dateOfBirth: DOB_MINOR }).catch(() => undefined);
    assert.equal(await outcome(accountConfirmAdultHandler(deps)(verified(c.CHILD), { apiVersion: V, opId: newOpId(), dateOfBirth: DOB_ADULT })), "RATE_LIMITED");
  });
});

describe("R-AD self path without parental cooperation (criterion 35, flag on in tests only)", () => {
  test("no objection: released by the worker after the waiting period, even if the guardian withdrew consent meanwhile", async () => {
    const deps = on();
    const c = await activeChild("TEEN_13_17", deps);
    const req = (await accountRequestAdulthoodHandler(deps)(verified(c.CHILD), { apiVersion: V, opId: newOpId(), dateOfBirth: DOB_ADULT })).data;
    assert.equal(req.state, "PENDING");
    assert.equal((await childrenListHandler(deps)(verified(c.OWNER), { apiVersion: V })).data.children[0]?.adulthoodRequest, "PENDING", "the guardian sees the request");
    await childrenWithdrawHandler(deps)(verified(c.OWNER), ref(c.childRef));
    assert.equal((await completeAdulthoodRequests({ db, clock, features: ALL_ON })).released, 0, "not before the period ends");
    clock.advance(ADULTHOOD_WAITING_PERIOD_MS);
    assert.deepEqual(await completeAdulthoodRequests({ db, clock, features: ALL_ON }), { selected: 1, released: 1, toSupport: 0, skipped: 0 });
    const user = (await db.doc(`users/${c.CHILD}`).get()).data()!;
    assert.deepEqual([user["ageBand"], user["guardianUid"], user["adulthoodRequest"]], ["ADULT", undefined, undefined]);
    assert.equal(user["adulthoodBasis"], "SELF_DECLARED_UNCONTESTED", "the self path is recorded as self-declared, not verified (CM-S4-02)");
    assert.ok(!(await snapshotEverything()).includes(DOB_ADULT), "no date stored");
  });
  test("an objection routes to support (no veto): the worker leaves it, the operator resolves it", async () => {
    const deps = on();
    const c = await activeChild("TEEN_13_17", deps);
    await accountRequestAdulthoodHandler(deps)(verified(c.CHILD), { apiVersion: V, opId: newOpId(), dateOfBirth: DOB_ADULT });
    await expectDomainError(childrenObjectAdulthoodHandler(deps)(stale(c.OWNER), ref(c.childRef)), "RECENT_SIGN_IN_REQUIRED");
    assert.equal((await childrenObjectAdulthoodHandler(deps)(verified(c.OWNER), ref(c.childRef))).data.adulthoodRequest, "SUPPORT_REVIEW");
    await expectDomainError(childrenObjectAdulthoodHandler(deps)(verified(c.OWNER), ref(c.childRef)), "RELEASE_REFUSED");
    clock.advance(ADULTHOOD_WAITING_PERIOD_MS);
    assert.equal((await completeAdulthoodRequests({ db, clock, features: ALL_ON })).released, 0, "an objected request is not released automatically");
    assert.equal((await accountRequestAdulthoodHandler(deps)(verified(c.CHILD), { apiVersion: V, opId: newOpId(), dateOfBirth: DOB_ADULT })).data.state, "SUPPORT_REVIEW", "the teen sees it is with support");
    assert.equal(await resolveAdulthoodSupport({ db, clock, features: ALL_ON }, c.CHILD, "RELEASE", "verify-0002-abc"), "RELEASED");
    assert.equal((await db.doc(`users/${c.CHILD}`).get()).get("ageBand"), "ADULT");
    assert.equal((await db.doc(`users/${c.CHILD}`).get()).get("adulthoodBasis"), "SUPPORT_REVIEWED");
  });
  test("a deleted guardian: the request goes straight to support", async () => {
    const deps = on();
    const c = await activeChild("TEEN_13_17", deps);
    await accountDeleteHandler({ db, clock, provider: new FakeBillingProvider(), auth: firebaseAuthPort(adminAuth) })(verified(c.OWNER), { apiVersion: V, opId: newOpId() });
    assert.equal((await accountRequestAdulthoodHandler(deps)(verified(c.CHILD), { apiVersion: V, opId: newOpId(), dateOfBirth: DOB_ADULT })).data.state, "SUPPORT_REVIEW");
    assert.equal(await resolveAdulthoodSupport({ db, clock, features: ALL_ON }, c.CHILD, "DECLINE", "verify-0003-abc"), "DECLINED");
    assert.equal((await db.doc(`users/${c.CHILD}`).get()).get("ageBand"), "TEEN_13_17");
  });
});

// =============================================================================================
// R-RT: retention (criteria 37-40)
// =============================================================================================

const policyWith = (category: ChildRetentionCategory, afterMs?: number): ChildRetentionPolicy =>
  Object.fromEntries(CHILD_RETENTION_CATEGORIES.map((c) => [c, { ...CHILD_RETENTION_POLICY[c], ...(c === category ? { enabled: true, ...(afterMs !== undefined ? { afterMs } : {}) } : {}) }])) as unknown as ChildRetentionPolicy;

describe("R-RT production policy (criterion 37)", () => {
  test("every category is off; with eligible data present the tick step selects and writes nothing", async () => {
    assert.ok(CHILD_RETENTION_CATEGORIES.every((c) => CHILD_RETENTION_POLICY[c].enabled === false));
    const deps = childDeps();
    const kid = await activeChild("CHILD_11_12", deps);
    await childrenWithdrawHandler(deps)(verified(kid.OWNER), ref(kid.childRef));
    await childrenInviteHandler(deps)(verified(kid.OWNER), inviteReq(kid.F, "pending@example.com", "CHILD_11_12"));
    clock.advance(400 * DAY);
    const before = await snapshotEverything({ withUpdateTimes: true });
    const report = await runChildRetention({ db, clock, auth: serverAuth });
    assert.deepEqual(report.categories, {}, "no category ran");
    assert.equal(await snapshotEverything({ withUpdateTimes: true }), before, "nothing written");
  });
});

describe("R-RT categories with their flag on (tests only; criteria 38-40)", () => {
  test("expiredPendingConsents and deadSetupCodes act only on their rule; a document changed after selection is kept", async () => {
    const deps = childDeps();
    const { OWNER, F } = await ownerWithFamily();
    const pending = (await childrenInviteHandler(deps)(verified(OWNER), inviteReq(F, "p@example.com", "CHILD_11_12"))).data;
    const teen = (await childrenInviteHandler(deps)(verified(OWNER), inviteReq(F, "t@example.com", "TEEN_13_17"))).data;
    const old = (await childrenIssueCodeHandler(deps)(verified(OWNER), ref(teen.childRef))).data; // kills teen.code
    clock.advance(8 * DAY);
    const r1 = await runChildRetention({ db, clock, policy: policyWith("expiredPendingConsents") });
    assert.deepEqual(r1.categories.expiredPendingConsents, { selected: 1, acted: 1, skipped: 0, failed: 0 });
    assert.equal((await db.doc(`consents/${pending.childRef}`).get()).get("state"), "EXPIRED");
    clock.advance(7 * DAY);
    const r2 = await runChildRetention({
      db,
      clock,
      policy: policyWith("deadSetupCodes"),
      afterQuery: async () => {
        await db.doc(`childSetupCodes/${setupCodeHash(old.code!)}`).update({ touched: true }); // changed after selection
      },
    });
    assert.deepEqual(r2.categories.deadSetupCodes, { selected: 2, acted: 1, skipped: 1, failed: 0 }, "the code changed after selection is skipped");
    assert.equal((await db.doc(`childSetupCodes/${setupCodeHash(teen.code!)}`).get()).exists, false, "the DEAD code is deleted");
    assert.equal((await db.doc(`childSetupCodes/${setupCodeHash(old.code!)}`).get()).exists, true, "changed after selection: kept");
  });
  test("consentSkeletons deletes only consents that name no child account; inertRegistrations deletes only write-ahead documents", async () => {
    const deps = childDeps();
    const kid = await activeChild("CHILD_11_12", deps);
    await childrenDeleteHandler(deps)(verified(kid.OWNER), ref(kid.childRef)); // skeleton (childUid redacted)
    const teen = await activeChild("TEEN_13_17", deps, { OWNER: kid.OWNER, F: kid.F });
    await childrenWithdrawHandler(deps)(verified(kid.OWNER), ref(teen.childRef)); // names a live account: kept
    clock.advance(4 * 365 * DAY);
    const r = await runChildRetention({ db, clock, policy: policyWith("consentSkeletons") });
    assert.equal(r.categories.consentSkeletons?.acted, 1);
    assert.equal((await db.doc(`consents/${kid.childRef}`).get()).exists, false);
    assert.equal((await db.doc(`consents/${teen.childRef}`).get()).exists, true, "a withdrawn consent naming a live account is kept");

    const register = accountRegisterHandler({ db, clock, auth: serverAuth, childEmailKeys: () => emulatorChildEmailKeyRing(PROJECT), afterWriteAhead: async () => Promise.reject(new Error("stop")) });
    await register(NO_SOURCE, { apiVersion: V, opId: newOpId(), dateOfBirth: DOB_ADULT, email: "half@example.com", password: "adult-pass-123" }).catch(() => undefined);
    const inert = (await db.collection("users").where("registeringUntil", "!=", null).get()).docs.map((d) => d.id);
    assert.equal(inert.length, 1);
    const complete = accountRegisterHandler({ db, clock, auth: serverAuth, childEmailKeys: () => emulatorChildEmailKeyRing(PROJECT) });
    await complete(NO_SOURCE, { apiVersion: V, opId: newOpId(), dateOfBirth: DOB_ADULT, email: "whole@example.com", password: "adult-pass-123" });
    const wholeUid = await uidByEmail("whole@example.com");
    assert.equal((await db.doc(`users/${wholeUid}`).get()).get("registeringUntil"), undefined, "a completed registration keeps no marker");
    await db.doc(`users/${wholeUid}`).update({ registeringUntil: Timestamp.fromMillis(clock.nowMillis()) }); // a stop before the marker went
    clock.advance(2 * DAY);
    const r2 = await runChildRetention({ db, clock, auth: serverAuth, policy: policyWith("inertRegistrations") });
    assert.deepEqual(r2.categories.inertRegistrations, { selected: 2, acted: 2, skipped: 0, failed: 0 });
    assert.equal((await db.doc(`users/${inert[0]}`).get()).exists, false, "the inert document is deleted");
    const whole = await db.doc(`users/${wholeUid}`).get();
    assert.ok(whole.exists && whole.get("registeringUntil") === undefined && whole.get("ageBand") === "ADULT", "the real account is kept; only its marker is cleared");
  });
  test("account categories go through the durable deletion record; nothing remains; list items are untouched; counts only", async () => {
    const deps = childDeps();
    const kid = await activeChild("CHILD_11_12", deps);
    const itemId = randomUUID();
    await itemsAddHandler(syncDeps)(verified(kid.CHILD), { apiVersion: V, opId: newOpId(), familyId: kid.F, familyEpoch: 1, itemId, name: "Juice", category: "MISC", operationCreatedAtMs: clock.nowMillis() });
    await childrenWithdrawHandler(deps)(verified(kid.OWNER), ref(kid.childRef));
    const teen = await activeChild("TEEN_13_17", deps, { OWNER: kid.OWNER, F: kid.F });
    await childrenWithdrawHandler(deps)(verified(kid.OWNER), ref(teen.childRef));
    const keep = await activeChild("TEEN_13_17", deps, { OWNER: kid.OWNER, F: kid.F }); // still in the family
    const r = await runChildRetention({ db, clock, policy: policyWith("under13Cascade") });
    assert.deepEqual(r.categories.under13Cascade, { selected: 1, acted: 1, skipped: 0, failed: 0 });
    assert.equal((await db.doc(`accountDeletions/${deletionRecordId(kid.CHILD)}`).get()).get("state"), "PENDING", "a durable record, not a raw Auth deletion");
    assert.ok((await adminAuth.getUser(kid.CHILD)).uid, "the Auth account still exists until the worker runs");
    assert.equal((await runChildRetention({ db, clock, policy: policyWith("teensWithoutFamily") })).categories.teensWithoutFamily?.acted, 0, "not before 30 days");
    clock.advance(31 * DAY);
    const r2 = await runChildRetention({ db, clock, policy: policyWith("teensWithoutFamily") });
    assert.deepEqual(r2.categories.teensWithoutFamily, { selected: 2, acted: 1, skipped: 1, failed: 0 }, "the teen still in a family is kept");
    await runAccountDeletionWork({ db, clock, auth: firebaseAuthPort(adminAuth) });
    for (const uid of [kid.CHILD, teen.CHILD]) {
      assert.deepEqual(await remainingReferences(db, uid), [], "nothing remains (criterion 39)");
      assert.equal((await db.doc(`accountDeletions/${deletionRecordId(uid)}`).get()).get("state"), "COMPLETED");
    }
    assert.ok((await adminAuth.getUser(keep.CHILD)).uid, "the active teen is untouched");
    const item = await db.doc(`families/${kid.F}/items/${itemId}`).get();
    assert.ok(item.exists && item.get("name") === "Juice" && item.get("createdBy") === null, "the item stays with the family; only attribution goes (R-2)");
    const fields = childRetentionLogFields(r2);
    assert.ok(Object.entries(fields).every(([k, v]) => typeof v === "number" && /^ret_child_[A-Za-z0-9_]+$/.test(k)), "counts only");
    assert.ok(!JSON.stringify(fields).includes(teen.CHILD) && !JSON.stringify(fields).includes(kid.F), "no identifiers (criterion 40)");
  });
  test("unactivatedChildAccounts: a redeemed but never activated account is deleted after 30 days through the durable path", async () => {
    const deps = childDeps();
    const { OWNER, F } = await ownerWithFamily();
    const inv = (await childrenInviteHandler(deps)(verified(OWNER), inviteReq(F, "late@example.com", "TEEN_13_17"))).data;
    await childrenRedeemHandler(deps)(NO_SOURCE, redeemReq(inv.code!, "late@example.com"));
    const CHILD = await uidByEmail("late@example.com");
    clock.advance(31 * DAY);
    const r = await runChildRetention({ db, clock, policy: policyWith("unactivatedChildAccounts") });
    assert.equal(r.categories.unactivatedChildAccounts?.acted, 1);
    await runAccountDeletionWork({ db, clock, auth: firebaseAuthPort(adminAuth) });
    assert.deepEqual(await remainingReferences(db, CHILD), []);
  });
});

// =============================================================================================
// Cross-cutting (criterion 41)
// =============================================================================================

describe("guardian deletion leaves no guardian identity on child accounts (criterion 41, V5p)", () => {
  test("users/{child}.guardianUid is redacted; remainingReferences finds it before the scrub", async () => {
    const deps = childDeps();
    const c = await activeChild("TEEN_13_17", deps);
    assert.ok((await remainingReferences(db, c.OWNER)).includes(`users/${c.CHILD}`), "remainingReferences now finds the child's guardian field");
    await accountDeleteHandler({ db, clock, provider: new FakeBillingProvider(), auth: firebaseAuthPort(adminAuth) })(verified(c.OWNER), { apiVersion: V, opId: newOpId() });
    assert.deepEqual(await remainingReferences(db, c.OWNER), [], "no reference to the guardian remains");
    const child = (await db.doc(`users/${c.CHILD}`).get()).data()!;
    assert.deepEqual([child["guardianUid"], child["ageBand"]], [REDACTED_UID, "TEEN_13_17"], "still a child account; no guardian identity");
  });
});
