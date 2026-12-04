import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PREVIEW_LIMIT, PREVIEW_WINDOW_MS, attemptsInWindow } from "../../src/commands/invitesPreview.js";
import { DomainError } from "../../src/contract/errors.js";
import { parseInvitePreviewRequest, parseMembersListRequest, parseSetProfileRequest } from "../../src/contract/validate.js";

// BC-PLAY-READY-01 R1b (A3-PLAY subset; PL-PP-WP03-52): request shapes are strict.
const V = "v0.4";
const OP = "6f1c2b9e-1a2b-4c3d-8e9f-0a1b2c3d4e5f";
const rejects = (fn: () => unknown, reason: string) =>
  assert.throws(fn, (e: unknown) => e instanceof DomainError && e.code === "VALIDATION_FAILED" && (e.details as { reason?: string }).reason === reason);

describe("account.setProfile request", () => {
  test("a display name is required and limited to 50 characters", () => {
    assert.equal(parseSetProfileRequest({ apiVersion: V, opId: OP, payload: { displayName: " Joe " } }).request.payload.displayName, "Joe");
    rejects(() => parseSetProfileRequest({ apiVersion: V, opId: OP, payload: {} }), "MISSING");
    rejects(() => parseSetProfileRequest({ apiVersion: V, opId: OP, payload: { displayName: "x".repeat(51) } }), "TOO_LONG");
    rejects(() => parseSetProfileRequest({ apiVersion: V, payload: { displayName: "Joe" } }), "MISSING");
    rejects(() => parseSetProfileRequest({ apiVersion: V, opId: OP, payload: { displayName: "Joe", role: "OWNER" } }), "UNKNOWN_FIELD");
  });
});

describe("members.list request", () => {
  test("needs a well-formed family ID and accepts nothing else", () => {
    assert.equal(parseMembersListRequest({ apiVersion: V, familyId: "abcDEF123" }).familyId, "abcDEF123");
    rejects(() => parseMembersListRequest({ apiVersion: V, familyId: "a/b" }), "MALFORMED");
    rejects(() => parseMembersListRequest({ apiVersion: V, familyId: "abc", uid: "x" }), "UNKNOWN_FIELD");
  });
});

describe("invites.preview request", () => {
  test("needs a normalized 16-character code", () => {
    assert.equal(parseInvitePreviewRequest({ apiVersion: V, code: "0123456789ABCDEF".replace(/[ILOU]/g, "0") }).code.length, 16);
    rejects(() => parseInvitePreviewRequest({ apiVersion: V, code: "0123-4567-89AB-CDEF" }), "MALFORMED");
    rejects(() => parseInvitePreviewRequest({ apiVersion: V, code: "0123456789abcdef" }), "MALFORMED");
    rejects(() => parseInvitePreviewRequest({ apiVersion: V }), "MISSING");
    rejects(() => parseInvitePreviewRequest({ apiVersion: V, code: "0000000000000000", familyId: "x" }), "UNKNOWN_FIELD");
  });
});

describe("invites.preview rate-limit window", () => {
  test(`${PREVIEW_LIMIT} attempts per ${PREVIEW_WINDOW_MS / 60_000} minutes; old, future and malformed entries do not count`, () => {
    assert.equal(PREVIEW_LIMIT, 10);
    assert.equal(PREVIEW_WINDOW_MS, 3_600_000);
    const now = 10_000_000;
    assert.deepEqual(attemptsInWindow([now - PREVIEW_WINDOW_MS, now - PREVIEW_WINDOW_MS + 1, now, now + 1, "x", 1.5], now), [now - PREVIEW_WINDOW_MS + 1, now]);
    assert.deepEqual(attemptsInWindow(undefined, now), []);
  });
});
