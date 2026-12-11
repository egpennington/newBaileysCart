/**
 * BC-ELIG-01 (PL-PP-WP03-72, -79, -80, -81, -82; D1): pure eligibility rules and key handling.
 * Detectors for NC-219, NC-226 (normalization), NC-224 (account-level adoption), NC-229, NC-242
 * (holder tokens), NC-232 (logical expiry), NC-230 (lookup under every key).
 */
import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import {
  ELIGIBILITY_RETENTION_MS,
  MAX_BOUND_REFS,
  addHolder,
  bindRef,
  decideEligibility,
  normalizeEmail,
  recordCounts,
  releaseHolder,
  sessionEligibility,
} from "../../src/domain/eligibility.js";
import type { EligibilityRecord } from "../../src/domain/eligibility.js";
import {
  ELIGIBILITY_KEYRING_CONFIG,
  EligibilityKeyUnavailableError,
  emulatorKeyRing,
  holderTokenFor,
  keyIdOf,
  keyRingFromSecrets,
  makeKeyRing,
  recordIdFor,
} from "../../src/eligibility/keys.js";

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const rec = (over: Partial<EligibilityRecord> = {}): EligibilityRecord => ({
  keyId: "k1",
  facts: { membershipAccepted: true },
  firstFactAtMillis: NOW - 1000,
  holders: [],
  expiresAtMillis: NOW + 1000,
  ...over,
});

describe("normalization (D-E1; NC-219, NC-226 detectors)", () => {
  test("trims and lowercases only", () => {
    assert.equal(normalizeEmail("  Jae.Myong+trip@Example.COM \t"), "jae.myong+trip@example.com");
  });
  test("no provider-specific alias folding: dots and plus tags are kept, gmail included", () => {
    assert.notEqual(normalizeEmail("a.b@gmail.com"), normalizeEmail("ab@gmail.com"));
    assert.notEqual(normalizeEmail("ab+x@gmail.com"), normalizeEmail("ab@gmail.com"));
    assert.equal(normalizeEmail("AB@GMAIL.COM"), normalizeEmail("ab@gmail.com"));
  });
});

describe("counting rule and logical expiry (D-ELIG-G1; NC-232 detector)", () => {
  test("a held record counts whatever its expiry", () => {
    assert.equal(recordCounts(rec({ holders: ["h"], expiresAtMillis: null }), NOW), true);
  });
  test("a released record counts until expiresAt and not after, even if still stored (delayed worker)", () => {
    assert.equal(recordCounts(rec({ expiresAtMillis: NOW + 1 }), NOW), true);
    assert.equal(recordCounts(rec({ expiresAtMillis: NOW }), NOW), false);
    assert.equal(recordCounts(rec({ expiresAtMillis: NOW - ELIGIBILITY_RETENTION_MS }), NOW), false);
  });
  test("malformed (no holder, no expiry) fails closed", () => {
    assert.equal(recordCounts(rec({ holders: [], expiresAtMillis: null }), NOW), true);
  });
  test("no grace: there is no account-creation-time rule", () => {
    // A record expired one millisecond ago doesn't count, whatever any account's age.
    assert.equal(decideEligibility({ ledgerExists: false, accountFacts: {}, records: [rec({ expiresAtMillis: NOW - 1 })], nowMillis: NOW }).eligible, true);
  });
});

describe("decision (E-1)", () => {
  const d = (over: Partial<Parameters<typeof decideEligibility>[0]> = {}) =>
    decideEligibility({ ledgerExists: false, accountFacts: {}, records: [], nowMillis: NOW, ...over });
  test("no facts, no ledger, no records: eligible", () => assert.deepEqual(d(), { eligible: true, reason: "NONE" }));
  test("ledger or account trial fact: PRIOR_TRIAL", () => {
    assert.deepEqual(d({ ledgerExists: true }), { eligible: false, reason: "PRIOR_TRIAL" });
    assert.deepEqual(d({ accountFacts: { trialConsumed: true } }), { eligible: false, reason: "PRIOR_TRIAL" });
  });
  test("account membership fact or adopted history: PRIOR_MEMBERSHIP (NC-224 detector: account facts alone suffice)", () => {
    assert.deepEqual(d({ accountFacts: { membershipAccepted: true } }), { eligible: false, reason: "PRIOR_MEMBERSHIP" });
    assert.deepEqual(d({ accountFacts: { adoptedPriorHistory: true } }), { eligible: false, reason: "PRIOR_MEMBERSHIP" });
  });
  test("a counting record decides by its facts", () => {
    assert.deepEqual(d({ records: [rec({ facts: { trialConsumed: true } })] }), { eligible: false, reason: "PRIOR_TRIAL" });
    assert.deepEqual(d({ records: [rec()] }), { eligible: false, reason: "PRIOR_MEMBERSHIP" });
  });
  test("session hint uses account facts and the ledger only", () => {
    assert.deepEqual(sessionEligibility(false, {}), { eligible: true, reason: "NONE" });
    assert.deepEqual(sessionEligibility(false, { membershipAccepted: true }), { eligible: false, reason: "PRIOR_MEMBERSHIP" });
  });
});

describe("holder tokens and binding (D-ELIG-E1; NC-229, NC-242 detectors)", () => {
  test("release removes only the given token; another account's hold stays and the record stays held", () => {
    const r = rec({ holders: ["mine", "theirs"], expiresAtMillis: null });
    const after = releaseHolder(r, "mine", NOW);
    assert.deepEqual(after.holders, ["theirs"]);
    assert.equal(after.expiresAtMillis, null);
  });
  test("a token that isn't on the record changes nothing (never another account's hold)", () => {
    const r = rec({ holders: ["theirs"], expiresAtMillis: null });
    assert.equal(releaseHolder(r, "mine", NOW), r);
  });
  test("the last release starts the 400-day logical expiry", () => {
    assert.equal(releaseHolder(rec({ holders: ["mine"], expiresAtMillis: null }), "mine", NOW).expiresAtMillis, NOW + ELIGIBILITY_RETENTION_MS);
  });
  test("adding a holder clears the expiry", () => {
    const r = addHolder(rec({ holders: [], expiresAtMillis: NOW + 5 }), "mine");
    assert.deepEqual([r.holders, r.expiresAtMillis], [["mine"], null]);
  });
  test(`binding keeps at most ${MAX_BOUND_REFS} refs and evicts the oldest`, () => {
    let refs: { id: string; holder: string }[] = [];
    let evicted = null as { id: string; holder: string } | null;
    for (let i = 1; i <= MAX_BOUND_REFS + 1; i++) ({ refs, evicted } = bindRef(refs, { id: `k1.r${i}`, holder: `h${i}` }));
    assert.equal(refs.length, MAX_BOUND_REFS);
    assert.deepEqual(evicted, { id: "k1.r1", holder: "h1" });
    assert.equal(refs[0]?.id, "k1.r2");
  });
  test("binding the same ref again changes nothing", () => {
    const { refs, evicted } = bindRef([{ id: "k1.a", holder: "h" }], { id: "k1.a", holder: "h" });
    assert.deepEqual([refs, evicted], [[{ id: "k1.a", holder: "h" }], null]);
  });
});

describe("keys (CM-ELIG-03; NC-230 detector)", () => {
  const ring = emulatorKeyRing("demo-newbaileyscart", ["k1", "k2"], "k2");
  test("record ids are deterministic per key and differ between keys; the key id prefixes the id", () => {
    const a1 = recordIdFor(ring, "k1", "a@example.com");
    assert.equal(a1, recordIdFor(ring, "k1", "a@example.com"));
    assert.notEqual(a1, recordIdFor(ring, "k2", "a@example.com"));
    assert.equal(keyIdOf(a1), "k1");
    assert.match(a1, /^k1\.[A-Za-z0-9_-]{43}$/);
  });
  test("ids and holder tokens never contain the email or uid", () => {
    const id = recordIdFor(ring, "k2", "jae@example.com");
    const tok = holderTokenFor(ring, "k2", "uid-jae-123");
    for (const s of [id, tok]) {
      assert.ok(!s.includes("jae"), s);
      assert.ok(!s.includes("uid-jae-123"), s);
    }
    assert.notEqual(holderTokenFor(ring, "k1", "uid-jae-123"), tok);
  });
  test("a key that isn't live can't be used", () => {
    assert.throws(() => recordIdFor(ring, "k9", "a@example.com"), EligibilityKeyUnavailableError);
  });
  test("keyrings fail closed on short, duplicate, badly named or missing-primary keys", () => {
    const k = (id: string, n = 32) => ({ id, material: Buffer.alloc(n, 7) });
    assert.throws(() => makeKeyRing("k1", [k("k1", 31)]), EligibilityKeyUnavailableError);
    assert.throws(() => makeKeyRing("k1", [k("k1"), k("k1")]), EligibilityKeyUnavailableError);
    assert.throws(() => makeKeyRing("k1", [k("key1")]), EligibilityKeyUnavailableError);
    assert.throws(() => makeKeyRing("k2", [k("k1")]), EligibilityKeyUnavailableError);
    assert.throws(() => makeKeyRing("k1", []), EligibilityKeyUnavailableError);
  });
  test("the emulator test key is refused outside demo- projects", () => {
    assert.throws(() => emulatorKeyRing("penningtonlabs-baileyscart"), EligibilityKeyUnavailableError);
  });
  test("hosted keys come from the bound secrets (base64, ≥ 32 bytes); an empty secret fails closed", () => {
    const value = Buffer.alloc(32, 9).toString("base64");
    const r = keyRingFromSecrets((name) => (name === "ELIG_HMAC_K1" ? value : ""));
    assert.equal(r.primary, ELIGIBILITY_KEYRING_CONFIG.primary);
    assert.throws(() => keyRingFromSecrets(() => ""), EligibilityKeyUnavailableError);
  });
});
