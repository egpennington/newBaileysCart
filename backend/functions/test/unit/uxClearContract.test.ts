/** D1: BC-UX-01 contract amendment: `items.delete` `ifChecked` and ITEM_NOT_PURCHASED (WP03-89). */
import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { DomainError, ERROR_SPECS } from "../../src/contract/errors.js";
import { parseItemDeleteRequest } from "../../src/contract/validate.js";

const base = {
  apiVersion: "v0.4",
  opId: "3f1c2a9e-8b7d-4e6f-9a1b-2c3d4e5f6a7b",
  familyId: "fam0123456789abcdef0123",
  familyEpoch: 1,
  itemId: "5d2b1c3a-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
  operationCreatedAtMs: 1_765_000_000_000,
};

function rejectsField(data: unknown, field: string): void {
  assert.throws(() => parseItemDeleteRequest(data), (err: unknown) => {
    assert.ok(err instanceof DomainError);
    assert.equal(err.code, "VALIDATION_FAILED");
    assert.equal((err.details as { field?: string } | undefined)?.field, field);
    return true;
  });
}

describe("items.delete ifChecked", () => {
  test("absent: the unconditional delete of API v0.4", () => {
    assert.equal(parseItemDeleteRequest(base).request.ifChecked, false);
  });
  test("true: a conditional delete, and it is part of the request hash input", () => {
    const parsed = parseItemDeleteRequest({ ...base, ifChecked: true });
    assert.equal(parsed.request.ifChecked, true);
    assert.equal(parsed.raw["ifChecked"], true);
  });
  for (const bad of [false, "true", 1, null, {}]) {
    test(`only the literal true is accepted: ${JSON.stringify(bad)}`, () => rejectsField({ ...base, ifChecked: bad }, "ifChecked"));
  }
  test("unknown fields are still rejected (no delete by name or category)", () => {
    rejectsField({ ...base, ifChecked: true, name: "Milk" }, "name");
    rejectsField({ ...base, ifChecked: true, category: "DAIRY" }, "category");
  });
});

describe("ITEM_NOT_PURCHASED", () => {
  test("failed-precondition and not retryable, so a client never retries it", () => {
    assert.deepEqual(
      { canonical: ERROR_SPECS.ITEM_NOT_PURCHASED.canonical, retryable: ERROR_SPECS.ITEM_NOT_PURCHASED.retryable },
      { canonical: "failed-precondition", retryable: false },
    );
  });
});
