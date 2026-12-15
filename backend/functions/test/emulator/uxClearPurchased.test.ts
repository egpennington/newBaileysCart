/**
 * D2: BC-UX-01 "Clear purchased items" against the Firestore emulator (contract amendment:
 * `items.delete` with `ifChecked: true`, error ITEM_NOT_PURCHASED). Handlers are called directly;
 * the callable wire is covered in test/e2e/uxClearWire.test.ts.
 *
 * Principle (PL, 2026-12-11): when deletion eligibility is uncertain, the item is kept.
 * Households: A (owner) and B (member) share F1; C owns F2.
 */
import { strict as assert } from "node:assert";
import { before, describe, test } from "node:test";
import { familiesCreateHandler } from "../../src/commands/familiesCreate.js";
import {
  invitesAcceptHandler,
  invitesCreateHandler,
  itemsAddHandler,
  itemsDeleteHandler,
  itemsEditHandler,
} from "../../src/commands/familySync.js";
import { DomainError } from "../../src/contract/errors.js";
import { idempotencyKey } from "../../src/persistence/idempotency.js";
import { paths } from "../../src/persistence/paths.js";
import { FakeClock, clearFirestore, db, expectDomainError, newOpId, uniqueUid } from "../support/emulator.js";

const clock = new FakeClock(Date.UTC(2026, 11, 11, 12, 0, 0, 0));
const deps = { db, clock };
const createFamily = familiesCreateHandler(deps);
const createInvite = invitesCreateHandler(deps);
const acceptInvite = invitesAcceptHandler(deps);
const add = itemsAddHandler(deps);
const edit = itemsEditHandler(deps);
const del = itemsDeleteHandler(deps);

const verified = (uid: string) => ({ uid, emailVerified: true });
const V = "v0.4";
const A = uniqueUid("ux-a");
const B = uniqueUid("ux-b");
const C = uniqueUid("ux-c");
let F1 = "";
let F2 = "";

const addReq = (familyId: string, itemId: string, name: string, category = "MISC") => ({
  apiVersion: V, opId: newOpId(), familyId, familyEpoch: 1, itemId, name, category, operationCreatedAtMs: clock.nowMillis(),
});
const check = (familyId: string, itemId: string, checked: boolean) => ({
  apiVersion: V, opId: newOpId(), familyId, familyEpoch: 1, itemId, patch: { checked }, operationCreatedAtMs: clock.nowMillis(),
});
const clearReq = (familyId: string, itemId: string, opId = newOpId()) => ({
  apiVersion: V, opId, familyId, familyEpoch: 1, itemId, ifChecked: true, operationCreatedAtMs: clock.nowMillis(),
});
const plainDelete = (familyId: string, itemId: string) => ({ apiVersion: V, opId: newOpId(), familyId, familyEpoch: 1, itemId, operationCreatedAtMs: clock.nowMillis() });

async function listItem(familyId: string, itemId: string) {
  return (await db.doc(`families/${familyId}/listItems/${itemId}`).get()).data();
}
async function stored(familyId: string, itemId: string) {
  return (await db.doc(`families/${familyId}/items/${itemId}`).get()).data();
}
async function idem(uid: string, opId: string) {
  return (await db.doc(paths.idempotency(idempotencyKey(uid, opId))).get()).exists;
}
async function newItem(name: string, checked: boolean, category = "MISC"): Promise<string> {
  const id = newOpId();
  await add(verified(A), addReq(F1, id, name, category));
  if (checked) await edit(verified(A), check(F1, id, true));
  return id;
}

before(async () => {
  await clearFirestore();
  F1 = (await createFamily(verified(A), { apiVersion: V, opId: newOpId(), payload: {} })).data.familyId;
  const inv = await createInvite(verified(A), { apiVersion: V, opId: newOpId(), familyId: F1, familyEpoch: 1 });
  assert.ok(inv.data.code !== null);
  await acceptInvite(verified(B), { apiVersion: V, opId: newOpId(), code: inv.data.code });
  F2 = (await createFamily(verified(C), { apiVersion: V, opId: newOpId(), payload: {} })).data.familyId;
});

describe("conditional delete (WP03-89)", () => {
  test("a purchased item is deleted; a replay of the same opId returns the same result and writes nothing more", async () => {
    const id = await newItem("Milk", true, "DAIRY");
    const op = newOpId();
    const first = await del(verified(B), clearReq(F1, id, op));
    assert.equal(first.data.deleted, true);
    assert.equal(first.data.deleteOpId, op);
    assert.equal(await listItem(F1, id), undefined);
    const revAfter = (await stored(F1, id))?.["rev"];
    const replay = await del(verified(B), clearReq(F1, id, op));
    assert.deepEqual(replay, first);
    assert.equal((await stored(F1, id))?.["rev"], revAfter);
  });

  test("an item that is not checked is kept: ITEM_NOT_PURCHASED, nothing written, no idempotency record", async () => {
    const id = await newItem("Eggs", false, "DAIRY");
    const before = await stored(F1, id);
    const op = newOpId();
    await expectDomainError(del(verified(B), clearReq(F1, id, op)), "ITEM_NOT_PURCHASED");
    assert.deepEqual(await stored(F1, id), before);
    assert.deepEqual((await listItem(F1, id))?.["name"], "Eggs");
    assert.equal(await idem(B, op), false);
  });

  test("an item put back on the list after the clear was queued is kept, and keeps its category", async () => {
    const id = await newItem("Bananas", true, "PRODUCE");
    await edit(verified(A), check(F1, id, false)); // A puts it back before B's queued clear arrives
    await expectDomainError(del(verified(B), clearReq(F1, id)), "ITEM_NOT_PURCHASED");
    const li = await listItem(F1, id);
    assert.equal(li?.["checked"], false);
    assert.equal(li?.["category"], "PRODUCE");
  });

  test("a replay of a refused opId is evaluated again against current state (still unchecked: refused again)", async () => {
    const id = await newItem("Rice", false, "DRY");
    const op = newOpId();
    await expectDomainError(del(verified(B), clearReq(F1, id, op)), "ITEM_NOT_PURCHASED");
    await expectDomainError(del(verified(B), clearReq(F1, id, op)), "ITEM_NOT_PURCHASED");
    assert.ok(await listItem(F1, id));
  });

  test("a clear of an item already deleted is satisfied without a second tombstone", async () => {
    const id = await newItem("Tea", true);
    const firstOp = newOpId();
    await del(verified(A), clearReq(F1, id, firstOp));
    const again = await del(verified(B), clearReq(F1, id));
    assert.equal(again.data.deleteOpId, firstOp);
  });

  test("the unconditional delete is unchanged: it deletes an unchecked item", async () => {
    const id = await newItem("Jam", false);
    const res = await del(verified(A), plainDelete(F1, id));
    assert.equal(res.data.deleted, true);
    assert.equal(await listItem(F1, id), undefined);
  });

  test("mixed clear: purchased items go, an unchecked (unavailable) item stays", async () => {
    const bought1 = await newItem("Apples", true, "PRODUCE");
    const bought2 = await newItem("Yogurt", true, "DAIRY");
    const unavailable = await newItem("Saffron", false, "DRY");
    const results = [];
    for (const id of [bought1, bought2, unavailable]) {
      try {
        results.push((await del(verified(B), clearReq(F1, id))).data.deleted);
      } catch (err) {
        assert.ok(err instanceof DomainError && err.code === "ITEM_NOT_PURCHASED");
        results.push("KEPT");
      }
    }
    assert.deepEqual(results, [true, true, "KEPT"]);
    assert.equal(await listItem(F1, bought1), undefined);
    assert.equal(await listItem(F1, bought2), undefined);
    assert.equal((await listItem(F1, unavailable))?.["checked"], false);
  });

  test("only the named item is touched: a same-name item added meanwhile survives with its own identity", async () => {
    const original = await newItem("IV Drips", true);
    const added = newOpId();
    await add(verified(B), addReq(F1, added, "IV Drips"));
    await del(verified(A), clearReq(F1, original));
    assert.equal(await listItem(F1, original), undefined);
    const li = await listItem(F1, added);
    assert.equal(li?.["name"], "IV Drips");
    assert.equal(li?.["checked"], false);
  });

  test("household isolation: C cannot clear F1's items", async () => {
    const id = await newItem("Butter", true, "DAIRY");
    await expectDomainError(del(verified(C), clearReq(F1, id)), "NOT_FOUND");
    assert.ok(await listItem(F1, id));
    assert.ok(F2 !== F1);
  });
});

describe("atomicity: an uncheck racing a clear (x10)", () => {
  test("never both: the item is either kept unchecked (clear refused) or deleted (uncheck refused ITEM_DELETED)", async () => {
    for (let i = 0; i < 10; i++) {
      const id = await newItem(`Race ${i}`, true);
      const [clear, uncheck] = await Promise.allSettled([
        del(verified(A), clearReq(F1, id)),
        edit(verified(B), check(F1, id, false)),
      ]);
      const li = await listItem(F1, id);
      const s = await stored(F1, id);
      if (clear.status === "fulfilled") {
        assert.equal(s?.["deleted"], true, `run ${i}: clear committed`);
        assert.equal(li, undefined);
        assert.equal(uncheck.status, "rejected", `run ${i}: an uncheck after the delete must be refused`);
        assert.equal((uncheck as PromiseRejectedResult).reason.code, "ITEM_DELETED");
      } else {
        assert.equal((clear.reason as DomainError).code, "ITEM_NOT_PURCHASED", `run ${i}`);
        assert.equal(uncheck.status, "fulfilled");
        assert.equal(s?.["deleted"], false);
        assert.equal(li?.["checked"], false);
      }
    }
  });
});
