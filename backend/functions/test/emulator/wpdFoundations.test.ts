/**
 * WP-D foundational proofs (CM-WPD-IMPLEMENT-01 §5), against the Firestore emulator.
 *
 * F-1  Document instance identity: `updateTime` is stable across reads with no write, and changes
 *      after every committed change, so a leave-then-rejoin sequence that restores identical field
 *      values (ABA) is still detectable. `createTime` changes on delete-and-recreate.
 * F-2  Collection-group queries (`memberships` and `members`, `invitedBy == uid`, select().limit(1))
 *      are accepted inside a read-only transaction and observe the same snapshot as other reads.
 *
 * These are the assumptions R5 §5.3 and §6.1 rely on. If any of them fails, the design must change
 * (D-R4-1); the tests therefore assert the property directly rather than through WP-D code.
 */
import { strict as assert } from "node:assert";
import { beforeEach, describe, test } from "node:test";
import type { DocumentSnapshot, QueryDocumentSnapshot, Timestamp } from "firebase-admin/firestore";
import { clearFirestore, db, uniqueUid } from "../support/emulator.js";

const same = (a: Timestamp | undefined, b: Timestamp | undefined) => a !== undefined && b !== undefined && a.isEqual(b);

async function readEdgeInReadOnlyTx(path: string): Promise<DocumentSnapshot> {
  return db.runTransaction(async (tx) => tx.get(db.doc(path)), { readOnly: true });
}
async function queryEdgesInReadOnlyTx(uid: string): Promise<QueryDocumentSnapshot[]> {
  return db.runTransaction(async (tx) => (await tx.get(db.collection(`users/${uid}/memberships`))).docs, { readOnly: true });
}

describe("WP-D F-1: document instance identity (updateTime / createTime)", () => {
  beforeEach(clearFirestore);

  test("F-1a: updateTime and createTime are identical across read-only reads when nothing was written (document get and query)", async () => {
    const uid = uniqueUid("wpd");
    const path = `users/${uid}/memberships/famA`;
    await db.doc(path).set({ role: "MEMBER", state: "ACTIVE", joinedAt: 1 });
    const first = await readEdgeInReadOnlyTx(path);
    const second = await readEdgeInReadOnlyTx(path);
    const viaQuery = (await queryEdgesInReadOnlyTx(uid)).find((d) => d.id === "famA");
    assert.ok(first.updateTime && second.updateTime && viaQuery, "snapshots carry updateTime");
    assert.ok(same(first.updateTime, second.updateTime), "updateTime is stable without a write (get vs get)");
    assert.ok(same(first.updateTime, viaQuery.updateTime), "updateTime is identical for a document read and a query read");
    assert.ok(same(first.createTime, viaQuery.createTime), "createTime is identical for a document read and a query read");
  });

  test("F-1b: ABA: leave then re-join restores identical field values, yet updateTime differs and createTime is unchanged", async () => {
    const uid = uniqueUid("wpd");
    const path = `users/${uid}/memberships/famA`;
    const active = { role: "MEMBER", state: "ACTIVE", joinedAt: 1 };
    await db.doc(path).set(active);
    const before = await readEdgeInReadOnlyTx(path);
    await db.doc(path).update({ state: "REVOKED", endReason: "LEFT", revokedAt: 2 }); // leave (membersLeave.ts:61-63 shape)
    await db.doc(path).set(active); // re-join overwrites the same id (familySync.ts:497-498 shape), identical values
    const after = (await queryEdgesInReadOnlyTx(uid)).find((d) => d.id === "famA");
    assert.ok(after);
    assert.deepEqual(after.data(), before.data(), "ABA precondition: field values are identical after leave + re-join");
    assert.ok(!same(before.updateTime, after.updateTime), "updateTime differs after leave + re-join (ABA detectable)");
    assert.ok(same(before.createTime, after.createTime), "createTime unchanged when the document was never deleted");
  });

  test("F-1c: delete and recreate with identical values changes both createTime and updateTime", async () => {
    const uid = uniqueUid("wpd");
    const path = `users/${uid}/memberships/famA`;
    const doc = { role: "MEMBER", state: "ACTIVE", joinedAt: 1 };
    await db.doc(path).set(doc);
    const before = await readEdgeInReadOnlyTx(path);
    await db.doc(path).delete();
    await db.doc(path).set(doc);
    const after = await readEdgeInReadOnlyTx(path);
    assert.ok(!same(before.createTime, after.createTime), "createTime differs after delete and recreate");
    assert.ok(!same(before.updateTime, after.updateTime), "updateTime differs after delete and recreate");
  });

  test("F-1d (recorded behaviour): a write of identical data; the result is recorded, WP-D treats either outcome conservatively", async (t) => {
    const uid = uniqueUid("wpd");
    const path = `users/${uid}/memberships/famA`;
    const doc = { role: "MEMBER", state: "ACTIVE", joinedAt: 1 };
    await db.doc(path).set(doc);
    const before = await readEdgeInReadOnlyTx(path);
    await db.doc(path).set(doc);
    const after = await readEdgeInReadOnlyTx(path);
    const changed = !same(before.updateTime, after.updateTime);
    t.diagnostic(`identical-data write changed updateTime: ${changed}`);
    // Either way is safe: a change gives a conservative SCOPE_CHANGED; no change means nothing changed.
    assert.ok(typeof changed === "boolean");
  });
});

describe("WP-D F-2: collection-group queries inside a read-only transaction", () => {
  beforeEach(clearFirestore);

  test("F-2a: memberships and members collection-group invitedBy queries run inside runTransaction({readOnly:true}) and see the seeded residue", async () => {
    const subject = uniqueUid("wpd");
    const other = uniqueUid("wpd");
    await db.doc(`users/${other}/memberships/famA`).set({ role: "MEMBER", state: "ACTIVE", invitedBy: subject });
    await db.doc(`families/famA/members/${other}`).set({ role: "MEMBER", state: "ACTIVE", invitedBy: subject });
    const result = await db.runTransaction(
      async (tx) => {
        const edges = await tx.get(db.collectionGroup("memberships").where("invitedBy", "==", subject).select().limit(1));
        const members = await tx.get(db.collectionGroup("members").where("invitedBy", "==", subject).select().limit(1));
        return { edges: edges.size, members: members.size, edgePath: edges.docs[0]?.ref.path, readTime: edges.readTime };
      },
      { readOnly: true },
    );
    assert.equal(result.edges, 1, "collection-group memberships query returns the residue inside the read-only transaction");
    assert.equal(result.members, 1, "collection-group members query returns the residue inside the read-only transaction");
    assert.equal(result.edgePath, `users/${other}/memberships/famA`);
    assert.ok(result.readTime, "the query result carries the transaction read time");
  });

  test("F-2b: empty when no document names the uid; select() returns references without fields", async () => {
    const subject = uniqueUid("wpd");
    await db.doc(`users/${uniqueUid("wpd")}/memberships/famA`).set({ role: "MEMBER", state: "ACTIVE", invitedBy: null });
    const out = await db.runTransaction(
      async (tx) => {
        const q = await tx.get(db.collectionGroup("memberships").where("invitedBy", "==", subject).select().limit(1));
        const all = await tx.get(db.collectionGroup("memberships").select().limit(5));
        return { empty: q.empty, fieldsOfSelected: all.docs.map((d) => Object.keys(d.data()).length) };
      },
      { readOnly: true },
    );
    assert.equal(out.empty, true, "no residue gives an empty result, not an error");
    assert.deepEqual(out.fieldsOfSelected, [0], "select() with no fields returns references only");
  });

  test("F-2c: a read-only transaction refuses writes (the runtime enforces read-only)", async () => {
    await assert.rejects(
      db.runTransaction(async (tx) => {
        tx.set(db.doc("probe/x"), { a: 1 });
      }, { readOnly: true }),
      "a write inside a read-only transaction is rejected",
    );
    assert.equal((await db.doc("probe/x").get()).exists, false, "nothing was written");
  });
});
