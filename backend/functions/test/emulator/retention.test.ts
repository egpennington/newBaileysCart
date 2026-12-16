/**
 * D2: BC-RET-01 against the Firestore emulator. Suite PS-RETENTION, ProofPoints PL-PP-WP03-92 to -100
 * and -103/-104 (server side), named journeys RET-J1 to RET-J6, Operation Packraft (server) and
 * Operation Detector. Fictional data only. Handlers are called directly with a fake clock.
 *
 * Households: Maya (owner) and Noah (member) share F; Ella owns G (a second, unrelated family).
 */
import { strict as assert } from "node:assert";
import { beforeEach, describe, test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import { notOfferedBillingRecord } from "../../src/billing/notOfferedProvider.js";
import { familiesCreateHandler } from "../../src/commands/familiesCreate.js";
import {
  INVITE_TTL_MS,
  invitesAcceptHandler,
  invitesCreateHandler,
  itemsAddHandler,
  itemsEditHandler,
} from "../../src/commands/familySync.js";
import { PREVIEW_LIMIT, PREVIEW_WINDOW_MS, invitesPreviewHandler } from "../../src/commands/invitesPreview.js";
import { OPERATION_FUTURE_TOLERANCE_MS, OPERATION_MAX_AGE_MS } from "../../src/domain/operationAge.js";
import { IDEMPOTENCY_RETENTION_MS, idempotencyKey } from "../../src/persistence/idempotency.js";
import { paths } from "../../src/persistence/paths.js";
import { recoverUnpayableReservations } from "../../src/workers/eligibilityWorkers.js";
import { runPurgeWork } from "../../src/workers/deletionWorkers.js";
import {
  INVITE_DELETE_AFTER_EXPIRY_MS,
  LIFECYCLE_RECORD_RETENTION_MS,
  TOKEN_DELETE_AFTER_EXPIRY_MS,
  THROTTLE_DELETE_AFTER_WINDOW_MS,
  cleanupClosedFamilies,
  runRetentionWork,
  sweepCategory,
} from "../../src/workers/retentionWorkers.js";
import { runLifecycleTick } from "../../src/workers/scheduledWork.js";
import { FakeBillingProvider } from "../../src/billing/fakeProvider.js";
import { FakeClock, clearFirestore, db, expectDomainError, newOpId, uniqueUid } from "../support/emulator.js";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 14, 12, 0, 0, 0);
const clock = new FakeClock(T0);
const deps = { db, clock };
const createFamily = familiesCreateHandler(deps);
const createInvite = invitesCreateHandler(deps);
const acceptInvite = invitesAcceptHandler(deps);
const preview = invitesPreviewHandler(deps);
const add = itemsAddHandler(deps);
const edit = itemsEditHandler(deps);
const verified = (uid: string) => ({ uid, emailVerified: true });
const V = "v0.4";

let MAYA = "";
let NOAH = "";
let ELLA = "";
let F = "";
let G = "";

const addReq = (familyId: string, itemId: string, name: string, createdAt = clock.nowMillis(), opId = newOpId()) => ({
  apiVersion: V, opId, familyId, familyEpoch: 1, itemId, name, category: "MISC", operationCreatedAtMs: createdAt,
});
const editReq = (familyId: string, itemId: string, patch: Record<string, unknown>, createdAt = clock.nowMillis(), opId = newOpId()) => ({
  apiVersion: V, opId, familyId, familyEpoch: 1, itemId, patch, operationCreatedAtMs: createdAt,
});
const doc = async (path: string) => (await db.doc(path).get()).data();
const exists = async (path: string) => (await db.doc(path).get()).exists;
const idemPath = (uid: string, opId: string) => paths.idempotency(idempotencyKey(uid, opId));

async function inviteCode(owner: string, familyId: string): Promise<string> {
  const inv = await createInvite(verified(owner), { apiVersion: V, opId: newOpId(), familyId, familyEpoch: 1 });
  assert.ok(inv.data.code !== null);
  return inv.data.code;
}

beforeEach(async () => {
  clock.millis = T0;
  await clearFirestore();
  MAYA = uniqueUid("maya");
  NOAH = uniqueUid("noah");
  ELLA = uniqueUid("ella");
  F = (await createFamily(verified(MAYA), { apiVersion: V, opId: newOpId(), payload: {} })).data.familyId;
  await acceptInvite(verified(NOAH), { apiVersion: V, opId: newOpId(), code: await inviteCode(MAYA, F) });
  G = (await createFamily(verified(ELLA), { apiVersion: V, opId: newOpId(), payload: {} })).data.familyId;
  // The families stay writable for the whole simulated period (paid-equivalent access; trial end is not under test).
  for (const fam of [F, G]) await db.doc(paths.family(fam)).update({ trialEndsAt: Timestamp.fromMillis(T0 + 1000 * DAY) });
});

// ---------------------------------------------------------------------------------------------
// Operation Packraft, server side (PL-PP-WP03-103)
// ---------------------------------------------------------------------------------------------

describe("Operation Packraft: server age check (PL-PP-WP03-103)", () => {
  test("10 days old and just under 21 days: applied", async () => {
    const ten = newOpId();
    await add(verified(NOAH), addReq(F, ten, "Milk", T0 - 10 * DAY));
    const almost = newOpId();
    await add(verified(NOAH), addReq(F, almost, "Bread", T0 - OPERATION_MAX_AGE_MS + 1));
    assert.equal((await doc(paths.familyListItem(F, ten)))?.["name"], "Milk");
    assert.equal((await doc(paths.familyListItem(F, almost)))?.["name"], "Bread");
  });

  test("exactly 21 days and older: OPERATION_EXPIRED, no item, no idempotency record (NC-276 boundary partner)", async () => {
    for (const age of [OPERATION_MAX_AGE_MS, OPERATION_MAX_AGE_MS + 1, 30 * DAY]) {
      const id = newOpId();
      const opId = newOpId();
      await expectDomainError(add(verified(NOAH), addReq(F, id, "Milk", T0 - age, opId)), "OPERATION_EXPIRED");
      assert.equal(await exists(paths.familyItem(F, id)), false);
      assert.equal(await exists(paths.familyListItem(F, id)), false);
      assert.equal(await exists(idemPath(NOAH, opId)), false);
    }
  });

  test("future-dated beyond 1 hour: VALIDATION_FAILED; just under and exactly 1 hour ahead: applied (NC-276 detector, PL F-1)", async () => {
    const under = newOpId();
    await add(verified(NOAH), addReq(F, under, "Butter", T0 + OPERATION_FUTURE_TOLERANCE_MS - 1));
    assert.equal((await doc(paths.familyListItem(F, under)))?.["name"], "Butter");
    const ok = newOpId();
    await add(verified(NOAH), addReq(F, ok, "Eggs", T0 + OPERATION_FUTURE_TOLERANCE_MS));
    assert.equal((await doc(paths.familyListItem(F, ok)))?.["name"], "Eggs");
    const late = newOpId();
    const err = await expectDomainError(add(verified(NOAH), addReq(F, late, "Tea", T0 + OPERATION_FUTURE_TOLERANCE_MS + 1)), "VALIDATION_FAILED");
    assert.equal((err.details as { field?: string })?.field, "operationCreatedAtMs");
    assert.equal(await exists(paths.familyItem(F, late)), false);
  });

  test("missing or malformed creation time: VALIDATION_FAILED before anything is read", async () => {
    const base = { apiVersion: V, opId: newOpId(), familyId: F, familyEpoch: 1, itemId: newOpId(), name: "Jam", category: "MISC" };
    for (const bad of [undefined, "1765000000000", 1.5, -1, 0, null]) {
      const req = bad === undefined ? base : { ...base, operationCreatedAtMs: bad };
      await expectDomainError(add(verified(NOAH), req), "VALIDATION_FAILED");
    }
  });

  test("a committed operation replays its stored reply even when it is now older than 21 days (NC-273 detector)", async () => {
    const id = newOpId();
    const opId = newOpId();
    const req = addReq(F, id, "Milk", T0, opId);
    const first = await add(verified(NOAH), req);
    clock.advance(25 * DAY); // reply lost; the identical request arrives again, inside the 37-day window
    const again = await add(verified(NOAH), req);
    assert.deepEqual(again, first);
  });

  test("authorization comes before any stored reply: a removed member's replay is refused, not answered", async () => {
    const id = newOpId();
    const req = addReq(F, id, "Milk", T0);
    await add(verified(NOAH), req);
    await db.doc(paths.familyMember(F, NOAH)).update({ state: "REVOKED" });
    await expectDomainError(add(verified(NOAH), req), "MEMBERSHIP_REVOKED");
  });

  test("F-2: the reuse check before membership discloses nothing, writes nothing and never bypasses revocation", async () => {
    const id = newOpId();
    const opId = newOpId();
    const req = addReq(F, id, "Milk", T0, opId);
    await add(verified(NOAH), req);
    const storedBefore = await doc(idemPath(NOAH, opId));
    await db.doc(paths.familyMember(F, NOAH)).update({ state: "REVOKED" });

    // Revoked Noah reuses his own opId with a different request: refused, no details, nothing written.
    const other = newOpId();
    const err = await expectDomainError(add(verified(NOAH), addReq(F, other, "Tea", T0, opId)), "IDEMPOTENCY_KEY_REUSED");
    assert.deepEqual(err.details ?? {}, {}); // no details at all
    assert.equal(await exists(paths.familyItem(F, other)), false);
    assert.equal(await exists(paths.familyListItem(F, other)), false);
    assert.deepEqual(await doc(idemPath(NOAH, opId)), storedBefore);
    // The same request again is still refused by revocation: no stored reply is returned.
    await expectDomainError(add(verified(NOAH), req), "MEMBERSHIP_REVOKED");

    // Ella (not a member of F) sends Noah's exact request: records are keyed per caller, so she reaches no
    // stored reply and gets the same NOT_FOUND as a missing family.
    await expectDomainError(add(verified(ELLA), req), "NOT_FOUND");
    assert.equal(await exists(idemPath(ELLA, opId)), false);
    assert.equal((await doc(paths.familyListItem(F, id)))?.["name"], "Milk");
  });

  test("after 37 days, with the idempotency record cleaned up, a replay cannot apply: a lost-reply edit can't overwrite newer family state", async () => {
    const id = newOpId();
    await add(verified(MAYA), addReq(F, id, "Milk", T0));
    const oldEdit = editReq(F, id, { name: "Oat milk" }, T0);
    await edit(verified(NOAH), oldEdit); // committed; Noah's phone never got the reply
    clock.advance(5 * DAY);
    await edit(verified(MAYA), editReq(F, id, { name: "Whole milk" })); // newer family activity
    clock.advance(33 * DAY); // 38 days after Noah's edit
    const swept = await sweepCategory(deps, "idempotency");
    assert.ok(swept.deleted >= 1);
    assert.equal(await exists(idemPath(NOAH, oldEdit.opId)), false);
    await expectDomainError(edit(verified(NOAH), oldEdit), "OPERATION_EXPIRED");
    assert.equal((await doc(paths.familyListItem(F, id)))?.["name"], "Whole milk");
  });
});

// ---------------------------------------------------------------------------------------------
// G-08 single-document categories
// ---------------------------------------------------------------------------------------------

describe("idempotency cleanup mechanism, exercised directly (PL-PP-WP03-92, -104)", () => {
  test("deleted at retainUntil, kept 1 ms before; a repeated run deletes nothing more", async () => {
    const opId = newOpId();
    await add(verified(NOAH), addReq(F, newOpId(), "Milk", T0, opId));
    clock.millis = T0 + IDEMPOTENCY_RETENTION_MS - 1;
    assert.equal((await sweepCategory(deps, "idempotency")).deleted, 0);
    assert.equal(await exists(idemPath(NOAH, opId)), true);
    clock.millis = T0 + IDEMPOTENCY_RETENTION_MS;
    const r = await sweepCategory(deps, "idempotency");
    assert.equal(await exists(idemPath(NOAH, opId)), false);
    assert.ok(r.deleted >= 1);
    const again = await sweepCategory(deps, "idempotency");
    assert.equal(again.deleted, 0);
  });

  test("two overlapping runs delete each record once; totals add up (RET-I6)", async () => {
    for (let i = 0; i < 6; i++) await add(verified(NOAH), addReq(F, newOpId(), `Item ${i}`, T0));
    clock.millis = T0 + IDEMPOTENCY_RETENTION_MS;
    const before = (await db.collection("idempotency").get()).size;
    const [a, b] = await Promise.all([sweepCategory(deps, "idempotency"), sweepCategory(deps, "idempotency")]);
    assert.equal(a.deleted + b.deleted, before);
    assert.equal(a.failed + b.failed, 0);
    assert.equal((await db.collection("idempotency").get()).size, 0);
  });
});

describe("RET-S7: idempotency cleanup ON through the hourly tick (PL-PP-WP03-92, -103, -104)", () => {
  const tick = async (fields?: Record<string, string | number>[]) =>
    runLifecycleTick({ db, clock, provider: new FakeBillingProvider(), tickLog: (_m, f) => fields?.push(f) });
  const codeOf = (e: unknown) => (e as { code?: string } | null)?.code;

  test("a record younger than 37 days is never deleted; it is deleted at exactly 37 days (NC-283, NC-284 detectors)", async () => {
    const opId = newOpId();
    await add(verified(NOAH), addReq(F, newOpId(), "Milk", T0, opId));
    for (const at of [21 * DAY, 30 * DAY, 36 * DAY, IDEMPOTENCY_RETENTION_MS - 1]) {
      clock.millis = T0 + at;
      await tick();
      assert.equal(await exists(idemPath(NOAH, opId)), true, `kept at +${at} ms: younger than 37 days is never deleted (NC-283 detector)`);
    }
    clock.millis = T0 + IDEMPOTENCY_RETENTION_MS;
    const fields: Record<string, string | number>[] = [];
    await tick(fields);
    assert.equal(await exists(idemPath(NOAH, opId)), false, "deleted at exactly 37 days (NC-284 detector)");
    assert.ok(Number(fields[0]?.["ret_idempotency_deleted"]) >= 1, "the tick log counts idempotency deletions");
  });

  test("an operation aged 21 days or more creates no mutation and no idempotency record, before and after cleanup (NC-285 detector)", async () => {
    const id = newOpId();
    await add(verified(MAYA), addReq(F, id, "Milk", T0));
    // Made at T0, first sent 21 days later (Operation Packraft): refused, nothing written.
    const late = editReq(F, id, { name: "Oat milk" }, T0);
    clock.millis = T0 + 21 * DAY;
    await tick();
    const lateErr = await edit(verified(NOAH), late).then(() => null, (e: unknown) => e);
    assert.equal(codeOf(lateErr), "OPERATION_EXPIRED", "an expired operation is refused (NC-285 detector)");
    assert.equal(await exists(idemPath(NOAH, late.opId)), false, "an expired operation leaves no idempotency record (NC-285 detector)");
    assert.equal((await doc(paths.familyListItem(F, id)))?.["name"], "Milk", "an expired operation changes nothing (NC-285 detector)");
    // Committed at T0, reply lost, newer family activity, record removed by the tick after 37 days: the replay applies nothing.
    clock.millis = T0;
    const lost = editReq(F, id, { name: "Soy milk" }, T0);
    await edit(verified(NOAH), lost);
    clock.millis = T0 + 5 * DAY;
    await edit(verified(MAYA), editReq(F, id, { name: "Whole milk" }));
    clock.millis = T0 + IDEMPOTENCY_RETENTION_MS + DAY;
    await tick();
    assert.equal(await exists(idemPath(NOAH, lost.opId)), false, "the tick removed the 38-day-old record");
    const replayErr = await edit(verified(NOAH), lost).then(() => null, (e: unknown) => e);
    assert.equal(codeOf(replayErr), "OPERATION_EXPIRED", "a replay after cleanup is refused (NC-285 detector)");
    assert.equal(await exists(idemPath(NOAH, lost.opId)), false, "the refused replay creates no new idempotency record (NC-285 detector)");
    assert.equal((await doc(paths.familyListItem(F, id)))?.["name"], "Whole milk", "newer family state is not overwritten (NC-285 detector)");
  });

  test("with cleanup ON, a committed operation still replays its stored reply inside 37 days (NC-286 detector)", async () => {
    const id = newOpId();
    const req = addReq(F, id, "Milk", T0);
    const first = await add(verified(NOAH), req);
    for (const days of [21, 30, 36]) {
      clock.millis = T0 + days * DAY;
      await tick();
      const again = await add(verified(NOAH), req).then((r) => r, (e: unknown) => codeOf(e));
      assert.deepEqual(again, first, `the stored reply is replayed at +${days} days (NC-286 detector)`);
    }
  });
});

describe("RET-J1 Maya's Active Family / RET-J2 Noah's Used Invitation (PL-PP-WP03-93)", () => {
  test("a live invite survives and still works; expired ones go 7 days after expiry, used or not; memberships intact", async () => {
    const used = (await db.collection("invites").where("consumedBy", "==", NOAH).get()).docs[0];
    assert.ok(used, "Noah's used invite exists");
    await inviteCode(MAYA, F); // expires unused
    clock.millis = T0 + INVITE_TTL_MS + INVITE_DELETE_AFTER_EXPIRY_MS - 1;
    const live = await inviteCode(MAYA, F); // created now: live
    let r = await sweepCategory(deps, "invites");
    assert.equal(r.deleted, 0, "nothing is due 1 ms early");
    clock.millis = T0 + INVITE_TTL_MS + INVITE_DELETE_AFTER_EXPIRY_MS;
    r = await sweepCategory(deps, "invites");
    assert.equal(r.deleted, 2, "the used and the expired invite");
    assert.equal(await exists(used.ref.path), false);
    const remaining = (await db.collection("invites").get()).docs;
    assert.equal(remaining.length, 1);
    // The live invite still works; Noah's membership is untouched; the family keeps its list.
    const ZOE = uniqueUid("zoe");
    await acceptInvite(verified(ZOE), { apiVersion: V, opId: newOpId(), code: live });
    assert.equal((await doc(paths.familyMember(F, NOAH)))?.["state"], "ACTIVE");
    assert.equal((await doc(paths.familyMember(F, ZOE)))?.["state"], "ACTIVE");
  });
});

describe("confirmation tokens (PL-PP-WP03-94)", () => {
  test("deleted 1 day after expiry, used or not; an unexpired token is kept", async () => {
    const token = (expiresAt: number, consumed: boolean) => ({
      uid: MAYA, familyId: F, action: "families.close", familyEpoch: 1, issuedAt: Timestamp.fromMillis(expiresAt - 15 * 60_000),
      expiresAt: Timestamp.fromMillis(expiresAt), consumedAt: consumed ? Timestamp.fromMillis(expiresAt - 60_000) : null, consumedByOpId: null, schemaVersion: 1,
    });
    await db.doc("confirmationTokens/" + "a".repeat(64)).set(token(T0, false));
    await db.doc("confirmationTokens/" + "b".repeat(64)).set(token(T0, true));
    await db.doc("confirmationTokens/" + "c".repeat(64)).set(token(T0 + 3 * DAY, false));
    clock.millis = T0 + TOKEN_DELETE_AFTER_EXPIRY_MS - 1;
    assert.equal((await sweepCategory(deps, "confirmationTokens")).deleted, 0);
    clock.millis = T0 + TOKEN_DELETE_AFTER_EXPIRY_MS;
    assert.equal((await sweepCategory(deps, "confirmationTokens")).deleted, 2);
    assert.deepEqual((await db.collection("confirmationTokens").get()).docs.map((d) => d.id), ["c".repeat(64)]);
  });
});

describe("invite-preview throttles (PL-PP-WP03-95)", () => {
  test("kept while any attempt is inside the window plus 1 day; the limit still holds before then", async () => {
    const code = await inviteCode(MAYA, F);
    const SAM = uniqueUid("sam");
    for (let i = 0; i < PREVIEW_LIMIT; i++) await preview(verified(SAM), { apiVersion: V, code });
    await expectDomainError(preview(verified(SAM), { apiVersion: V, code }), "RATE_LIMITED");
    await sweepCategory(deps, "previewThrottles");
    await expectDomainError(preview(verified(SAM), { apiVersion: V, code }), "RATE_LIMITED"); // cleanup changed nothing
    clock.millis = T0 + PREVIEW_WINDOW_MS + THROTTLE_DELETE_AFTER_WINDOW_MS - 1;
    assert.equal((await sweepCategory(deps, "previewThrottles")).deleted, 0);
    clock.millis = T0 + PREVIEW_WINDOW_MS + THROTTLE_DELETE_AFTER_WINDOW_MS;
    assert.equal((await sweepCategory(deps, "previewThrottles")).deleted, 1);
    assert.equal(await exists(paths.invitePreviewThrottle(SAM)), false);
  });

  test("a malformed attempt list is kept (fail closed)", async () => {
    await db.doc(paths.invitePreviewThrottle("odd")).set({ attemptsAtMillis: "not-a-list", updatedAt: Timestamp.fromMillis(T0 - 10 * DAY) });
    const r = await sweepCategory(deps, "previewThrottles");
    assert.equal(r.deleted, 0);
    assert.equal(await exists(paths.invitePreviewThrottle("odd")), true);
  });
});

describe("RET-J6 The Concurrent Update (PL-PP-WP03-98)", () => {
  test("a record changed after the query and before the delete survives (NC-262 detector)", async () => {
    await db.doc(paths.invitePreviewThrottle("busy")).set({ attemptsAtMillis: [T0 - 10 * DAY], updatedAt: Timestamp.fromMillis(T0 - 10 * DAY) });
    const r = await sweepCategory({
      db,
      clock,
      afterQuery: async () => {
        // A new attempt lands between the cleanup's read and its delete.
        await db.doc(paths.invitePreviewThrottle("busy")).set({ attemptsAtMillis: [T0], updatedAt: Timestamp.fromMillis(T0) });
      },
    }, "previewThrottles");
    assert.equal(r.deleted, 0);
    assert.equal(r.skipped, 1);
    assert.deepEqual((await doc(paths.invitePreviewThrottle("busy")))?.["attemptsAtMillis"], [T0]);
  });
});

// ---------------------------------------------------------------------------------------------
// D-L1: Oliver's Closed Family (PL-PP-WP03-96, -97), RET-J5
// ---------------------------------------------------------------------------------------------

/** Oliver keeps his account; his expired NOT_OFFERED reservation is released and purged (owner-kept path). */
async function oliversClosedFamily(): Promise<{ OLIVER: string; FAM: string; caseId: string }> {
  const OLIVER = uniqueUid("oliver");
  const FAM = db.collection("families").doc().id;
  const then = Timestamp.fromMillis(clock.nowMillis() - 2 * DAY);
  await db.doc(paths.family(FAM)).set({ ownerUid: OLIVER, lifecycleState: "UNENTITLED_AWAITING_PAYMENT", familyEpoch: 1, createdAt: then, reservationCreatedAt: then, reservationExpiresAt: Timestamp.fromMillis(clock.nowMillis() - DAY), schemaVersion: 1 });
  await db.doc(paths.familyBilling(FAM)).set(notOfferedBillingRecord(then, 1));
  await db.doc(paths.familyMember(FAM, OLIVER)).set({ role: "OWNER", state: "ACTIVE", joinedAt: then });
  await db.doc(paths.userMembership(OLIVER, FAM)).set({ role: "OWNER", state: "ACTIVE", joinedAt: then });
  await db.doc(paths.user(OLIVER)).set({ ownedFamilyId: FAM, ownerClaimedAt: then, schemaVersion: 1 });
  assert.deepEqual(await recoverUnpayableReservations({ db, clock }), ["RELEASED"]);
  const caseId = (await doc(paths.family(FAM)))?.["closureCaseId"] as string;
  assert.ok(caseId);
  assert.deepEqual(await runPurgeWork({ db, clock }), ["PURGED"]);
  return { OLIVER, FAM, caseId };
}

const groupPaths = (FAM: string, caseId: string) => [
  paths.family(FAM), paths.familyBilling(FAM), paths.purgeJob(FAM), paths.closureCase(caseId), paths.ownershipReleaseAudit(caseId),
];

describe("RET-J4 Oliver's Closed Family (PL-PP-WP03-96, -97)", () => {
  test("the purge redacts the former owner in the closure case and release audit; his account remains (NC-266 detector)", async () => {
    const { OLIVER, FAM, caseId } = await oliversClosedFamily();
    assert.equal((await doc(paths.family(FAM)))?.["ownerUid"], "redacted");
    assert.equal((await doc(paths.closureCase(caseId)))?.["ownerUid"], "redacted");
    assert.equal((await doc(paths.ownershipReleaseAudit(caseId)))?.["ownerUid"], "redacted");
    assert.equal(await exists(paths.user(OLIVER)), true);
  });

  test("kept until 400 days after the purge, then the whole group goes together; other families untouched", async () => {
    const { FAM, caseId } = await oliversClosedFamily();
    clock.advance(LIFECYCLE_RECORD_RETENTION_MS - 1);
    let r = await cleanupClosedFamilies(deps);
    assert.equal(r.deleted, 0);
    for (const p of groupPaths(FAM, caseId)) assert.equal(await exists(p), true, p);
    clock.advance(1);
    r = await cleanupClosedFamilies(deps);
    assert.equal(r.deleted, 1);
    for (const p of groupPaths(FAM, caseId)) assert.equal(await exists(p), false, p);
    assert.equal((await doc(paths.family(F)))?.["lifecycleState"], "ACTIVE");
    assert.equal((await doc(paths.family(G)))?.["lifecycleState"], "ACTIVE");
  });

  const heldCases: [string, string, (FAM: string, caseId: string) => Promise<void>][] = [
    ["purge job not DONE (NC-264 detector)", "PURGE_NOT_DONE", async (FAM) => { await db.doc(paths.purgeJob(FAM)).update({ state: "FAILED_REVIEW" }); }],
    ["billing is not the exact NOT_OFFERED record (NC-263 detector)", "BILLING_NOT_NOT_OFFERED", async (FAM) => { await db.doc(paths.familyBilling(FAM)).update({ billingMode: "PLAY" }); }],
    ["billing record missing", "BILLING_NOT_NOT_OFFERED", async (FAM) => { await db.doc(paths.familyBilling(FAM)).delete(); }],
    ["a purchase binding names the family", "PURCHASE_BOUND", async (FAM) => { await db.doc("purchaseBindings/x1").set({ familyId: FAM, ownerUid: "redacted" }); }],
    ["family content remains", "CONTENT_REMAINS", async (FAM) => { await db.doc(paths.familyItem(FAM, newOpId())).set({ name: "left over" }); }],
    ["closure case still names the owner", "CASE_OR_AUDIT_MISSING_OR_UNREDACTED", async (_FAM, caseId) => { await db.doc(paths.closureCase(caseId)).update({ ownerUid: "someone" }); }],
    ["release audit missing", "CASE_OR_AUDIT_MISSING_OR_UNREDACTED", async (_FAM, caseId) => { await db.doc(paths.ownershipReleaseAudit(caseId)).delete(); }],
  ];
  for (const [label, reason, spoil] of heldCases) {
    test(`fails closed and deletes nothing when ${label}`, async () => {
      const { FAM, caseId } = await oliversClosedFamily();
      await spoil(FAM, caseId);
      clock.advance(LIFECYCLE_RECORD_RETENTION_MS + DAY);
      const r = await cleanupClosedFamilies(deps);
      assert.equal(r.deleted, 0);
      assert.equal(r.held[reason as keyof typeof r.held], 1);
      assert.equal(await exists(paths.family(FAM)), true);
    });
  }

  test("RET-J5 The Interrupted Operator Run: a run that stops after its query deletes nothing; the next run completes once", async () => {
    const { FAM, caseId } = await oliversClosedFamily();
    clock.advance(LIFECYCLE_RECORD_RETENTION_MS);
    await assert.rejects(cleanupClosedFamilies({ db, clock, afterQuery: async () => { throw new Error("worker stopped"); } }));
    for (const p of groupPaths(FAM, caseId)) assert.equal(await exists(p), true, p);
    const r = await cleanupClosedFamilies(deps);
    assert.equal(r.deleted, 1);
    const again = await cleanupClosedFamilies(deps);
    assert.equal(again.selected, 0);
  });
});

// ---------------------------------------------------------------------------------------------
// Operation Detector (PL-PP-WP03-100) and the tick's evidence (PL-PP-WP03-99)
// ---------------------------------------------------------------------------------------------

describe("Operation Detector: synchronized items never expire by age (PL-PP-WP03-100)", () => {
  test("Mom's CO₂ monitor and a Purchased item survive +21, +37, +42 and +400 days with every cleanup category running (NC-277 detector)", async () => {
    const monitor = newOpId();
    const bought = newOpId();
    await add(verified(MAYA), addReq(F, monitor, "CO₂ monitor"));
    await add(verified(MAYA), addReq(F, bought, "Coffee"));
    await edit(verified(NOAH), editReq(F, bought, { checked: true }));
    const before = { monitor: await doc(paths.familyListItem(F, monitor)), bought: await doc(paths.familyListItem(F, bought)) };
    for (const days of [21, 37, 42, 400]) {
      clock.millis = T0 + days * DAY;
      await runLifecycleTick({ db, clock, provider: new FakeBillingProvider() });
      await runRetentionWork(deps);
      for (const category of ["idempotency", "invites", "confirmationTokens", "previewThrottles"] as const) await sweepCategory(deps, category);
      await cleanupClosedFamilies(deps);
      assert.deepEqual(await doc(paths.familyListItem(F, monitor)), before.monitor, `+${days} days: synchronized item unchanged (NC-287 detector)`);
      assert.deepEqual(await doc(paths.familyListItem(F, bought)), before.bought, `+${days} days: synchronized item unchanged (NC-287 detector)`);
      assert.equal((await doc(paths.familyItem(F, monitor)))?.["deleted"], false);
    }
  });
});

describe("tick evidence (PL-PP-WP03-99)", () => {
  test("one log line with per-category counts and no identifiers", async () => {
    const { FAM, caseId } = await oliversClosedFamily();
    clock.advance(LIFECYCLE_RECORD_RETENTION_MS + 8 * DAY);
    const lines: { m: string; f: Record<string, string | number> }[] = [];
    await runLifecycleTick({ db, clock, provider: new FakeBillingProvider(), tickLog: (m, f) => lines.push({ m, f }) });
    assert.equal(lines.length, 1);
    const fields = lines[0]!.f;
    assert.equal(fields["ret_closedFamilies_deleted"], 1);
    assert.ok("ret_invites_deleted" in fields && "ret_confirmationTokens_selected" in fields && "ret_previewThrottles_overdue" in fields);
    const text = JSON.stringify(fields);
    for (const id of [FAM, caseId, MAYA, NOAH, ELLA, F, G]) assert.equal(text.includes(id), false, "no identifier in the log line (NC-267 detector)");
  });
});
