/**
 * BC-DEL-02 D1: the pure decisions inside the reverse-membership attribution cleanup.
 * - purgeEdgeUpdate (C-1): what one reverse edge needs when its family is purged.
 * - shouldClearAttribution (C-6, R2): the in-transaction apply decision (document still exists and
 *   still carries the attribution seen at selection).
 * - familyCategory (C-6, R2): the reporting category only (eligibility no longer depends on it).
 * - isFamilyMemberPath (C-6, R2): only families/{familyId}/members/{uid} is a member document.
 * - isReverseEdgePath (C-3, C-6): only users/{uid}/memberships/{familyId} is ever written.
 * Persistence, transactions and concurrency are D2 (test/emulator/del02ReverseMembership.test.ts).
 */
import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import { familyCategory, isFamilyMemberPath, shouldClearAttribution } from "../../src/ops/scrubReverseEdges.js";
import { ATTRIBUTION_PAGE, isReverseEdgePath } from "../../src/persistence/accountDeletion.js";
import { purgeEdgeUpdate } from "../../src/workers/deletionWorkers.js";

const ENDED = { state: "REVOKED", endReason: "FAMILY_DELETED", revokedAt: Timestamp.fromMillis(1) } as const;

describe("BC-DEL-02 C-1 purgeEdgeUpdate", () => {
  test("an ACTIVE edge with attribution: ended and attribution removed, in one update", () => {
    assert.deepEqual(purgeEdgeUpdate({ state: "ACTIVE", invitedBy: "owner-uid" }, ENDED), { invitedBy: null, ...ENDED });
  });
  test("an ended edge (any state) with attribution: attribution removed, lifecycle fields untouched", () => {
    for (const state of ["REVOKED", "LEFT", "REMOVED", "SOMETHING_ELSE"]) {
      assert.deepEqual(purgeEdgeUpdate({ state, invitedBy: "owner-uid" }, ENDED), { invitedBy: null }, state);
    }
  });
  test("an ACTIVE edge without attribution (the owner's own edge, or a post-C-4 edge): ended only", () => {
    assert.deepEqual(purgeEdgeUpdate({ state: "ACTIVE", invitedBy: undefined }, ENDED), { ...ENDED });
    assert.deepEqual(purgeEdgeUpdate({ state: "ACTIVE", invitedBy: null }, ENDED), { ...ENDED });
  });
  test("an ended edge with no attribution needs no write (idempotent retry)", () => {
    assert.equal(purgeEdgeUpdate({ state: "REVOKED", invitedBy: null }, ENDED), null);
    assert.equal(purgeEdgeUpdate({ state: "REVOKED", invitedBy: undefined }, ENDED), null);
  });
  test("any non-null attribution value is removed, not only strings naming a uid", () => {
    for (const v of ["", "x", 0, false, {}]) assert.deepEqual(purgeEdgeUpdate({ state: "REVOKED", invitedBy: v }, ENDED), { invitedBy: null }, JSON.stringify(v));
  });
});

describe("BC-DEL-02 C-6 (R2) shouldClearAttribution", () => {
  test("clears only a document that still exists and still carries exactly the attribution seen at selection", () => {
    assert.equal(shouldClearAttribution({ exists: true, invitedBy: "owner-uid" }, "owner-uid"), true);
  });
  test("a document deleted since selection is never cleared (so never recreated)", () => {
    assert.equal(shouldClearAttribution({ exists: false, invitedBy: undefined }, "owner-uid"), false);
  });
  test("an attribution changed or already cleared since selection is left alone", () => {
    assert.equal(shouldClearAttribution({ exists: true, invitedBy: "someone-else" }, "owner-uid"), false);
    assert.equal(shouldClearAttribution({ exists: true, invitedBy: null }, "owner-uid"), false);
    assert.equal(shouldClearAttribution({ exists: true, invitedBy: undefined }, "owner-uid"), false);
  });
  test("a null or missing selection value never clears", () => {
    assert.equal(shouldClearAttribution({ exists: true, invitedBy: null }, null), false);
    assert.equal(shouldClearAttribution({ exists: true, invitedBy: undefined }, undefined), false);
  });
});

describe("BC-DEL-02 C-6 (R2) familyCategory (reporting only)", () => {
  test("absent, purged, not-yet-purged and live families", () => {
    assert.equal(familyCategory({ exists: false, lifecycleState: undefined, contentPurgedAt: undefined }), "absent");
    assert.equal(familyCategory({ exists: true, lifecycleState: "DELETION_PENDING", contentPurgedAt: Timestamp.fromMillis(5) }), "purged");
    assert.equal(familyCategory({ exists: true, lifecycleState: "DELETION_PENDING", contentPurgedAt: undefined }), "deletionPending");
    for (const st of ["ACTIVE", "CLOSING", "UNENTITLED_AWAITING_PAYMENT", "CLOSURE_PENDING_BILLING", undefined]) {
      assert.equal(familyCategory({ exists: true, lifecycleState: st, contentPurgedAt: undefined }), "live", String(st));
    }
  });
});

describe("BC-DEL-02 C-6 (R2) isFamilyMemberPath", () => {
  test("only families/{familyId}/members/{uid} is a member document", () => {
    assert.equal(isFamilyMemberPath("families/f1/members/u1"), true);
    for (const p of ["users/u1/memberships/f1", "families/f1/members", "families/f1/members/u1/x/y", "x/families/f1/members/u1", "families//members/u1"]) {
      assert.equal(isFamilyMemberPath(p), false, p);
    }
  });
});

describe("BC-DEL-02 isReverseEdgePath and paging", () => {
  test("only users/{uid}/memberships/{familyId} is a reverse edge", () => {
    assert.equal(isReverseEdgePath("users/u1/memberships/f1"), true);
    for (const p of ["families/f1/memberships/x", "users/u1/memberships", "users/u1/memberships/f1/extra/y", "x/users/u1/memberships/f1", "users//memberships/f1"]) {
      assert.equal(isReverseEdgePath(p), false, p);
    }
  });
  test("the production page size is bounded well inside one request", () => {
    assert.ok(Number.isInteger(ATTRIBUTION_PAGE) && ATTRIBUTION_PAGE > 0 && ATTRIBUTION_PAGE <= 400);
  });
});
