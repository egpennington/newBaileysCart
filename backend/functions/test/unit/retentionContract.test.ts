/**
 * D1: BC-RET-01. Operation Packraft age rule and the `operationCreatedAtMs` contract field
 * (PL-PP-WP03-103), the idempotency-cleanup gate (PL-PP-WP03-104) and the structural guarantee that no
 * retention category can select shopping-list items (Operation Detector, PL-PP-WP03-99).
 */
import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { DomainError, ERROR_SPECS } from "../../src/contract/errors.js";
import { parseItemAddRequest, parseItemDeleteRequest, parseItemEditRequest, parseItemUndoDeleteRequest } from "../../src/contract/validate.js";
import { OPERATION_FUTURE_TOLERANCE_MS, OPERATION_MAX_AGE_MS, checkOperationAge } from "../../src/domain/operationAge.js";
import { IDEMPOTENCY_RETENTION_MS } from "../../src/persistence/idempotency.js";
import {
  IDEMPOTENCY_CLEANUP_ENABLED,
  INVITE_DELETE_AFTER_EXPIRY_MS,
  LIFECYCLE_RECORD_RETENTION_MS,
  SWEEP_CATEGORIES,
  SWEEP_COLLECTIONS,
  TOKEN_DELETE_AFTER_EXPIRY_MS,
  activeSweepCategories,
} from "../../src/workers/retentionWorkers.js";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 14, 12, 0, 0, 0);
const base = {
  apiVersion: "v0.4",
  opId: "3f1c2a9e-8b7d-4e6f-9a1b-2c3d4e5f6a7b",
  familyId: "fam0123456789abcdef0123",
  familyEpoch: 1,
  itemId: "5d2b1c3a-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
  operationCreatedAtMs: NOW,
};
const requests: [string, (d: unknown) => unknown, Record<string, unknown>][] = [
  ["items.add", parseItemAddRequest, { ...base, name: "Milk", category: "DAIRY" }],
  ["items.edit", parseItemEditRequest, { ...base, patch: { checked: true } }],
  ["items.delete", parseItemDeleteRequest, { ...base }],
  ["items.delete ifChecked", parseItemDeleteRequest, { ...base, ifChecked: true }],
  ["items.undoDelete", parseItemUndoDeleteRequest, { ...base, deleteOpId: "6e2b1c3a-4e5f-4a6b-8c7d-9e0f1a2b3c4d" }],
];

function rejects(parse: (d: unknown) => unknown, data: unknown, reason: string): void {
  assert.throws(() => parse(data), (err: unknown) => {
    assert.ok(err instanceof DomainError);
    assert.equal(err.code, "VALIDATION_FAILED");
    assert.deepEqual(err.details, { field: "operationCreatedAtMs", reason });
    return true;
  });
}

describe("operation age rule (Operation Packraft)", () => {
  test("constants are the contract values: 21 days and 1 hour (PL F-1)", () => {
    assert.equal(OPERATION_MAX_AGE_MS, 21 * DAY);
    assert.equal(OPERATION_MAX_AGE_MS, 1_814_400_000);
    assert.equal(OPERATION_FUTURE_TOLERANCE_MS, 3_600_000);
    assert.equal(OPERATION_FUTURE_TOLERANCE_MS, 60 * 60 * 1000);
  });
  test("10 days and 21 days minus 1 ms are OK; exactly 21 days and older are EXPIRED (NC-268 boundary)", () => {
    assert.equal(checkOperationAge(NOW - 10 * DAY, NOW), "OK");
    assert.equal(checkOperationAge(NOW - OPERATION_MAX_AGE_MS + 1, NOW), "OK");
    assert.equal(checkOperationAge(NOW - OPERATION_MAX_AGE_MS, NOW), "EXPIRED");
    assert.equal(checkOperationAge(NOW - 38 * DAY, NOW), "EXPIRED");
  });
  test("just under 1 hour ahead and exactly 1 hour ahead are OK; more is FUTURE (PL F-1)", () => {
    assert.equal(checkOperationAge(NOW + OPERATION_FUTURE_TOLERANCE_MS - 1, NOW), "OK");
    assert.equal(checkOperationAge(NOW + 10 * 60 * 1000, NOW), "OK"); // the old 5-minute limit no longer refuses
    assert.equal(checkOperationAge(NOW + OPERATION_FUTURE_TOLERANCE_MS, NOW), "OK");
    assert.equal(checkOperationAge(NOW + OPERATION_FUTURE_TOLERANCE_MS + 1, NOW), "FUTURE");
    assert.equal(checkOperationAge(NOW + 2 * 60 * 60 * 1000, NOW), "FUTURE");
  });
  test("the tolerance changes nothing at the 21-day boundary", () => {
    assert.equal(checkOperationAge(NOW - OPERATION_MAX_AGE_MS + 1, NOW), "OK");
    assert.equal(checkOperationAge(NOW - OPERATION_MAX_AGE_MS, NOW), "EXPIRED");
  });
  test("the expiry window ends well before idempotency records may be cleaned up (21 < 37 days)", () => {
    assert.ok(OPERATION_MAX_AGE_MS + OPERATION_FUTURE_TOLERANCE_MS < IDEMPOTENCY_RETENTION_MS);
  });
  test("OPERATION_EXPIRED is terminal (never retried automatically)", () => {
    assert.equal(ERROR_SPECS.OPERATION_EXPIRED.retryable, false);
    assert.equal(ERROR_SPECS.OPERATION_EXPIRED.canonical, "failed-precondition");
  });
});

describe("operationCreatedAtMs on every item mutation", () => {
  for (const [name, parse, data] of requests) {
    test(`${name}: required, a positive safe integer, and part of the request (hash input)`, () => {
      const parsed = parse(data) as { request: { operationCreatedAtMs: number }; raw: Record<string, unknown> };
      assert.equal(parsed.request.operationCreatedAtMs, NOW);
      assert.equal(parsed.raw["operationCreatedAtMs"], NOW);
      const { operationCreatedAtMs: _omit, ...missing } = data;
      rejects(parse, missing, "MISSING");
      for (const bad of ["1765000000000", 1.5, 0, -1, null, Number.MAX_SAFE_INTEGER + 1]) rejects(parse, { ...data, operationCreatedAtMs: bad }, "MALFORMED");
    });
  }
});

describe("idempotency cleanup gate (P-6)", () => {
  test("ON since RET-S7: the hourly tick sweeps idempotency first (NC-288 detector)", () => {
    assert.equal(IDEMPOTENCY_CLEANUP_ENABLED, true, "RET-S7 activates idempotency cleanup");
    assert.deepEqual(activeSweepCategories(), ["idempotency", "invites", "confirmationTokens", "previewThrottles", "publicThrottles"]);
  });
  test("when explicitly disabled, idempotency is not swept", () => {
    assert.deepEqual(activeSweepCategories(false), ["invites", "confirmationTokens", "previewThrottles", "publicThrottles"]);
  });
  test("an operation that can still be accepted is always younger than its record's retention", () => {
    assert.ok(OPERATION_MAX_AGE_MS + OPERATION_FUTURE_TOLERANCE_MS < IDEMPOTENCY_RETENTION_MS);
  });
});

describe("retention timing (D-2, D-L1)", () => {
  test("invites 7 days, tokens 1 day after expiry; idempotency at retainUntil; closed families 400 days", () => {
    assert.equal(INVITE_DELETE_AFTER_EXPIRY_MS, 7 * DAY);
    assert.equal(TOKEN_DELETE_AFTER_EXPIRY_MS, DAY);
    assert.equal(SWEEP_CATEGORIES.idempotency.field, "retainUntil");
    assert.equal(SWEEP_CATEGORIES.idempotency.afterMs, 0);
    assert.equal(LIFECYCLE_RECORD_RETENTION_MS, 400 * DAY);
  });
});

describe("Operation Detector: no retention category can select shopping items (NC-277 detector)", () => {
  test("the swept collections are exactly the four approved ones plus WP-A Slice 1 publicThrottles", () => {
    assert.deepEqual([...SWEEP_COLLECTIONS].sort(), ["confirmationTokens", "idempotency", "invitePreviewThrottles", "invites", "publicThrottles"]);
  });
  test("no category names a shopping-list collection or an item field", () => {
    for (const spec of Object.values(SWEEP_CATEGORIES)) {
      assert.equal(/items|listItems|listMeta|families/i.test(spec.collection), false, spec.collection);
    }
  });
});
