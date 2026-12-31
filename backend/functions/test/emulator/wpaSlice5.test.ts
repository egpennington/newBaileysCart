/**
 * WP-A Slice 5 (CM-WPA-SLICE5-IMPL-01; spec r10 §14): MR-RT-1 starvation-free child retention and the operator
 * tools T-1 record-consent, T-2 child-export, T-3 adulthood-support, against the Firestore and Auth emulators.
 * Consent policies, feature flags and retention policies here are SYNTHETIC test fixtures; production wiring and
 * the wrappers pass none of them (FORGE: scripts/forge/tests/wp-a-family.test.mjs).
 */
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, describe, test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import type { DocumentReference } from "firebase-admin/firestore";
import { FakeBillingProvider } from "../../src/billing/fakeProvider.js";
import { SUPPORT_REQUEST_TTL_MS, childrenExportHandler, childrenRequestSupportExportHandler } from "../../src/commands/childAccess.js";
import { accountRequestAdulthoodHandler, childrenObjectAdulthoodHandler, completeAdulthoodRequests } from "../../src/commands/childLifecycle.js";
import { accountDeleteHandler } from "../../src/commands/accountDelete.js";
import { childrenActivateHandler, childrenInviteHandler, childrenIssueCodeHandler, childrenRedeemHandler, childrenWithdrawHandler } from "../../src/commands/children.js";
import type { ChildrenDeps } from "../../src/commands/children.js";
import { familiesCreateHandler } from "../../src/commands/familiesCreate.js";
import { emulatorChildEmailKeyRing } from "../../src/eligibility/childEmailKeys.js";
import { emulatorKeyRing } from "../../src/eligibility/keys.js";
import { JOURNAL_LOCK_SUFFIX, SETTLE_MS, runAdulthoodSupport, runChildExport, runRecordConsent } from "../../src/ops/childOps.js";
import type { ChildOpsSeams } from "../../src/ops/childOps.js";
import { PromptAbortedError } from "../../src/ops/promptInput.js";
import { recordConsentGrant } from "../../src/ops/recordConsent.js";
import type { CliIo } from "../../src/ops/statusCli.js";
import { systemStorageEnv } from "../../src/ops/storageChecks.js";
import { deleteAccountData, deletionRecordId, firebaseAuthPort, remainingReferences } from "../../src/persistence/accountDeletion.js";
import { ADULTHOOD_WAITING_PERIOD_MS, NO_CONSENT_METHODS, PRODUCTION_CHILD_FEATURES, firebaseServerAuthPort } from "../../src/persistence/childRecords.js";
import type { ChildFeatures, ConsentMethod, ConsentPolicy } from "../../src/persistence/childRecords.js";
import { firebaseEligibilityAuthPort } from "../../src/persistence/eligibility.js";
import { cursorPath } from "../../src/persistence/retentionCursors.js";
import { CHILD_RETENTION_CATEGORIES, CHILD_RETENTION_POLICY, runChildRetention } from "../../src/workers/childRetention.js";
import type { ChildRetentionCategory, ChildRetentionPolicy } from "../../src/workers/childRetention.js";
import { FakeClock, PROJECT, adminAuth, clearAuth, clearFirestore, db, newOpId, testPassword, uniqueUid } from "../support/emulator.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, "../../../../..");
const T0 = Date.UTC(2026, 11, 23, 12, 0, 0, 0);
const DAY = 86_400_000;
const V = "v0.4";
const clock = new FakeClock(T0);
const ts = (ms: number) => Timestamp.fromMillis(ms);

const SYNTHETIC: ConsentPolicy = { enabled: new Set<ConsentMethod>(["GUARDIAN_DECLARATION", "SIGNED_FORM"]), methodFor: NO_CONSENT_METHODS.methodFor };
const ALL_ON: ChildFeatures = { parentalAccess: true, adulthoodRelease: true, adulthoodSelfRelease: true, ageGroupChange: true, parentalExportSupport: true };
const childDeps = (over: Partial<ChildrenDeps> = {}): ChildrenDeps => ({
  db,
  clock,
  consent: SYNTHETIC,
  childEmailKeys: () => emulatorChildEmailKeyRing(PROJECT),
  auth: firebaseServerAuthPort(adminAuth),
  deletion: { provider: new FakeBillingProvider(), auth: firebaseAuthPort(adminAuth) },
  ...over,
});
const createFamily = familiesCreateHandler({ db, clock, eligibility: { keys: () => emulatorKeyRing(PROJECT), auth: firebaseEligibilityAuthPort(adminAuth) } });
const verified = (uid: string) => ({ uid, emailVerified: true, authTimeSeconds: Math.floor(clock.nowMillis() / 1000) });
const ref = (childRef: string) => ({ apiVersion: V, opId: newOpId(), childRef });

let root = "";
before(() => {
  root = mkdtempSync(path.join(tmpdir(), "wpa-s5-root-"));
});
after(() => rmSync(root, { recursive: true, force: true }));
beforeEach(async () => {
  clock.millis = T0;
  await clearFirestore();
  await clearAuth();
  for (const f of readdirSync(root)) rmSync(path.join(root, f), { force: true });
});

// ---------------------------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------------------------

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
    nowMillis: () => clock.nowMillis(),
    repoRoot: REPO,
  };
}
const last = (t: TestIo) => JSON.parse([...t.outputs].reverse().find((o) => o.startsWith("{")) ?? "{}") as Record<string, unknown>;
const evidence = (refName: string) => writeFileSync(path.join(root, `${refName}.bc-evidence`), "synthetic evidence");
const rootFiles = (suffix: string) => readdirSync(root).filter((f) => f.endsWith(suffix));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const journal = (name: string) => JSON.parse(readFileSync(path.join(root, name), "utf8")) as Record<string, any>;

const norm = (v: unknown): unknown =>
  v instanceof Timestamp ? { ts: v.toMillis() } : Array.isArray(v) ? v.map(norm) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, norm(x)])) : v;
async function snapshotEverything(): Promise<string> {
  const out: [string, unknown][] = [];
  async function walk(refs: DocumentReference[]): Promise<void> {
    for (const r of refs) {
      const snap = await r.get();
      if (snap.exists) out.push([r.path, { d: norm(snap.data()), u: snap.updateTime?.toMillis() }]);
      for (const sub of await r.listCollections()) await walk(await sub.listDocuments());
    }
  }
  for (const col of await db.listCollections()) await walk(await col.listDocuments());
  out.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify(out);
}

async function account(label: string, emailVerified = true): Promise<{ uid: string; email: string }> {
  const uid = uniqueUid(label);
  const email = `${uid}@example.com`;
  await adminAuth.createUser({ uid, email, emailVerified });
  return { uid, email };
}
/** An invited, redeemed and activated child (synthetic consent; SIGNED_FORM recorded for under-13s). */
async function activeChild(band: "CHILD_11_12" | "TEEN_13_17", deps = childDeps()) {
  const owner = await account("mom");
  const F = (await createFamily(verified(owner.uid), { apiVersion: V, opId: newOpId(), payload: { displayName: "Parks" } })).data.familyId;
  const email = `${uniqueUid("kid")}@example.com`;
  const inv = (await childrenInviteHandler(deps)(verified(owner.uid), { apiVersion: V, opId: newOpId(), familyId: F, familyEpoch: 1, childName: "Maya", email, ageGroup: band, guardianDeclaration: true })).data;
  let code = inv.code;
  if (code === null) {
    await recordConsentGrant({ db, clock, consent: SYNTHETIC }, inv.childRef, "SIGNED_FORM", `form-${randomUUID().slice(0, 8)}`);
    code = (await childrenIssueCodeHandler(deps)(verified(owner.uid), ref(inv.childRef))).data.code!;
  }
  await childrenRedeemHandler(deps)({ source: null }, { apiVersion: V, opId: newOpId(), code, email, password: testPassword() });
  const CHILD = (await adminAuth.getUserByEmail(email)).uid;
  await adminAuth.updateUser(CHILD, { emailVerified: true });
  await childrenActivateHandler(deps)(verified(CHILD), { apiVersion: V, opId: newOpId() });
  return { OWNER: owner.uid, ownerEmail: owner.email, F, email, childRef: inv.childRef, CHILD };
}

const policyWith = (category: ChildRetentionCategory, afterMs?: number) =>
  Object.fromEntries(CHILD_RETENTION_CATEGORIES.map((c) => [c, { ...CHILD_RETENTION_POLICY[c], ...(c === category ? { enabled: true, ...(afterMs !== undefined ? { afterMs } : {}) } : {}) }])) as unknown as ChildRetentionPolicy;

// =============================================================================================
// MR-RT-1: starvation-free, bounded, interruption-safe retention
// =============================================================================================

const PAGE = 3;
const AHEAD = 7; // more than two pages of permanently skipped documents ahead of the eligible one

/** Per category: AHEAD documents the scan selects but always skips, ordered before one eligible document. */
const FIXTURES: Readonly<Record<ChildRetentionCategory, { afterMs: number; seed: () => Promise<void>; acted: () => Promise<boolean> }>> = {
  expiredPendingConsents: {
    afterMs: 0,
    seed: async () => {
      for (let i = 0; i < AHEAD; i++) await db.doc(`consents/a${i}`).set({ state: "EXPIRED", expiresAt: ts(T0 - 10 * DAY + i) });
      await db.doc("consents/z0").set({ state: "PENDING_VERIFICATION", expiresAt: ts(T0 - DAY) });
    },
    acted: async () => (await db.doc("consents/z0").get()).get("state") === "EXPIRED",
  },
  deadSetupCodes: {
    afterMs: 7 * DAY,
    seed: async () => {
      for (let i = 0; i < AHEAD; i++) await db.doc(`childSetupCodes/a${i}`).set({ state: "CONSUMED", expiresAt: ts(T0 - 30 * DAY + i) });
      await db.doc("childSetupCodes/z0").set({ state: "DEAD", expiresAt: ts(T0 - 20 * DAY) });
    },
    acted: async () => !(await db.doc("childSetupCodes/z0").get()).exists,
  },
  consentSkeletons: {
    afterMs: 3 * 365 * DAY,
    seed: async () => {
      for (let i = 0; i < AHEAD; i++) await db.doc(`consents/a${i}`).set({ state: "GRANTED", childUid: "someone", createdAt: ts(T0 - 5 * 365 * DAY + i) });
      await db.doc("consents/z0").set({ state: "WITHDRAWN", childUid: null, createdAt: ts(T0 - 4 * 365 * DAY) });
    },
    acted: async () => !(await db.doc("consents/z0").get()).exists,
  },
  inertRegistrations: {
    afterMs: DAY,
    seed: async () => {
      for (let i = 0; i < AHEAD; i++) await db.doc(`users/a${i}`).set({ ageBand: "ADULT", attestedAt: ts(T0), registeringUntil: ts(T0 - 5 * DAY + i), schemaVersion: 1, unexpected: true });
      await db.doc("users/z0").set({ ageBand: "ADULT", attestedAt: ts(T0), registeringUntil: ts(T0 - 3 * DAY), schemaVersion: 1 });
    },
    acted: async () => !(await db.doc("users/z0").get()).exists,
  },
  unactivatedChildAccounts: {
    afterMs: 30 * DAY,
    seed: async () => {
      for (let i = 0; i < AHEAD; i++) await db.doc(`childSetupCodes/a${i}`).set({ state: "CONSUMED", purpose: "SETUP", childUid: `kid-a${i}`, consumedAt: ts(T0 - 60 * DAY + i) });
      await db.doc("childSetupCodes/z0").set({ state: "PENDING_VERIFICATION", purpose: "SETUP", childUid: "kid-z0", consumedAt: ts(T0 - 40 * DAY) });
      await db.doc("users/kid-z0").set({ ageBand: "TEEN_13_17" });
    },
    acted: async () => (await db.doc(`accountDeletions/${deletionRecordId("kid-z0")}`).get()).exists,
  },
  teensWithoutFamily: {
    afterMs: 30 * DAY,
    seed: async () => {
      for (let i = 0; i < AHEAD; i++) {
        await db.doc(`users/a${i}`).set({ ageBand: "TEEN_13_17" });
        await db.doc(`users/a${i}/memberships/f1`).set({ state: "ACTIVE" });
      }
      await db.doc("users/z0").set({ ageBand: "TEEN_13_17" });
      await db.doc("users/z0/memberships/f1").set({ state: "REVOKED", revokedAt: ts(T0 - 40 * DAY) });
    },
    acted: async () => (await db.doc(`accountDeletions/${deletionRecordId("z0")}`).get()).exists,
  },
  under13Cascade: {
    afterMs: 0,
    seed: async () => {
      for (let i = 0; i < AHEAD; i++) {
        await db.doc(`users/a${i}`).set({ ageBand: "CHILD_11_12" });
        await db.doc(`users/a${i}/memberships/f1`).set({ state: "ACTIVE" });
      }
      await db.doc("users/z0").set({ ageBand: "CHILD_11_12" });
      await db.doc("users/z0/memberships/f1").set({ state: "REVOKED", revokedAt: ts(T0 - DAY) });
    },
    acted: async () => (await db.doc(`accountDeletions/${deletionRecordId("z0")}`).get()).exists,
  },
};
const noAccount = { lookup: async () => null };

describe("MR-RT-1 starvation-free selection (all seven categories)", () => {
  for (const category of CHILD_RETENTION_CATEGORIES) {
    test(`${category}: the eligible document behind ${AHEAD} skipped ones is acted on within the bound; each tick reads one page`, async () => {
      const f = FIXTURES[category];
      await f.seed();
      const bound = Math.ceil((AHEAD + 1) / PAGE) + 1;
      let ticks = 0;
      while (!(await f.acted())) {
        assert.ok(ticks < bound, `${category}: acted on within ${bound} ticks (starvation-free)`);
        const r = await runChildRetention({ db, clock, auth: noAccount, limit: PAGE, policy: policyWith(category, f.afterMs) });
        assert.ok((r.categories[category]?.selected ?? 0) <= PAGE, `${category}: bounded to one page per tick`);
        ticks += 1;
      }
      assert.ok(ticks >= 2, `${category}: the eligible document was not on the first page (the old selection starved it)`);
    });
  }
  test("a full cycle ends with the cursor removed; the next cycle starts from the beginning", async () => {
    await FIXTURES.expiredPendingConsents.seed();
    const tick = () => runChildRetention({ db, clock, limit: PAGE, policy: policyWith("expiredPendingConsents", 0) });
    await tick();
    assert.equal((await db.doc(cursorPath("expiredPendingConsents")).get()).get("afterId"), "a2", "after a full page the cursor names its last document");
    await tick();
    await tick(); // a6, z0: short page
    assert.equal((await db.doc(cursorPath("expiredPendingConsents")).get()).exists, false, "cycle complete: cursor removed");
    await db.doc("consents/a0").set({ state: "PENDING_VERIFICATION", expiresAt: ts(T0 - 10 * DAY) });
    await tick();
    assert.equal((await db.doc("consents/a0").get()).get("state"), "EXPIRED", "the next cycle starts from the beginning");
  });
  test("production policy: no cursor is read or written", async () => {
    await FIXTURES.under13Cascade.seed();
    const before = await snapshotEverything();
    await runChildRetention({ db, clock, limit: PAGE });
    assert.equal(await snapshotEverything(), before, "nothing written");
  });
});

describe("MR-RT-1 interruption recovery", () => {
  test("a tick interrupted mid-page keeps its cursor; the page is judged again and nothing is applied twice", async () => {
    for (let i = 0; i < 5; i++) await db.doc(`consents/a${i}`).set({ state: "PENDING_VERIFICATION", expiresAt: ts(T0 - DAY + i) });
    let seen = 0;
    await assert.rejects(
      runChildRetention({
        db,
        clock,
        limit: PAGE,
        policy: policyWith("expiredPendingConsents", 0),
        afterJudge: async () => {
          seen += 1;
          if (seen === 2) throw new Error("interrupted");
        },
      }),
      /interrupted/,
    );
    assert.equal((await db.doc(cursorPath("expiredPendingConsents")).get()).exists, false, "the interrupted page did not move the cursor");
    const r2 = await runChildRetention({ db, clock, limit: PAGE, policy: policyWith("expiredPendingConsents", 0) });
    assert.deepEqual(r2.categories.expiredPendingConsents, { selected: 3, acted: 1, skipped: 2, failed: 0 }, "the two already expired are skipped, not applied again");
    const r3 = await runChildRetention({ db, clock, limit: PAGE, policy: policyWith("expiredPendingConsents", 0) });
    assert.deepEqual(r3.categories.expiredPendingConsents, { selected: 2, acted: 2, skipped: 0, failed: 0 });
    for (let i = 0; i < 5; i++) assert.equal((await db.doc(`consents/a${i}`).get()).get("state"), "EXPIRED");
  });
  test("a document that fails to judge does not hold the scan", async () => {
    await FIXTURES.teensWithoutFamily.seed();
    await db.doc("users/a0/memberships/f1").set({ state: "REVOKED", revokedAt: "not a timestamp" });
    let ticks = 0;
    while (!(await FIXTURES.teensWithoutFamily.acted())) {
      assert.ok(ticks < 4, "the eligible teen is still reached");
      await runChildRetention({ db, clock, limit: PAGE, policy: policyWith("teensWithoutFamily") });
      ticks += 1;
    }
  });
});

describe("MR-RT-1 cursor privacy (account deletion)", () => {
  test("a cursor naming a deleted account moves to the preceding document: position kept, no reference left (V5q)", async () => {
    await FIXTURES.teensWithoutFamily.seed();
    await runChildRetention({ db, clock, limit: PAGE, policy: policyWith("teensWithoutFamily") });
    assert.equal((await db.doc(cursorPath("teensWithoutFamily")).get()).get("afterId"), "a2");
    assert.ok((await remainingReferences(db, "a2")).includes(cursorPath("teensWithoutFamily")), "remainingReferences finds the cursor");
    await deleteAccountData(db, "a2", []);
    assert.equal((await db.doc(cursorPath("teensWithoutFamily")).get()).get("afterId"), "a1", "moved to the preceding document");
    assert.deepEqual(await remainingReferences(db, "a2"), [], "no reference to the deleted account remains");
    const r = await runChildRetention({ db, clock, limit: PAGE, policy: policyWith("teensWithoutFamily") });
    assert.equal(r.categories.teensWithoutFamily?.selected, PAGE);
    assert.equal((await db.doc(cursorPath("teensWithoutFamily")).get()).get("afterId"), "a5", "the scan continued from its position (a3 to a5)");
  });
  test("the cursor never names an account deleted while its page was judged", async () => {
    await FIXTURES.under13Cascade.seed();
    await runChildRetention({
      db,
      clock,
      limit: PAGE,
      policy: policyWith("under13Cascade"),
      afterQuery: async () => {
        await deleteAccountData(db, "a2", []);
      },
    });
    assert.equal((await db.doc(cursorPath("under13Cascade")).get()).get("afterId"), "a1", "the last page document that still exists");
  });
});

describe("adulthood requests with support leave the completion worker's selection (MR-RT-1)", () => {
  test("an objection clears completesAt; the worker never selects the request again", async () => {
    const deps = childDeps({ features: ALL_ON });
    const c = await activeChild("TEEN_13_17", deps);
    await accountRequestAdulthoodHandler(deps)(verified(c.CHILD), { apiVersion: V, opId: newOpId(), dateOfBirth: "2001-03-04" });
    await childrenObjectAdulthoodHandler(deps)(verified(c.OWNER), ref(c.childRef));
    assert.equal((await db.doc(`users/${c.CHILD}`).get()).get("adulthoodRequest.completesAt"), null, "the objection cleared completesAt");
    clock.advance(ADULTHOOD_WAITING_PERIOD_MS + DAY);
    assert.equal((await completeAdulthoodRequests({ db, clock, features: ALL_ON })).selected, 0, "not selected, so it cannot hold the worker's page");
  });
  test("D-S5-9: due requests the worker cannot complete leave its selection; the completable one behind them is reached within the bound", async () => {
    const deps = childDeps({ features: ALL_ON });
    const c = await activeChild("TEEN_13_17", deps);
    await accountRequestAdulthoodHandler(deps)(verified(c.CHILD), { apiVersion: V, opId: newOpId(), dateOfBirth: "2001-03-04" });
    // Ahead of it (earlier completesAt): a teen whose 5-year guard is not met, and an adult with a leftover request.
    await db.doc("users/a0").set({ ageBand: "TEEN_13_17", childGroupSetAt: ts(T0), adulthoodRequest: { state: "PENDING", completesAt: ts(T0 - DAY) } });
    await db.doc("users/a1").set({ ageBand: "ADULT", adulthoodRequest: { state: "PENDING", completesAt: ts(T0 - DAY + 1) } });
    clock.advance(ADULTHOOD_WAITING_PERIOD_MS + DAY);
    for (let tick = 0; tick < 3; tick++) await completeAdulthoodRequests({ db, clock, features: ALL_ON }, 1);
    assert.equal((await db.doc(`users/${c.CHILD}`).get()).get("ageBand"), "ADULT", "the completable request is reached within 3 ticks of one");
    const a0 = (await db.doc("users/a0").get()).get("adulthoodRequest") as Record<string, unknown>;
    assert.deepEqual([a0["state"], a0["completesAt"], a0["reason"]], ["SUPPORT_REVIEW", null, "NOT_COMPLETABLE"], "the guard-blocked teen goes to support review");
    assert.equal((await db.doc("users/a1").get()).get("adulthoodRequest"), undefined, "the leftover request on an adult is removed");
  });
});

// =============================================================================================
// T-1 record-consent
// =============================================================================================

async function pendingConsent(): Promise<string> {
  const owner = await account("mom");
  const F = (await createFamily(verified(owner.uid), { apiVersion: V, opId: newOpId(), payload: { displayName: "Parks" } })).data.familyId;
  const inv = (await childrenInviteHandler(childDeps())(verified(owner.uid), { apiVersion: V, opId: newOpId(), familyId: F, familyEpoch: 1, childName: "Maya", email: "maya@example.com", ageGroup: "CHILD_11_12", guardianDeclaration: true })).data;
  assert.equal(inv.code, null, "SIGNED_FORM: pending");
  return inv.childRef;
}
const recordConsent = async (consentRef: string, evidenceRef: string, seams: ChildOpsSeams = { clock, consent: SYNTHETIC }, method = "SIGNED_FORM", project = PROJECT) => {
  const t = io([]);
  const code = await runRecordConsent(["--project", project, "--consent", consentRef, "--method", method, "--evidence", evidenceRef], t, seams);
  return { code, out: last(t), t };
};

describe("T-1 record-consent", () => {
  test("production (no seams): METHOD_NOT_ENABLED before any SDK call; nothing written, no receipt", async () => {
    const consentRef = await pendingConsent();
    evidence("form-0001-abc");
    const before = await snapshotEverything();
    const r = await recordConsent(consentRef, "form-0001-abc", {});
    assert.deepEqual([r.code, r.out["result"], r.out["remoteWrites"]], [2, "METHOD_NOT_ENABLED", "NONE"]);
    assert.equal(await snapshotEverything(), before, "nothing written");
    assert.deepEqual(rootFiles(".bc-childops.json"), [], "no receipt");
  });
  test("an immediate method or an unknown project is refused; a missing evidence file refuses with nothing written", async () => {
    const consentRef = await pendingConsent();
    assert.equal((await recordConsent(consentRef, "form-0002-abc", undefined, "GUARDIAN_DECLARATION")).out["result"], "METHOD_NOT_ENABLED");
    assert.equal((await recordConsent(consentRef, "form-0002-abc", undefined, "SIGNED_FORM", "newbaileyscart-other")).out["result"], "PROJECT_REFUSED");
    const before = await snapshotEverything();
    const r = await recordConsent(consentRef, "form-0002-abc");
    assert.deepEqual([r.code, r.out["result"], r.out["remoteWrites"]], [2, "EVIDENCE_MISSING", "NONE"]);
    assert.equal(await snapshotEverything(), before);
    const t = io([]);
    assert.equal(await runRecordConsent(["--project", PROJECT, "--consent", consentRef, "--method", "SIGNED_FORM", "--evidence", "x", "--email", "a@b.c"], t, { clock, consent: SYNTHETIC }), 2);
    assert.equal(last(t)["result"], "EMAIL_ARG_REFUSED");
  });
  test("with the method enabled (synthetic) and the evidence stored: GRANTED, journal resolved by readback; a rerun is ALREADY_GRANTED with no remote write", async () => {
    const consentRef = await pendingConsent();
    evidence("form-0003-abc");
    const r = await recordConsent(consentRef, "form-0003-abc");
    assert.deepEqual([r.code, r.out["result"], r.out["remoteWrites"], r.out["readback"]], [0, "GRANTED", "OCCURRED", "CONFIRMED"]);
    const consent = await db.doc(`consents/${consentRef}`).get();
    const op = journal(String(r.out["operation"]));
    assert.deepEqual([consent.get("state"), consent.get("evidenceRef"), consent.get("operationId")], ["GRANTED", "form-0003-abc", op["operationId"]]);
    assert.deepEqual([op["subject"], op["evidenceRef"], op["resolution"]?.["outcome"], op["resolution"]?.["remoteWrites"], op["resolution"]?.["readback"]], [consentRef, "form-0003-abc", "GRANTED", "OCCURRED", "CONFIRMED"]);
    assert.deepEqual(rootFiles(".childops.lock"), [], "the subject lock is released");
    const again = await recordConsent(consentRef, "form-0003-abc");
    assert.deepEqual([again.code, again.out["result"], again.out["remoteWrites"]], [0, "ALREADY_GRANTED", "NONE"]);
  });
});

// =============================================================================================
// T-2 child-export
// =============================================================================================

const exportRun = async (answers: string[], requestRef: string, evidenceRef: string, seams: ChildOpsSeams = { clock, features: ALL_ON }) => {
  const t = io(answers);
  const code = await runChildExport(["--project", PROJECT, "--request", requestRef, "--evidence", evidenceRef, "--out", root], t, seams);
  return { code, out: last(t), t };
};
/** The guardian's own in-app request (verified, recent sign-in), as children.requestSupportExport makes it. */
const requestExport = async (c: { OWNER: string; childRef: string }, deps = childDeps({ features: ALL_ON })) =>
  (await childrenRequestSupportExportHandler(deps)(verified(c.OWNER), ref(c.childRef))).data.requestRef;

describe("T-2 child-export", () => {
  test("production (PARENTAL_EXPORT_SUPPORT_ENABLED off): FEATURE_DISABLED, no prompt, no file", async () => {
    assert.equal(PRODUCTION_CHILD_FEATURES.parentalExportSupport, false);
    const c = await activeChild("TEEN_13_17");
    evidence("request-0001");
    const r = await exportRun([c.ownerEmail, c.email], "AAAAAAAAAAAAAAAAAAAA", "request-0001", {});
    assert.deepEqual([r.code, r.out["result"]], [2, "FEATURE_DISABLED"]);
    assert.deepEqual(rootFiles(".bc-child-export.json"), []);
  });
  test("the guardian's request is answered with exactly the in-app export, in a protected file; the output names no one", async () => {
    const deps = childDeps({ features: ALL_ON });
    const c = await activeChild("TEEN_13_17", deps);
    evidence("request-0002");
    const requestRef = await requestExport(c, deps);
    const r = await exportRun([c.ownerEmail, c.email], requestRef, "request-0002");
    assert.deepEqual([r.code, r.out["result"]], [0, "EXPORTED"]);
    const file = JSON.parse(readFileSync(path.join(root, String(r.out["exportFile"])), "utf8")) as { export: { records: unknown[] }; requestRef: string; evidenceRef: string };
    const inApp = (await childrenExportHandler(deps)(verified(c.OWNER), ref(c.childRef))).data;
    assert.deepEqual(file.export.records, JSON.parse(JSON.stringify(inApp.records)), "same records as children.export");
    assert.deepEqual([file.requestRef, file.evidenceRef], [requestRef, "request-0002"]);
    assert.equal((await exportRun([c.ownerEmail, c.email], requestRef, "request-0002")).out["result"], "REQUEST_ALREADY_FULFILLED", "one export per request");
    assert.equal(rootFiles(".bc-child-export.json").length, 1);
    const printed = r.t.outputs.join("\n");
    for (const s of [c.email, c.ownerEmail, c.CHILD, c.OWNER]) assert.ok(!printed.includes(s), "the output names no one");
  });
  test("refused for anyone who is not the child's guardian, an unverified guardian, a missing request or an email on argv; no file", async () => {
    const c = await activeChild("TEEN_13_17", childDeps({ features: ALL_ON }));
    evidence("request-0003");
    const requestRef = await requestExport(c);
    const stranger = await account("other");
    assert.deepEqual([(await exportRun([stranger.email, c.email], requestRef, "request-0003")).out["result"]], ["REQUEST_NOT_FOUND"], "the reference alone authorizes nothing (D-S5-6)");
    const unverified = await account("unv", false);
    assert.equal((await exportRun([unverified.email, c.email], requestRef, "request-0003")).out["result"], "GUARDIAN_NOT_VERIFIED");
    assert.equal((await exportRun([c.ownerEmail, c.email], requestRef, "request-none")).out["result"], "EVIDENCE_MISSING", "the guardian's message is stored first");
    assert.equal((await exportRun([c.email, c.email], requestRef, "request-0003")).out["result"], "SAME_ACCOUNT");
    const t = io([]);
    assert.equal(await runChildExport(["--project", PROJECT, "--request", requestRef, "--evidence", "request-0003", "--out", root, "--email", c.ownerEmail], t, { clock, features: ALL_ON }), 2);
    assert.equal(last(t)["result"], "EMAIL_ARG_REFUSED");
    assert.deepEqual(rootFiles(".bc-child-export.json"), []);
  });
});

// =============================================================================================
// T-3 adulthood-support
// =============================================================================================

async function inReview() {
  const deps = childDeps({ features: ALL_ON });
  const c = await activeChild("TEEN_13_17", deps);
  await accountRequestAdulthoodHandler(deps)(verified(c.CHILD), { apiVersion: V, opId: newOpId(), dateOfBirth: "2001-03-04" });
  await childrenObjectAdulthoodHandler(deps)(verified(c.OWNER), ref(c.childRef));
  return c;
}
const support = async (args: string[], answers: string[] = [], seams: ChildOpsSeams = { clock, features: ALL_ON }, runner = runAdulthoodSupport) => {
  const t = io(answers);
  const code = await runner(args, t, seams);
  return { code, out: last(t), t };
};

describe("T-3 adulthood-support", () => {
  test("production (ADULTHOOD_SELF_RELEASE_ENABLED off): list and resolve refuse with FEATURE_DISABLED; nothing written", async () => {
    const c = await inReview();
    evidence("verify-0001");
    const before = await snapshotEverything();
    assert.equal((await support(["list", "--project", PROJECT], [], {})).out["result"], "FEATURE_DISABLED");
    const r = await support(["resolve", "--project", PROJECT, "--decision", "RELEASE", "--evidence", "verify-0001"], [c.email, c.email], {});
    assert.deepEqual([r.code, r.out["result"], r.out["remoteWrites"]], [2, "FEATURE_DISABLED", "NONE"]);
    assert.equal(await snapshotEverything(), before);
  });
  test("list: counts and hashed references only", async () => {
    const c = await inReview();
    const r = await support(["list", "--project", PROJECT]);
    assert.deepEqual([r.code, r.out["result"], r.out["count"]], [0, "LISTED", 1]);
    assert.equal((r.out["requests"] as { ref: string }[])[0]?.ref, deletionRecordId(c.CHILD));
    assert.ok(!r.t.outputs.join("\n").includes(c.CHILD) && !r.t.outputs.join("\n").includes(c.email), "no uid or email");
  });
  test("RELEASE needs the operator's verification record: without it nothing changes; with it SUPPORT_REVIEWED and the reference recorded", async () => {
    const c = await inReview();
    const before = await snapshotEverything();
    const missing = await support(["resolve", "--project", PROJECT, "--decision", "RELEASE", "--evidence", "verify-0002"], [c.email, c.email]);
    assert.deepEqual([missing.code, missing.out["result"], missing.out["remoteWrites"]], [2, "EVIDENCE_MISSING", "NONE"]);
    const mismatch = await support(["resolve", "--project", PROJECT, "--decision", "RELEASE", "--evidence", "verify-0002"], [c.email, "other@example.com"]);
    assert.equal(mismatch.out["result"], "EVIDENCE_MISSING", "evidence is checked before any prompt");
    evidence("verify-0002");
    assert.equal((await support(["resolve", "--project", PROJECT, "--decision", "RELEASE", "--evidence", "verify-0002"], [c.email, "other@example.com"])).out["result"], "EMAIL_CONFIRMATION_MISMATCH");
    assert.equal(await snapshotEverything(), before, "nothing written by the refusals");
    const r = await support(["resolve", "--project", PROJECT, "--decision", "RELEASE", "--evidence", "verify-0002"], [c.email, c.email]);
    assert.deepEqual([r.code, r.out["result"], r.out["remoteWrites"], r.out["subject"]], [0, "RELEASED", "OCCURRED", deletionRecordId(c.CHILD)]);
    const user = (await db.doc(`users/${c.CHILD}`).get()).data()!;
    assert.deepEqual([user["ageBand"], user["adulthoodBasis"], user["adulthoodEvidenceRef"]], ["ADULT", "SUPPORT_REVIEWED", "verify-0002"]);
    assert.equal(rootFiles(".bc-childops.json").length, 1, "one operation journal");
    assert.equal(user["adulthoodOperationId"], journal(String(r.out["operation"]))["operationId"], "the decision carries the journal id");
    const again = await support(["resolve", "--project", PROJECT, "--decision", "RELEASE", "--evidence", "verify-0002"], [c.email, c.email]);
    assert.deepEqual([again.code, again.out["result"], again.out["remoteWrites"]], [3, "NOT_IN_REVIEW", "NONE"]);
  });
  test("DECLINE clears the request and keeps the account a teen", async () => {
    const c = await inReview();
    evidence("verify-0003");
    const r = await support(["resolve", "--project", PROJECT, "--decision", "DECLINE", "--evidence", "verify-0003"], [c.email, c.email]);
    assert.deepEqual([r.code, r.out["result"]], [0, "DECLINED"]);
    const user = (await db.doc(`users/${c.CHILD}`).get()).data()!;
    assert.deepEqual([user["ageBand"], user["adulthoodRequest"]], ["TEEN_13_17", undefined]);
  });
});

// =============================================================================================
// CM-S5-01: durable operator audit trail (intent before the write, readback, reconcile)
// =============================================================================================

describe("CM-S5-01 operation journal", () => {
  test("the intent and the subject lock exist before the remote write, and the write carries the operation id", async () => {
    const consentRef = await pendingConsent();
    evidence("form-0101-abc");
    let seen: { journal: Record<string, unknown>; locked: boolean; remote: unknown } | null = null;
    const seams: ChildOpsSeams = {
      clock,
      consent: SYNTHETIC,
      afterRemote: () => {
        const [name] = rootFiles(".bc-childops.json");
        seen = { journal: journal(name!), locked: rootFiles(".childops.lock").length === 1, remote: null };
      },
    };
    const r = await recordConsent(consentRef, "form-0101-abc", seams);
    assert.ok(seen, "the seam ran");
    const s0 = seen as unknown as { journal: Record<string, unknown>; locked: boolean };
    assert.equal((await db.doc(`consents/${consentRef}`).get()).get("operationId"), s0.journal["operationId"], "the write carries the operation id");
    assert.deepEqual([s0.journal["resolution"], s0.locked, typeof s0.journal["intentAt"]], [null, true, "string"], "intent persisted and lock held when the write landed");
    assert.equal(r.out["result"], "GRANTED");
  });
  test("interrupted after the write: intent and lock stay, a rerun is refused with nothing written, reconcile resolves OCCURRED by readback; later reconciles only append", async () => {
    const consentRef = await pendingConsent();
    evidence("form-0102-abc");
    const crash: ChildOpsSeams = {
      clock,
      consent: SYNTHETIC,
      afterRemote: () => {
        throw new Error("simulated interruption");
      },
    };
    const r = await recordConsent(consentRef, "form-0102-abc", crash);
    assert.deepEqual([r.code, r.out["result"], r.out["remoteWrites"], r.out["reconcile"]], [8, "RESOLUTION_NOT_PERSISTED", "UNKNOWN", "REQUIRED"]);
    const name = String(r.out["operation"]);
    assert.equal(journal(name)["resolution"], null, "the intent is kept");
    assert.equal(rootFiles(".childops.lock").length, 1, "the lock is kept");
    const before = await snapshotEverything();
    const rerun = await recordConsent(consentRef, "form-0102-abc");
    assert.deepEqual([rerun.code, rerun.out["result"], rerun.out["remoteWrites"]], [2, "SUBJECT_BUSY", "NONE"], "a rerun on a busy subject is refused");
    assert.equal(await snapshotEverything(), before, "the refused rerun wrote nothing");
    assert.equal(rootFiles(".bc-childops.json").length, 1, "and left no journal");
    const t = io([]);
    assert.equal(await runRecordConsent(["reconcile", "--project", PROJECT, "--operation", path.join(root, name)], t, { clock }), 0);
    assert.deepEqual([last(t)["result"], last(t)["readback"], last(t)["outcome"], last(t)["resolved"]], ["RECONCILED", "CONFIRMED", "GRANTED", "NOW"]);
    const op = journal(name);
    assert.deepEqual([op["resolution"]["by"], op["resolution"]["outcome"], op["resolution"]["remoteWrites"], op["observations"].length], ["RECONCILE", "GRANTED", "OCCURRED", 0]);
    assert.deepEqual(rootFiles(".childops.lock"), [], "the lock is released by the reconcile");
    clock.advance(1000); // a later reconcile: any rewrite of the resolution would differ from the original
    const t2 = io([]);
    await runRecordConsent(["reconcile", "--project", PROJECT, "--operation", path.join(root, name)], t2, { clock });
    assert.equal(last(t2)["resolved"], "EARLIER", "a resolved journal only gains observations");
    const op2 = journal(name);
    assert.deepEqual([JSON.stringify(op2["resolution"]), op2["observations"].length], [JSON.stringify(op["resolution"]), 1], "the resolution is never rewritten");
    assert.deepEqual([(await recordConsent(consentRef, "form-0102-abc")).out["result"]], ["ALREADY_GRANTED"], "after the reconcile a rerun does nothing twice");
  });
  test("a write that is not in Firestore on readback is never reported as OCCURRED; the journal stays unresolved and the subject locked (CM-S5-03)", async () => {
    const consentRef = await pendingConsent();
    evidence("form-0103-abc");
    const undo: ChildOpsSeams = {
      clock,
      consent: SYNTHETIC,
      afterRemote: async () => {
        await db.doc(`consents/${consentRef}`).update({ operationId: "someone-else" });
      },
    };
    const r = await recordConsent(consentRef, "form-0103-abc", undo);
    const name = String(r.out["operation"]);
    const op = journal(name);
    assert.equal(op["resolution"], null, "CM-S5-03: an inconclusive run leaves the journal unresolved");
    assert.deepEqual([r.code, r.out["result"], r.out["remoteWrites"], r.out["readback"], r.out["reconcile"]], [3, "READBACK_MISMATCH", "NOT_OBSERVED", "NOT_OBSERVED", "REQUIRED"], "a write not shown by the readback is never OCCURRED");
    assert.deepEqual(op["observations"].map((o: Record<string, unknown>) => [o["by"], o["outcome"], o["readback"]]), [["RUN", "READBACK_MISMATCH", "NOT_OBSERVED"]], "the run's observation is recorded");
    assert.equal(rootFiles(".childops.lock").length, 1, "CM-S5-03: the subject lock is held after an inconclusive run");
    const before = await snapshotEverything();
    const rerun = await recordConsent(consentRef, "form-0103-abc");
    assert.deepEqual([rerun.code, rerun.out["result"]], [2, "SUBJECT_BUSY"], "no further remote write on the subject");
    clock.advance(SETTLE_MS);
    const rec = await support(["reconcile", "--project", PROJECT, "--operation", path.join(root, name)], [], { clock }, runRecordConsent);
    assert.deepEqual([rec.code, rec.out["result"], rec.out["reason"], rec.out["lock"]], [3, "UNRESOLVED", "SUBJECT_CHANGED", "HELD"], "a changed subject is never taken as absence, even after the settle period");
    assert.equal(await snapshotEverything(), before, "the refused rerun and the reconcile wrote nothing to Firestore");
    const op2 = journal(name);
    assert.deepEqual([op2["operationId"], op2["intentAt"], op2["resolution"], op2["observations"].length], [op["operationId"], op["intentAt"], null, 2], "identity and evidence kept; the reconcile only appended");
    assert.equal(rootFiles(".childops.lock").length, 1, "the lock is still held");
  });
  test("a write that did not land is resolved NONE only by a reconcile after the settle period of SERVER time, with the subject still in its pre-write state (CM-S5-03, CM-WPA-OPS-01)", async () => {
    const consentRef = await pendingConsent();
    evidence("form-0105-abc");
    const revert: ChildOpsSeams = {
      clock,
      consent: SYNTHETIC,
      afterRemote: async () => {
        // The subject as it would be had the write not committed.
        await db.doc(`consents/${consentRef}`).update({ state: "PENDING_VERIFICATION", operationId: null, grantedAt: null, evidenceRef: null, expiresAt: ts(T0 + DAY) });
      },
    };
    const r = await recordConsent(consentRef, "form-0105-abc", revert);
    assert.deepEqual([r.code, r.out["result"], r.out["reconcile"]], [3, "READBACK_MISMATCH", "REQUIRED"]);
    const name = String(r.out["operation"]);
    const runObs = journal(name)["observations"][0];
    assert.deepEqual([runObs["by"], runObs["concluded"], runObs["writeQueued"], typeof runObs["serverTime"]], ["RUN", true, true, "string"], "the run durably records that its call concluded, and the server time");
    const SETTLE = 1500;
    const reconcile = (seams: ChildOpsSeams) => support(["reconcile", "--project", PROJECT, "--operation", path.join(root, name)], [], seams, runRecordConsent);
    clock.advance(30 * DAY); // OPS-01: a forward jump of the operator's clock settles nothing
    const jumped = await reconcile({ clock });
    assert.deepEqual([jumped.code, jumped.out["result"], jumped.out["reason"], rootFiles(".childops.lock").length], [3, "UNRESOLVED", "NOT_SETTLED", 1], "settlement is measured in server time, never the operator's clock");
    const early = await reconcile({ clock, settleMs: SETTLE });
    assert.deepEqual([early.code, early.out["result"], early.out["reason"], rootFiles(".childops.lock").length], [3, "UNRESOLVED", "NOT_SETTLED", 1], "CM-S5-03: absence before the settle period is not conclusive; the lock stays");
    await new Promise((res) => setTimeout(res, SETTLE + 200));
    const late = await reconcile({ clock, settleMs: SETTLE });
    assert.deepEqual([late.code, late.out["result"], late.out["outcome"], late.out["remoteWrites"], late.out["resolved"]], [0, "RECONCILED", "NOT_APPLIED", "NONE", "NOW"], "settled absence resolves NONE");
    const op = journal(name);
    assert.deepEqual([op["resolution"]["remoteWrites"], op["resolution"]["basis"], op["observations"].length], ["NONE", "SETTLED_ABSENCE", 3], "resolution appended after the run's and the two early reconciles' observations");
    assert.deepEqual(rootFiles(".childops.lock"), [], "the lock is released once NONE is established");
    clock.millis = T0;
    assert.equal((await recordConsent(consentRef, "form-0105-abc")).out["result"], "GRANTED", "the subject can be acted on again");
  });
  test("T-3 interrupted after the decision: reconcile resolves RELEASED by readback", async () => {
    const c = await inReview();
    evidence("verify-0101");
    const r = await support(["resolve", "--project", PROJECT, "--decision", "RELEASE", "--evidence", "verify-0101"], [c.email, c.email], {
      clock,
      features: ALL_ON,
      afterRemote: () => {
        throw new Error("simulated interruption");
      },
    });
    assert.deepEqual([r.code, r.out["result"]], [8, "RESOLUTION_NOT_PERSISTED"]);
    const again = await support(["resolve", "--project", PROJECT, "--decision", "RELEASE", "--evidence", "verify-0101"], [c.email, c.email]);
    assert.equal(again.out["result"], "SUBJECT_BUSY");
    const rec = await support(["reconcile", "--project", PROJECT, "--operation", path.join(root, String(r.out["operation"]))]);
    assert.deepEqual([rec.code, rec.out["result"], rec.out["readback"], rec.out["outcome"]], [0, "RECONCILED", "CONFIRMED", "RELEASED"], "reconcile resolves the T-3 decision by readback");
    assert.ok(!rec.t.outputs.join("\n").includes(c.CHILD) && !rec.t.outputs.join("\n").includes(c.email), "no uid or email printed");
  });
  test("T-3: a decision not shown by the readback keeps the subject locked; reconcile never takes a changed account as absence (CM-S5-03)", async () => {
    const c = await inReview();
    evidence("verify-0102");
    const r = await support(["resolve", "--project", PROJECT, "--decision", "RELEASE", "--evidence", "verify-0102"], [c.email, c.email], {
      clock,
      features: ALL_ON,
      afterRemote: async () => {
        await db.doc(`users/${c.CHILD}`).update({ adulthoodOperationId: "someone-else" });
      },
    });
    assert.deepEqual([r.code, r.out["result"], r.out["remoteWrites"], r.out["reconcile"]], [3, "READBACK_MISMATCH", "NOT_OBSERVED", "REQUIRED"]);
    assert.equal(journal(String(r.out["operation"]))["resolution"], null, "CM-S5-03: T-3 journal stays unresolved");
    const again = await support(["resolve", "--project", PROJECT, "--decision", "DECLINE", "--evidence", "verify-0102"], [c.email, c.email], { clock, features: ALL_ON });
    assert.equal(again.out["result"], "SUBJECT_BUSY", "CM-S5-03: no further decision on the account");
    clock.advance(SETTLE_MS);
    const rec = await support(["reconcile", "--project", PROJECT, "--operation", path.join(root, String(r.out["operation"]))], [], { clock });
    assert.deepEqual([rec.code, rec.out["result"], rec.out["reason"]], [3, "UNRESOLVED", "SUBJECT_CHANGED"], "CM-S5-03: a changed account is never taken as absence");
  });
  test("reconcile refuses a changed journal, another tool's journal or a file outside the root", async () => {
    const consentRef = await pendingConsent();
    evidence("form-0104-abc");
    const r = await recordConsent(consentRef, "form-0104-abc");
    const name = String(r.out["operation"]);
    const t = io([]);
    await runAdulthoodSupport(["reconcile", "--project", PROJECT, "--operation", path.join(root, name)], t, { clock });
    assert.equal(last(t)["result"], "OPERATION_INVALID", "another tool's journal");
    const p = path.join(root, name);
    writeFileSync(p, readFileSync(p, "utf8").replace('"RECORD"', '"OTHER"'));
    const t2 = io([]);
    await runRecordConsent(["reconcile", "--project", PROJECT, "--operation", p], t2, { clock });
    assert.equal(last(t2)["result"], "OPERATION_INVALID", "checksum");
    const t3 = io([]);
    await runRecordConsent(["reconcile", "--project", PROJECT, "--operation", path.join(tmpdir(), name)], t3, { clock });
    assert.equal(last(t3)["result"], "OPERATION_INVALID", "outside the root");
  });
});

// =============================================================================================
// CM-S5-02: guardian identity, authority and request binding for T-2
// =============================================================================================

describe("CM-S5-02 support export request", () => {
  test("children.requestSupportExport: refused while the switch is off (nothing written), without a recent sign-in, or for someone else's child", async () => {
    const deps = childDeps({ features: ALL_ON });
    const c = await activeChild("TEEN_13_17", deps);
    const before = await snapshotEverything();
    await assert.rejects(childrenRequestSupportExportHandler(childDeps())(verified(c.OWNER), ref(c.childRef)), { code: "SUPPORT_EXPORT_UNAVAILABLE" }, "refused while the switch is off");
    await assert.rejects(childrenRequestSupportExportHandler(childDeps())(verified(c.OWNER), { nonsense: true }), { code: "SUPPORT_EXPORT_UNAVAILABLE" }, "flag before parsing");
    await assert.rejects(childrenRequestSupportExportHandler(deps)({ uid: c.OWNER, emailVerified: true, authTimeSeconds: Math.floor(clock.nowMillis() / 1000) - 600 }, ref(c.childRef)), { code: "RECENT_SIGN_IN_REQUIRED" }, "recent sign-in required");
    await assert.rejects(childrenRequestSupportExportHandler(deps)({ uid: c.OWNER, emailVerified: true }, ref(c.childRef)), { code: "RECENT_SIGN_IN_REQUIRED" });
    const stranger = await account("other");
    await assert.rejects(childrenRequestSupportExportHandler(deps)(verified(stranger.uid), ref(c.childRef)), { code: "CHILD_NOT_FOUND" }, "only the child's guardian can request");
    assert.equal(await snapshotEverything(), before, "nothing written by the refusals");
    const requestRef = await requestExport(c, deps);
    const stored = (await db.doc(`users/${c.OWNER}`).get()).get("supportExportRequest") as Record<string, unknown>;
    assert.deepEqual([stored["requestRef"], stored["childRef"], stored["childUid"]], [requestRef, c.childRef, c.CHILD], "bound to this guardian and this child");
  });
  test("the tool requires the guardian's current, unexpired request for this child, and current guardian authority", async () => {
    const deps = childDeps({ features: ALL_ON });
    const c = await activeChild("TEEN_13_17", deps);
    evidence("request-0101");
    assert.equal((await exportRun([c.ownerEmail, c.email], "BBBBBBBBBBBBBBBBBBBB", "request-0101")).out["result"], "REQUEST_NOT_FOUND", "no request made");
    const first = await requestExport(c, deps);
    const second = await requestExport(c, deps);
    assert.equal((await exportRun([c.ownerEmail, c.email], first, "request-0101")).out["result"], "REQUEST_NOT_FOUND", "a replaced request is no longer valid");
    await db.doc(`users/${c.OWNER}`).update({ "supportExportRequest.childRef": "CCCCCCCCCCCCCCCCCCCC" });
    assert.equal((await exportRun([c.ownerEmail, c.email], second, "request-0101")).out["result"], "REQUEST_MISMATCH", "the request names another child");
    const otherChild = await requestExport(c, deps);
    await db.doc(`users/${c.OWNER}`).update({ "supportExportRequest.childUid": "another-child" });
    assert.equal((await exportRun([c.ownerEmail, c.email], otherChild, "request-0101")).out["result"], "REQUEST_MISMATCH", "the request names another child account");
    const third = await requestExport(c, deps);
    clock.millis = T0 + SUPPORT_REQUEST_TTL_MS;
    assert.equal((await exportRun([c.ownerEmail, c.email], third, "request-0101")).out["result"], "REQUEST_EXPIRED", "an expired request is refused");
    clock.millis = T0;
    const fourth = await requestExport(c, deps);
    await db.doc(`users/${c.CHILD}`).update({ guardianUid: "someone-else" });
    assert.equal((await exportRun([c.ownerEmail, c.email], fourth, "request-0101")).out["result"], "NOT_GUARDIAN_OF_CHILD", "authority checked again at export");
    assert.deepEqual(rootFiles(".bc-child-export.json"), [], "no file for any refusal");
    assert.ok(!existsSync(path.join(root, `${fourth}.bc-export-request.lock`)), "a refused request is not spent");
  });
});

// =============================================================================================
// CM-S5-04: deleting the child or the guardian ends the support export request
// =============================================================================================

describe("CM-S5-04 support export request and account deletion", () => {
  test("deleting the child removes the guardian's request (remainingReferences, V5r); the request can no longer be fulfilled", async () => {
    const deps = childDeps({ features: ALL_ON });
    const c = await activeChild("TEEN_13_17", deps);
    evidence("request-0201");
    const requestRef = await requestExport(c, deps);
    assert.ok((await remainingReferences(db, c.CHILD)).includes(`users/${c.OWNER}`), "remainingReferences finds the request naming the child");
    await deleteAccountData(db, c.CHILD, [c.F]);
    const guardian = await db.doc(`users/${c.OWNER}`).get();
    assert.ok(guardian.exists, "the guardian's account stays");
    assert.equal(guardian.get("supportExportRequest"), undefined, "CM-S5-04: the request for the deleted child is removed");
    assert.ok(!(await remainingReferences(db, c.CHILD)).includes(`users/${c.OWNER}`), "no request names the deleted child");
    // The child's Auth account still exists here (Firestore cleanup only), so the request check itself refuses.
    assert.equal((await exportRun([c.ownerEmail, c.email], requestRef, "request-0201")).out["result"], "REQUEST_NOT_FOUND", "CM-S5-04: not fulfillable after the child's deletion");
    assert.deepEqual(rootFiles(".bc-child-export.json"), [], "no export file");
  });
  test("deleting the guardian removes the request with the guardian's account; the request can no longer be fulfilled", async () => {
    const deps = childDeps({ features: ALL_ON });
    const c = await activeChild("TEEN_13_17", deps);
    evidence("request-0202");
    const requestRef = await requestExport(c, deps);
    await deleteAccountData(db, c.OWNER, [c.F]);
    assert.ok(!(await db.doc(`users/${c.OWNER}`).get()).exists, "the guardian's users document, with its request, is gone");
    assert.equal((await exportRun([c.ownerEmail, c.email], requestRef, "request-0202")).out["result"], "REQUEST_NOT_FOUND", "CM-S5-04: not fulfillable after the guardian's deletion");
    assert.deepEqual(rootFiles(".bc-child-export.json"), [], "no export file");
  });
});

// =============================================================================================
// CM-WPA-OPS-01: conclusive outcomes only (server time, conclusion evidence, journal mutex, markers)
// =============================================================================================

/** A promise the test opens: models a run suspended (or still running) at a chosen point. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open = () => undefined as void;
  const wait = new Promise<void>((r) => {
    open = r;
  });
  return { wait, open };
}
const until = async (cond: () => boolean) => {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(cond(), "condition reached");
};
const reconcileT1 = (name: string, seams: ChildOpsSeams = { clock }) => support(["reconcile", "--project", PROJECT, "--operation", path.join(root, name)], [], seams, runRecordConsent);
const revertConsent = (consentRef: string) => db.doc(`consents/${consentRef}`).update({ state: "PENDING_VERIFICATION", operationId: null, grantedAt: null, evidenceRef: null, expiresAt: ts(T0 + DAY) });

describe("CM-WPA-OPS-01 conclusive outcomes", () => {
  test("a suspended run (write call not concluded): a concurrent reconcile never reaches NONE, whatever the clocks; the run later resolves by readback", async () => {
    const consentRef = await pendingConsent();
    evidence("form-0201-abc");
    const g = gate();
    const running = recordConsent(consentRef, "form-0201-abc", { clock, consent: SYNTHETIC, beforeRemote: () => g.wait });
    await until(() => rootFiles(".bc-childops.json").length === 1);
    const name = rootFiles(".bc-childops.json")[0]!;
    const before = await snapshotEverything();
    clock.advance(30 * DAY);
    const rec = await reconcileT1(name, { clock, settleMs: 0 });
    assert.deepEqual([rec.code, rec.out["result"], rec.out["reason"], rec.out["lock"]], [3, "UNRESOLVED", "NO_CONCLUSION_EVIDENCE", "HELD"], "no NONE while the write call has not concluded");
    assert.equal(await snapshotEverything(), before, "reconcile is read-only in Firestore");
    clock.millis = T0;
    g.open();
    const r = await running;
    assert.deepEqual([r.code, r.out["result"], r.out["remoteWrites"], r.out["resolvedBy"]], [0, "GRANTED", "OCCURRED", "RUN"], "the resumed run's write landed and is resolved OCCURRED");
    const op = journal(name);
    assert.deepEqual([op["resolution"]["basis"], op["observations"].map((o: Record<string, unknown>) => o["by"])], ["READBACK", ["RECONCILE"]], "the reconcile's observation is kept");
  });
  test("an interrupted run (no durable conclusion record): reconcile never reaches NONE, even after the settle period; the lock stays (Alternative A)", async () => {
    const consentRef = await pendingConsent();
    evidence("form-0202-abc");
    const r = await recordConsent(consentRef, "form-0202-abc", {
      clock,
      consent: SYNTHETIC,
      afterRemote: async () => {
        await revertConsent(consentRef);
        throw new Error("simulated interruption");
      },
    });
    assert.deepEqual([r.code, r.out["result"]], [8, "RESOLUTION_NOT_PERSISTED"]);
    const name = String(r.out["operation"]);
    await new Promise((res) => setTimeout(res, 50));
    for (let i = 0; i < 2; i++) {
      const rec = await reconcileT1(name, { clock, settleMs: 0 });
      assert.deepEqual([rec.code, rec.out["result"], rec.out["reason"]], [3, "UNRESOLVED", "NO_CONCLUSION_EVIDENCE"], "without the run's conclusion record the outcome is never NONE");
    }
    assert.equal(journal(name)["resolution"], null);
    assert.equal(rootFiles(".childops.lock").length, 1, "the subject stays locked");
  });
  test("ambiguous outcomes: an error after a write that landed is OCCURRED; an error after a queued write that did not land is unresolved until server-time settlement; an error before any write is queued is NONE", async () => {
    const landed = await pendingConsent();
    evidence("form-0203-abc");
    const a = await recordConsent(landed, "form-0203-abc", {
      clock,
      consent: SYNTHETIC,
      remoteOutcome: async (call) => {
        await call();
        throw new Error("DEADLINE_EXCEEDED");
      },
    });
    assert.deepEqual([a.code, a.out["result"], a.out["remoteWrites"]], [0, "GRANTED", "OCCURRED"], "the error is not taken as absence");
    await clearFirestore();
    for (const f of readdirSync(root)) rmSync(path.join(root, f), { force: true });
    const lost = await pendingConsent();
    evidence("form-0204-abc");
    const b = await recordConsent(lost, "form-0204-abc", {
      clock,
      consent: SYNTHETIC,
      remoteOutcome: async (call) => {
        await call();
        await revertConsent(lost);
        throw new Error("UNAVAILABLE");
      },
    });
    assert.deepEqual([b.code, b.out["result"], b.out["remoteWrites"], b.out["reconcile"]], [3, "ERROR", "NOT_OBSERVED", "REQUIRED"], "a queued write with an ambiguous response is never NONE at once");
    const name = String(b.out["operation"]);
    assert.equal((await reconcileT1(name, { clock, settleMs: 1500 })).out["reason"], "NOT_SETTLED");
    await new Promise((res) => setTimeout(res, 1700));
    assert.deepEqual([(await reconcileT1(name, { clock, settleMs: 1500 })).out["remoteWrites"]], ["NONE"], "absence is conclusive only after server-time settlement");
    await clearFirestore();
    for (const f of readdirSync(root)) rmSync(path.join(root, f), { force: true });
    const never = await pendingConsent();
    evidence("form-0205-abc");
    const c = await recordConsent(never, "form-0205-abc", {
      clock,
      consent: SYNTHETIC,
      remoteOutcome: async () => {
        throw new Error("UNAVAILABLE");
      },
    });
    assert.deepEqual([c.code, c.out["result"], c.out["remoteWrites"]], [3, "NOT_APPLIED", "NONE"], "no write was ever queued: NONE");
    const op = journal(String(c.out["operation"]));
    assert.equal(op["resolution"]["basis"], "NO_WRITE_QUEUED");
    assert.deepEqual(rootFiles(".childops.lock"), []);
  });
  test("stale journal write: a run resuming after a reconcile resolved its journal only appends its observation; the resolution is never rewritten", async () => {
    const consentRef = await pendingConsent();
    evidence("form-0206-abc");
    const g = gate();
    const running = recordConsent(consentRef, "form-0206-abc", {
      clock,
      consent: SYNTHETIC,
      remoteOutcome: async (call) => {
        const out = await call();
        await g.wait; // the write landed; the run is suspended before it records anything
        return out;
      },
    });
    await until(() => rootFiles(".bc-childops.json").length === 1);
    const name = rootFiles(".bc-childops.json")[0]!;
    let rec = await reconcileT1(name);
    for (let i = 0; i < 40 && rec.out["result"] !== "RECONCILED"; i++) {
      await new Promise((res) => setTimeout(res, 50));
      rec = await reconcileT1(name);
    }
    assert.deepEqual([rec.out["result"], rec.out["outcome"], rec.out["resolved"]], ["RECONCILED", "GRANTED", "NOW"], "the reconcile resolves the landed write by readback");
    const resolvedByReconcile = JSON.stringify(journal(name)["resolution"]);
    g.open();
    const r = await running;
    assert.deepEqual([r.out["result"], r.out["resolvedBy"]], ["GRANTED", "RECONCILE"]);
    const op = journal(name);
    assert.equal(JSON.stringify(op["resolution"]), resolvedByReconcile, "the resolution is never rewritten by the resumed run");
    assert.equal(op["observations"].filter((o: Record<string, unknown>) => o["by"] === "RUN").length, 1, "the run's observation is appended");
  });
  test("concurrent journal changes: a held journal mutex refuses JOURNAL_BUSY with the journal unchanged; parallel reconciles lose no observation", async () => {
    const consentRef = await pendingConsent();
    evidence("form-0207-abc");
    const r = await recordConsent(consentRef, "form-0207-abc", { clock, consent: SYNTHETIC, afterRemote: async () => {
      await revertConsent(consentRef);
    } });
    const name = String(r.out["operation"]);
    const opId = name.slice(0, -".bc-childops.json".length);
    const bytes = readFileSync(path.join(root, name), "utf8");
    writeFileSync(path.join(root, `${opId}${JOURNAL_LOCK_SUFFIX}`), "held by another holder");
    const busy = await reconcileT1(name, { clock, journalWaitMs: 200 });
    assert.deepEqual([busy.code, busy.out["result"]], [8, "JOURNAL_BUSY"]);
    assert.equal(readFileSync(path.join(root, name), "utf8"), bytes, "the journal is unchanged");
    rmSync(path.join(root, `${opId}${JOURNAL_LOCK_SUFFIX}`));
    const results = await Promise.all([reconcileT1(name), reconcileT1(name), reconcileT1(name)]);
    assert.deepEqual(results.map((x) => x.out["result"]), ["UNRESOLVED", "UNRESOLVED", "UNRESOLVED"]);
    assert.equal(journal(name)["observations"].length, 1 + 3, "every reconcile's observation is kept");
    assert.deepEqual(rootFiles(JOURNAL_LOCK_SUFFIX), [], "no mutex left behind");
  });
});

describe("GAI-WPA-01 operation-ID marker preservation", () => {
  test("consent: the T-1 marker survives redemption, activation, withdrawal and the guardian's account deletion", async () => {
    const owner = await account("mom");
    const F = (await createFamily(verified(owner.uid), { apiVersion: V, opId: newOpId(), payload: { displayName: "Parks" } })).data.familyId;
    const email = `${uniqueUid("kid")}@example.com`;
    const deps = childDeps();
    const inv = (await childrenInviteHandler(deps)(verified(owner.uid), { apiVersion: V, opId: newOpId(), familyId: F, familyEpoch: 1, childName: "Sam", email, ageGroup: "CHILD_11_12", guardianDeclaration: true })).data;
    evidence("form-0301-abc");
    const t1 = await recordConsent(inv.childRef, "form-0301-abc");
    const marker = journal(String(t1.out["operation"]))["operationId"];
    const markerNow = async () => (await db.doc(`consents/${inv.childRef}`).get()).get("operationId");
    assert.equal(await markerNow(), marker);
    const code = (await childrenIssueCodeHandler(deps)(verified(owner.uid), ref(inv.childRef))).data.code!;
    await childrenRedeemHandler(deps)({ source: null }, { apiVersion: V, opId: newOpId(), code, email, password: testPassword() });
    assert.equal(await markerNow(), marker, "after children.redeem");
    const CHILD = (await adminAuth.getUserByEmail(email)).uid;
    await adminAuth.updateUser(CHILD, { emailVerified: true });
    await childrenActivateHandler(deps)(verified(CHILD), { apiVersion: V, opId: newOpId() });
    assert.equal(await markerNow(), marker, "after children.activate");
    await childrenWithdrawHandler(deps)(verified(owner.uid), ref(inv.childRef));
    assert.equal((await db.doc(`consents/${inv.childRef}`).get()).get("state"), "WITHDRAWN");
    assert.equal(await markerNow(), marker, "after children.withdraw");
    await accountDeleteHandler({ db, clock, provider: new FakeBillingProvider(), auth: firebaseAuthPort(adminAuth) })(verified(owner.uid), { apiVersion: V, opId: newOpId() });
    assert.equal(await markerNow(), marker, "after the guardian's account deletion (redaction)");
  });
  test("user: the T-3 marker survives a new adulthood request, the guardian's objection and the guardian's account deletion", async () => {
    const c = await inReview();
    evidence("verify-0301");
    const t3 = await support(["resolve", "--project", PROJECT, "--decision", "DECLINE", "--evidence", "verify-0301"], [c.email, c.email]);
    assert.equal(t3.out["result"], "DECLINED");
    const marker = journal(String(t3.out["operation"]))["operationId"];
    const markerNow = async () => (await db.doc(`users/${c.CHILD}`).get()).get("adulthoodOperationId");
    assert.equal(await markerNow(), marker);
    const deps = childDeps({ features: ALL_ON });
    await accountRequestAdulthoodHandler(deps)(verified(c.CHILD), { apiVersion: V, opId: newOpId(), dateOfBirth: "2001-03-04" });
    assert.equal(await markerNow(), marker, "after a new adulthood request");
    await childrenObjectAdulthoodHandler(deps)(verified(c.OWNER), ref(c.childRef));
    assert.equal(await markerNow(), marker, "after the guardian's objection");
    await accountDeleteHandler({ db, clock, provider: new FakeBillingProvider(), auth: firebaseAuthPort(adminAuth) })(verified(c.OWNER), { apiVersion: V, opId: newOpId() });
    assert.equal(await markerNow(), marker, "after the guardian's account deletion (guardian reference redacted)");
  });
});
