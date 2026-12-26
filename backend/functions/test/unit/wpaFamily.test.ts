/**
 * WP-A family participation Slice 1 (spec r3): the age screen, request validation, hashing and the
 * unauthenticated adapter. Pure functions; no emulator.
 */
import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { HttpsError } from "firebase-functions/v2/https";
import { publicContext, runPublicCallable } from "../../src/callable/adapter.js";
import { inviteCodeHash } from "../../src/commands/familySync.js";
import { DomainError } from "../../src/contract/errors.js";
import { parseAccountRegisterRequest, parseChildInviteRequest, parseChildRedeemRequest, parseChildRefRequest } from "../../src/contract/validate.js";
import { ageBandOf, assertNotChildAccount } from "../../src/domain/ageBand.js";
import { ageVerdict } from "../../src/domain/ageScreen.js";
import { emulatorKeyRing } from "../../src/eligibility/keys.js";
import { NO_CONSENT_METHODS, emailHashOf, emailMatches, loadChildEmailKeys, setupCodeHash } from "../../src/persistence/childRecords.js";
import { CHILD_EMAIL_KEYRING_CONFIG, childEmailKeyRingFromSecrets, emulatorChildEmailKeyRing } from "../../src/eligibility/childEmailKeys.js";

const OP = "3f1c2a9e-8b7d-4e6f-9a1b-2c3d4e5f6a7b";
const at = (y: number, m: number, d: number, h = 12) => Date.UTC(y, m - 1, d, h, 0, 0, 0);

describe("ageVerdict: CM-FAM-01 boundaries at UTC-12", () => {
  const cases: [string, number, string][] = [
    ["18th birthday today (UTC-12 date)", at(2026, 12, 22, 12), "ADULT"],
    ["18th birthday is tomorrow", at(2026, 12, 21, 12), "UNDER_18"],
    ["18th birthday yesterday", at(2026, 12, 23, 12), "ADULT"],
    ["UTC already the birthday but UTC-12 is not", at(2026, 12, 22, 11), "UNDER_18"],
  ];
  for (const [label, now, want] of cases) test(label, () => assert.equal(ageVerdict("2008-12-22", now), want));
  test("29 February counts as 1 March in non-leap years", () => {
    assert.equal(ageVerdict("2008-02-29", at(2026, 2, 28, 23)), "UNDER_18");
    assert.equal(ageVerdict("2008-02-29", at(2026, 3, 1, 12)), "ADULT");
    assert.equal(ageVerdict("2008-02-29", at(2026, 3, 1, 11)), "UNDER_18", "still 28 February at UTC-12");
  });
  test("future dates (beyond UTC+14) and more than 120 years ago are INVALID", () => {
    const now = at(2026, 12, 22, 12);
    assert.equal(ageVerdict("2026-12-23", now), "UNDER_18", "already 23 December at UTC+14");
    assert.equal(ageVerdict("2026-12-24", now), "INVALID");
    assert.equal(ageVerdict("1906-12-22", now), "ADULT");
    assert.equal(ageVerdict("1906-12-21", now), "INVALID");
  });
  test("malformed or impossible dates are INVALID", () => {
    for (const bad of ["2008-02-30", "2007-02-29", "2008-2-1", "08-12-22", "2008-13-01", "2008-00-10", "", 2008, null, "2008-12-22T00:00"]) {
      assert.equal(ageVerdict(bad, at(2026, 12, 22)), "INVALID", String(bad));
    }
  });
});

describe("request validation never echoes the date of birth or password", () => {
  const reg = { apiVersion: "v0.4", opId: OP, dateOfBirth: "2001-01-01", email: "A@Example.com ", password: "secret-pass" };
  test("account.register parses strictly and normalizes the email", () => {
    const r = parseAccountRegisterRequest(reg);
    assert.equal(r.email, "a@example.com");
    for (const extra of [{ uid: "x" }, { ageBand: "ADULT" }, { emailVerified: true }]) {
      assert.throws(() => parseAccountRegisterRequest({ ...reg, ...extra }), (e: DomainError) => e.code === "VALIDATION_FAILED" && e.details["reason"] === "UNKNOWN_FIELD");
    }
  });
  test("a failure names only the field and reason", () => {
    for (const [patch, field] of [[{ password: "short" }, "password"], [{ password: "x".repeat(129) }, "password"], [{ email: "nope" }, "email"], [{ dateOfBirth: 20010101 }, "dateOfBirth"]] as const) {
      try {
        parseAccountRegisterRequest({ ...reg, ...patch });
        assert.fail("expected rejection");
      } catch (e) {
        assert.ok(e instanceof DomainError);
        assert.equal(e.details["field"], field);
        const text = JSON.stringify(e.details);
        assert.ok(!text.includes("secret-pass") && !text.includes("2001") && !text.includes("short"), text);
      }
    }
  });
  test("children.invite requires the guardian declaration and a known age group", () => {
    const inv = { apiVersion: "v0.4", opId: OP, familyId: "F1", familyEpoch: 1, childName: "Maya", email: "m@example.com", ageGroup: "TEEN_13_17", guardianDeclaration: true };
    assert.equal(parseChildInviteRequest(inv).request.ageGroup, "TEEN_13_17");
    assert.throws(() => parseChildInviteRequest({ ...inv, guardianDeclaration: false }), (e: DomainError) => e.details["field"] === "guardianDeclaration");
    assert.throws(() => parseChildInviteRequest({ ...inv, ageGroup: "CHILD_10" }), (e: DomainError) => e.details["field"] === "ageGroup");
    assert.throws(() => parseChildInviteRequest({ ...inv, ageGroup: "ADULT" }), (e: DomainError) => e.details["field"] === "ageGroup");
    assert.throws(() => parseChildInviteRequest({ ...inv, dateOfBirth: "2014-01-01" }), (e: DomainError) => e.details["reason"] === "UNKNOWN_FIELD", "no birth date for a child");
  });
  test("children.redeem and child references are strict", () => {
    assert.equal(parseChildRedeemRequest({ apiVersion: "v0.4", opId: OP, code: "ABCDEFGHJKMNPQRS", email: "m@example.com", password: "xxxxxxxx" }).code, "ABCDEFGHJKMNPQRS");
    assert.throws(() => parseChildRedeemRequest({ apiVersion: "v0.4", opId: OP, code: "abc", email: "m@example.com", password: "xxxxxxxx" }));
    assert.throws(() => parseChildRefRequest({ apiVersion: "v0.4", opId: OP, childRef: "consents/abc" }), (e: DomainError) => e.details["field"] === "childRef");
  });
});

describe("hashing, consent policy and age bands", () => {
  test("setup codes and invitation codes never share a hash", () => {
    assert.notEqual(setupCodeHash("ABCDEFGHJKMNPQRS"), inviteCodeHash("ABCDEFGHJKMNPQRS"));
  });
  test("D1: the child-email hash uses its own key, never the eligibility key", () => {
    const child = emulatorChildEmailKeyRing("demo-x");
    const elig = emulatorKeyRing("demo-x");
    assert.notDeepEqual(child.keys[0]!.material, elig.keys[0]!.material);
    assert.notEqual(emailHashOf(child, "m@example.com"), emailHashOf(elig, "m@example.com"));
    assert.deepEqual(CHILD_EMAIL_KEYRING_CONFIG, { primary: "k1", keys: [{ id: "k1", secret: "CHILD_EMAIL_HMAC_K1" }] });
    assert.throws(() => emulatorChildEmailKeyRing("penningtonlabs-baileyscart"), /only for demo- projects/);
    assert.throws(() => loadChildEmailKeys(undefined), (e: DomainError) => e.code === "INTERNAL", "no keyring: fail closed");
    assert.throws(() => loadChildEmailKeys(() => childEmailKeyRingFromSecrets(() => "")), (e: DomainError) => e.code === "INTERNAL", "empty secret: fail closed");
  });
  test("the email hash is keyed, matches only its own email, and fails closed on an unknown key", () => {
    const ring = emulatorChildEmailKeyRing("demo-x");
    const h = emailHashOf(ring, "m@example.com");
    assert.match(h, /^k1\./);
    assert.ok(emailMatches(ring, h, "m@example.com"));
    assert.ok(!emailMatches(ring, h, "n@example.com"));
    assert.ok(!emailMatches(ring, `k9.${h.slice(3)}`, "m@example.com"));
    assert.ok(!emailMatches(ring, null, "m@example.com"));
    assert.notEqual(h, emailHashOf(emulatorChildEmailKeyRing("demo-y"), "m@example.com"), "a different key gives a different hash");
  });
  test("production consent policy enables nothing", () => {
    assert.equal(NO_CONSENT_METHODS.enabled.size, 0);
    assert.ok(Object.isFrozen(NO_CONSENT_METHODS));
  });
  test("age bands: legacy (missing) is adult; malformed fails closed as a child", () => {
    assert.equal(ageBandOf(undefined), "LEGACY");
    assert.equal(ageBandOf({}), "LEGACY");
    assert.equal(ageBandOf({ ageBand: "ADULT" }), "ADULT");
    assert.equal(ageBandOf({ ageBand: "TEEN_13_17" }), "TEEN_13_17");
    assert.equal(ageBandOf({ ageBand: "adult" }), "CHILD_11_12");
    assert.doesNotThrow(() => assertNotChildAccount({ ageBand: "ADULT" }));
    assert.throws(() => assertNotChildAccount({ ageBand: "CHILD_11_12" }), (e: DomainError) => e.code === "CHILD_ACCOUNT_RESTRICTED");
  });
});

describe("unauthenticated callables (adapter)", () => {
  test("the source address is passed on only when present", () => {
    assert.deepEqual(publicContext({ data: {}, rawRequest: { ip: "203.0.113.7" } }), { source: "203.0.113.7" });
    assert.deepEqual(publicContext({ data: {} }), { source: null });
    assert.deepEqual(publicContext({ data: {}, rawRequest: { ip: 7 } }), { source: null });
  });
  test("no auth is required; domain errors map like runCallable; unexpected ones log only command and error", async () => {
    const logged: unknown[] = [];
    await assert.rejects(
      runPublicCallable("account.register", { data: { opId: OP } }, async () => { throw new DomainError("AGE_REQUIREMENT_NOT_MET"); }, (_m, r) => logged.push(r)),
      (e: HttpsError) => e.code === "failed-precondition" && (e.details as { error: { code: string } }).error.code === "AGE_REQUIREMENT_NOT_MET",
    );
    await assert.rejects(
      runPublicCallable("account.register", { data: { opId: OP, password: "p4ssw0rd!", dateOfBirth: "2001-01-01" } }, async () => { throw new Error("boom"); }, (_m, r) => logged.push(r)),
      (e: HttpsError) => e.code === "internal",
    );
    assert.equal(logged.length, 1);
    const text = JSON.stringify(logged);
    assert.ok(text.includes("account.register") && !text.includes("p4ssw0rd!") && !text.includes("2001-01-01"));
  });
});
