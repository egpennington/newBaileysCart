import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DomainError, ERROR_SPECS } from "../../src/contract/errors.js";
import { parseAccountDeleteRequest, parseFamilyMutation, parseMemberRemoveRequest } from "../../src/contract/validate.js";
import { MEMBER_REF_LENGTH, memberRefFor } from "../../src/domain/memberRef.js";
import { ACCOUNT_CLEANUP_TARGET_MS, DELETED_ACCOUNT_GUARD_MS, completedRecordDoc, deletionRecordId, firebaseAuthPort, pendingRecordDoc } from "../../src/persistence/accountDeletion.js";
import { PURGE_TARGET_MS, purgeJobDoc } from "../../src/persistence/lifecycleStore.js";

// BC-PLAY-READY-01 R2 (A3-PLAY R2 amendment; PL-PP-WP03-55, -56): request shapes and pure helpers.
const V = "v0.4";
const OP = "6f1c2b9e-1a2b-4c3d-8e9f-0a1b2c3d4e5f";
const rejects = (fn: () => unknown, reason: string) =>
  assert.throws(fn, (e: unknown) => e instanceof DomainError && e.code === "VALIDATION_FAILED" && (e.details as { reason?: string }).reason === reason);

describe("members.leave request (the families.restore shape)", () => {
  test("needs opId, familyId and familyEpoch; nothing else", () => {
    assert.equal(parseFamilyMutation({ apiVersion: V, opId: OP, familyId: "abc", familyEpoch: 1 }).request.familyId, "abc");
    rejects(() => parseFamilyMutation({ apiVersion: V, opId: OP, familyId: "abc", familyEpoch: 1, uid: "x" }), "UNKNOWN_FIELD");
  });
});

describe("members.remove request", () => {
  const ok = { apiVersion: V, opId: OP, familyId: "abc", familyEpoch: 1, memberRef: "A".repeat(22) };
  test("takes an opaque 22-character memberRef, never a uid", () => {
    assert.equal(parseMemberRemoveRequest(ok).request.memberRef, "A".repeat(22));
    rejects(() => parseMemberRemoveRequest({ ...ok, memberRef: undefined }), "MISSING");
    rejects(() => parseMemberRemoveRequest({ ...ok, memberRef: "short" }), "MALFORMED");
    rejects(() => parseMemberRemoveRequest({ ...ok, memberRef: "A".repeat(21) + "/" }), "MALFORMED");
    rejects(() => parseMemberRemoveRequest({ ...ok, memberUid: "u1" }), "UNKNOWN_FIELD");
  });
});

describe("account.delete request", () => {
  test("is {apiVersion, opId} only: the account is always the caller's", () => {
    assert.equal(parseAccountDeleteRequest({ apiVersion: V, opId: OP }).opId, OP);
    rejects(() => parseAccountDeleteRequest({ apiVersion: V }), "MISSING");
    rejects(() => parseAccountDeleteRequest({ apiVersion: V, opId: OP, uid: "someone-else" }), "UNKNOWN_FIELD");
  });
});

describe("memberRef", () => {
  test("is opaque, per family and per membership instance, and never contains the uid", () => {
    const ref = memberRefFor("famA", "uid-joe", 1000);
    assert.equal(ref.length, MEMBER_REF_LENGTH);
    assert.match(ref, /^[A-Za-z0-9_-]{22}$/);
    assert.ok(!ref.includes("uid-joe"));
    assert.equal(memberRefFor("famA", "uid-joe", 1000), ref, "deterministic");
    assert.notEqual(memberRefFor("famB", "uid-joe", 1000), ref, "differs per family");
    assert.notEqual(memberRefFor("famA", "uid-joe", 2000), ref, "differs after re-joining");
    assert.notEqual(memberRefFor("famA", "uid-ann", 1000), ref);
  });
});

describe("deletion records and targets (PL R-1, R-4)", () => {
  test("targets are 24 hours; the guard outlives a 1-hour ID token", () => {
    assert.equal(PURGE_TARGET_MS, 24 * 3_600_000);
    assert.equal(ACCOUNT_CLEANUP_TARGET_MS, 24 * 3_600_000);
    assert.ok(DELETED_ACCOUNT_GUARD_MS > 3_600_000);
  });
  test("the record id is a hash, not the uid; a completed record holds nothing identifying", () => {
    const id = deletionRecordId("uid-joe");
    assert.match(id, /^[0-9a-f]{64}$/);
    assert.ok(!id.includes("uid-joe"));
    const pending = pendingRecordDoc("uid-joe", ["f2", "f1"], null, 0);
    assert.deepEqual(pending["familyIds"], ["f1", "f2"]);
    assert.equal(pending["state"], "PENDING");
    const done = completedRecordDoc(undefined, 0);
    assert.deepEqual(Object.keys(done).sort(), ["completedAt", "guardUntil", "requestedAt", "schemaVersion", "state"]);
    assert.ok(!JSON.stringify(done).includes("uid-joe"));
  });
  test("a purge job starts PENDING, due now, with a 24-hour target", () => {
    const job = purgeJobDoc("f1", 1000);
    assert.equal(job["state"], "PENDING");
    assert.equal((job["dueBy"] as { toMillis(): number }).toMillis(), 1000 + PURGE_TARGET_MS);
    assert.equal((job["nextAttemptAt"] as { toMillis(): number }).toMillis(), 1000);
  });
});

describe("Auth port", () => {
  test("a missing user counts as done; any other error propagates", async () => {
    const calls: string[] = [];
    const missing = Object.assign(new Error("gone"), { code: "auth/user-not-found" });
    const port = firebaseAuthPort({
      updateUser: async () => { calls.push("update"); throw missing; },
      revokeRefreshTokens: async () => { calls.push("revoke"); },
      deleteUser: async () => { calls.push("delete"); throw missing; },
    });
    await port.disable("u");
    await port.remove("u");
    assert.deepEqual(calls, ["update", "delete"]);
    const broken = firebaseAuthPort({
      updateUser: async () => undefined,
      revokeRefreshTokens: async () => { throw Object.assign(new Error("x"), { code: "auth/internal-error" }); },
      deleteUser: async () => undefined,
    });
    await assert.rejects(broken.disable("u"));
  });
});

describe("R2 error codes", () => {
  test("are non-retryable with fixed transport messages", () => {
    for (const code of ["OWNER_CANNOT_LEAVE", "MEMBER_NOT_FOUND", "CANNOT_REMOVE_OWNER", "RECENT_SIGN_IN_REQUIRED", "ACCOUNT_DELETION_BLOCKED"] as const) {
      assert.equal(ERROR_SPECS[code].retryable, false, code);
    }
  });
});
