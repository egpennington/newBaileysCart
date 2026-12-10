/**
 * BC-R4b F-1 (PL rules 1-6, register v1.27; PL-PP-WP03-70, D1): account.delete can only ever delete the
 * caller's own account. The request has no field that names another user, a family or a member, so
 * personal deletion can't be pointed at someone else. NC-202 detector.
 */
import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { DomainError } from "../../src/contract/errors.js";
import { parseAccountDeleteRequest } from "../../src/contract/validate.js";

const V = "v0.4";
const OP = "6f1c2b9e-1a2b-4c3d-8e9f-0a1b2c3d4e5f";
const rejectsUnknown = (data: unknown, field: string) =>
  assert.throws(
    () => parseAccountDeleteRequest(data),
    (e: unknown) => e instanceof DomainError && e.code === "VALIDATION_FAILED" && (e.details as { reason?: string }).reason === "UNKNOWN_FIELD",
    `account.delete must refuse "${field}"`,
  );

describe("F-1: account.delete names no target (NC-202 detector)", () => {
  test("the only accepted request is {apiVersion, opId}", () => {
    assert.deepEqual(parseAccountDeleteRequest({ apiVersion: V, opId: OP }), { apiVersion: V, opId: OP });
  });

  for (const field of ["uid", "targetUid", "userId", "ownerUid", "memberUid", "memberRef", "email", "familyId", "familyEpoch", "payload"]) {
    test(`refuses a "${field}" field`, () => {
      rejectsUnknown({ apiVersion: V, opId: OP, [field]: field === "familyEpoch" ? 1 : "someone-else" }, field);
    });
  }
});
