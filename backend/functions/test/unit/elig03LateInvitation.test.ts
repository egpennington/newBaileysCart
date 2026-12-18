/**
 * BC-ELIG-03 (D-ELIG-3; contract amendment v0.1) D1: the invites.accept access decision, its exact
 * boundary, the fail-closed case, the error contract and the check order, without an emulator.
 * ProofPoints PL-PP-WP03-107 (decision and contract) and PL-PP-WP03-108 (precedence).
 * The precedence tests drive the real handler over the D1 FakeFirestore: every refusal here is thrown
 * before any write, so the fake's missing write surface is never reached (asserted: no writes).
 */
import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import { FAMILY_MEMBER_CAPACITY, assertInviteAcceptAccess, inviteCodeHash, invitesAcceptHandler } from "../../src/commands/familySync.js";
import { rejectionEnvelope } from "../../src/contract/envelope.js";
import { DomainError, ERROR_SPECS } from "../../src/contract/errors.js";
import { FakeFirestore } from "../support/fakeFirestore.js";

const T = Date.UTC(2026, 11, 17, 12, 0, 0, 0);
const ACTIVE = (trialEndsAtMillis: number | null) => ({ lifecycleState: "ACTIVE", trialEndsAtMillis });

const code = (fn: () => void): string => {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof DomainError, `expected DomainError, got ${String(e)}`);
    return e.code;
  }
  return "PROCEED";
};

describe("BC-ELIG-03 access decision (PL-PP-WP03-107)", () => {
  test("READ_WRITE before trialEndsAt continues", () => {
    assert.equal(code(() => assertInviteAcceptAccess(ACTIVE(T), T - 1)), "PROCEED");
  });
  test("exactly at trialEndsAt the family is READ_ONLY: INVITE_FAMILY_READ_ONLY (C-02 boundary)", () => {
    assert.equal(code(() => assertInviteAcceptAccess(ACTIVE(T), T)), "INVITE_FAMILY_READ_ONLY", "at trialEndsAt acceptance is refused as read-only");
  });
  test("after trialEndsAt: INVITE_FAMILY_READ_ONLY (C-03)", () => {
    assert.equal(code(() => assertInviteAcceptAccess(ACTIVE(T), T + 86_400_000)), "INVITE_FAMILY_READ_ONLY");
  });
  test("an ACTIVE family with missing trial information fails closed with INTERNAL (C-13; CM-DES-06)", () => {
    assert.equal(code(() => assertInviteAcceptAccess(ACTIVE(null), T)), "INTERNAL", "missing trial information must fail closed with INTERNAL (NC-294 detector)");
  });
  test("any access mode other than READ_WRITE or READ_ONLY fails closed (unexpected state)", () => {
    for (const state of ["CLOSING", "DELETION_PENDING", "UNENTITLED_AWAITING_PAYMENT", "SOMETHING_ELSE"]) {
      assert.equal(code(() => assertInviteAcceptAccess({ lifecycleState: state, trialEndsAtMillis: T }, T - 1)), "INTERNAL", state);
    }
  });
  test("follows accessModeFor, not a fixed expiry: a later trialEndsAt (simulated restored access) continues (C-12)", () => {
    // No billing exists; restored READ_WRITE is simulated through the access-mode input only.
    assert.equal(code(() => assertInviteAcceptAccess(ACTIVE(T + 30 * 86_400_000), T + 86_400_000)), "PROCEED");
  });
});

describe("BC-ELIG-03 error contract (PL-PP-WP03-107)", () => {
  test("INVITE_FAMILY_READ_ONLY is failed-precondition, non-retryable, 'Family is read-only.'", () => {
    assert.deepEqual(
      ERROR_SPECS.INVITE_FAMILY_READ_ONLY,
      { canonical: "failed-precondition", retryable: false, message: "Family is read-only." },
      "INVITE_FAMILY_READ_ONLY must be a non-retryable failed-precondition (NC-296 detector)",
    );
  });
  test("the rejection envelope carries empty details and no family, account or eligibility data", () => {
    const env = rejectionEnvelope("op-1", "INVITE_FAMILY_READ_ONLY");
    assert.deepEqual(env.error, { code: "INVITE_FAMILY_READ_ONLY", retryable: false, details: {} });
  });
});

// ---- precedence, through the real handler over the D1 fake -------------------------------------

const OWNER = "owner-1";
const JOINER = "joiner-1";
const FID = "fam-1";
const CODE = "ABCDEFGHJKMNPQRS";
const clock = { nowMillis: () => T };

interface World {
  readonly invite?: Record<string, unknown> | null;
  readonly family?: Record<string, unknown>;
  readonly members?: number;
  readonly joinerActive?: boolean;
}

function world(w: World): FakeFirestore {
  const db = new FakeFirestore();
  if (w.invite !== null) {
    db.docs.set(`invites/${inviteCodeHash(CODE)}`, {
      familyId: FID,
      familyEpoch: 1,
      createdBy: OWNER,
      createdAt: Timestamp.fromMillis(T - 3_600_000),
      expiresAt: Timestamp.fromMillis(T + 3_600_000),
      consumedBy: null,
      consumedAt: null,
      ...(w.invite ?? {}),
    });
  }
  db.docs.set(`families/${FID}`, {
    ownerUid: OWNER,
    lifecycleState: "ACTIVE",
    familyEpoch: 1,
    trialStartedAt: Timestamp.fromMillis(T - 21 * 86_400_000),
    trialEndsAt: Timestamp.fromMillis(T + 86_400_000),
    ...(w.family ?? {}),
  });
  db.docs.set(`families/${FID}/members/${OWNER}`, { role: "OWNER", state: "ACTIVE" });
  for (let i = 1; i < (w.members ?? 1); i++) db.docs.set(`families/${FID}/members/m-${i}`, { role: "MEMBER", state: "ACTIVE" });
  if (w.joinerActive) db.docs.set(`families/${FID}/members/${JOINER}`, { role: "MEMBER", state: "ACTIVE" });
  return db;
}

const READ_ONLY = { trialEndsAt: Timestamp.fromMillis(T - 1) };

async function accept(db: FakeFirestore, uid = JOINER): Promise<string> {
  const handler = invitesAcceptHandler({ db: db.asFirestore, clock });
  try {
    await handler({ uid, emailVerified: true }, { apiVersion: "v0.4", opId: "11111111-2222-4333-8444-555555555555", code: CODE });
  } catch (e) {
    assert.equal(db.transactionWrites.length, 0, "a refusal writes nothing");
    return e instanceof DomainError ? e.code : `non-domain: ${String(e)}`;
  }
  return "SUCCESS";
}

describe("BC-ELIG-03 precedence (PL-PP-WP03-108)", () => {
  test("a consumed invite into a read-only family: INVITE_INVALID first (C-05)", async () => {
    assert.equal(await accept(world({ invite: { consumedBy: "someone" }, family: READ_ONLY })), "INVITE_INVALID");
  });
  test("an expired invite into a read-only family: INVITE_INVALID first (C-04)", async () => {
    assert.equal(await accept(world({ invite: { expiresAt: Timestamp.fromMillis(T) }, family: READ_ONLY })), "INVITE_INVALID");
  });
  test("an unknown code: INVITE_INVALID", async () => {
    assert.equal(await accept(world({ invite: null, family: READ_ONLY })), "INVITE_INVALID");
  });
  test("an epoch mismatch or a non-ACTIVE family: INVITE_INVALID, never the read-only code (C-11)", async () => {
    assert.equal(await accept(world({ invite: { familyEpoch: 2 }, family: READ_ONLY })), "INVITE_INVALID");
    assert.equal(await accept(world({ family: { ...READ_ONLY, lifecycleState: "CLOSING", closureCaseId: "case-1" } })), "INVITE_INVALID");
  });
  test("an existing member of a read-only family gets ALREADY_MEMBER before the read-only check (C-15)", async () => {
    assert.equal(await accept(world({ family: READ_ONLY, joinerActive: true })), "ALREADY_MEMBER", "ALREADY_MEMBER must precede INVITE_FAMILY_READ_ONLY (NC-292 detector)");
  });
  test("the owner accepting into their own read-only family gets ALREADY_MEMBER", async () => {
    assert.equal(await accept(world({ family: READ_ONLY }), OWNER), "ALREADY_MEMBER");
  });
  test("a read-only family at capacity: INVITE_FAMILY_READ_ONLY, not FAMILY_FULL (C-16)", async () => {
    assert.equal(await accept(world({ family: READ_ONLY, members: FAMILY_MEMBER_CAPACITY })), "INVITE_FAMILY_READ_ONLY", "read-only must precede the capacity check");
  });
  test("a READ_WRITE family at capacity still gets FAMILY_FULL (the access check passed)", async () => {
    assert.equal(await accept(world({ members: FAMILY_MEMBER_CAPACITY })), "FAMILY_FULL");
  });
  test("an ACTIVE family with no trialEndsAt: INTERNAL, nothing written (C-13)", async () => {
    const family = { ownerUid: OWNER, lifecycleState: "ACTIVE", familyEpoch: 1 };
    const db = world({});
    db.docs.set(`families/${FID}`, family);
    assert.equal(await accept(db), "INTERNAL", "missing trial information must fail closed with INTERNAL");
  });
  test("exactly at trialEndsAt through the handler: INVITE_FAMILY_READ_ONLY (C-02)", async () => {
    assert.equal(await accept(world({ family: { trialEndsAt: Timestamp.fromMillis(T) } })), "INVITE_FAMILY_READ_ONLY");
  });
});
