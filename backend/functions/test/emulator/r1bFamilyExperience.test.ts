/**
 * BC-PLAY-READY-01 R1b (A3-PLAY subset; PL-PP-WP03-52): account.setProfile, members.list and
 * invites.preview against the Firestore emulator, plus the 48-hour invite expiry at its boundary.
 * Handlers are called directly with a FakeClock (the callable wire is covered in test/e2e).
 *
 * Households: Mom (owner) and Joe (member) share family F; Cara owns her own family G and is never
 * a member of F (the "third household").
 */
import { strict as assert } from "node:assert";
import { before, describe, test } from "node:test";
import { accountSetProfileHandler } from "../../src/commands/accountSetProfile.js";
import { familiesCreateHandler } from "../../src/commands/familiesCreate.js";
import { FAMILY_MEMBER_CAPACITY, INVITE_TTL_MS, inviteCodeHash, invitesAcceptHandler, invitesCreateHandler } from "../../src/commands/familySync.js";
import { PREVIEW_LIMIT, PREVIEW_WINDOW_MS, invitesPreviewHandler } from "../../src/commands/invitesPreview.js";
import { membersListHandler } from "../../src/commands/membersList.js";
import { DomainError } from "../../src/contract/errors.js";
import { FakeClock, clearFirestore, db, expectDomainError, newOpId, uniqueUid } from "../support/emulator.js";

const T0 = Date.UTC(2026, 11, 3, 12, 0, 0, 0);
const clock = new FakeClock(T0);
const deps = { db, clock };
const createFamily = familiesCreateHandler(deps);
const createInvite = invitesCreateHandler(deps);
const acceptInvite = invitesAcceptHandler(deps);
const setProfile = accountSetProfileHandler(deps);
const listMembers = membersListHandler(deps);
const preview = invitesPreviewHandler(deps);

const V = "v0.4";
const verified = (uid: string) => ({ uid, emailVerified: true });
const unverified = (uid: string) => ({ uid, emailVerified: false });

const MOM = uniqueUid("r1b-mom");
const JOE = uniqueUid("r1b-joe");
const CARA = uniqueUid("r1b-cara");
let F = "";
let G = "";

async function family(owner: string, name: string): Promise<string> {
  return (await createFamily(verified(owner), { apiVersion: V, opId: newOpId(), payload: { displayName: name } })).data.familyId;
}

async function invite(owner: string, familyId: string): Promise<string> {
  const res = await createInvite(verified(owner), { apiVersion: V, opId: newOpId(), familyId, familyEpoch: 1 });
  assert.ok(res.data.code !== null);
  return res.data.code;
}

const named = (uid: string, displayName: string) => setProfile(verified(uid), { apiVersion: V, opId: newOpId(), payload: { displayName } });

/** The rate-limit record is per caller: a fresh caller for each preview check that is not about the limit. */
const previewer = () => verified(uniqueUid("r1b-viewer"));

before(async () => {
  await clearFirestore();
  clock.millis = T0;
  F = await family(MOM, "The Parks");
  G = await family(CARA, "The Cs");
  await named(MOM, "Mom");
  await named(JOE, "Joe");
  await acceptInvite(verified(JOE), { apiVersion: V, opId: newOpId(), code: await invite(MOM, F) });
});

describe("invite expiry (48 hours)", () => {
  test("an invite is still valid one millisecond before 48 hours and invalid at 48 hours", async () => {
    const code = await invite(MOM, F);
    assert.equal(INVITE_TTL_MS, 48 * 3_600_000);
    clock.millis = T0 + INVITE_TTL_MS - 1;
    await preview(previewer(), { apiVersion: V, code });
    clock.millis = T0 + INVITE_TTL_MS;
    await expectDomainError(preview(previewer(), { apiVersion: V, code }), "INVITE_INVALID");
    await expectDomainError(acceptInvite(verified(uniqueUid("late")), { apiVersion: V, opId: newOpId(), code }), "INVITE_INVALID");
    clock.millis = T0;
  });
});

describe("account.setProfile", () => {
  test("sets the caller's own display name, trimmed; an unverified account may name itself", async () => {
    const uid = uniqueUid("r1b-new");
    const res = await setProfile(unverified(uid), { apiVersion: V, opId: newOpId(), payload: { displayName: "  Ann  " } });
    assert.equal(res.data.displayName, "Ann");
    assert.equal((await db.doc(`users/${uid}`).get()).get("displayName"), "Ann");
  });

  test("keeps the other fields of the user record (only the name and its timestamp are written)", async () => {
    const before = (await db.doc(`users/${MOM}`).get()).data() ?? {};
    await named(MOM, "Mom");
    const after = (await db.doc(`users/${MOM}`).get()).data() ?? {};
    assert.equal(after["ownedFamilyId"], before["ownedFamilyId"]);
    assert.deepEqual(Object.keys(after).sort(), [...new Set([...Object.keys(before), "displayName", "profileUpdatedAt"])].sort());
  });

  test("50 characters are accepted; 51 characters, an empty name and control characters are refused", async () => {
    const uid = uniqueUid("r1b-len");
    await setProfile(verified(uid), { apiVersion: V, opId: newOpId(), payload: { displayName: "a".repeat(50) } });
    for (const [displayName, reason] of [
      ["a".repeat(51), "TOO_LONG"],
      ["   ", "EMPTY"],
      ["Mo\nm", "FORBIDDEN_CHARACTER"],
      ["Mo​m", "FORBIDDEN_CHARACTER"],
    ] as const) {
      const err = await expectDomainError(setProfile(verified(uid), { apiVersion: V, opId: newOpId(), payload: { displayName } }), "VALIDATION_FAILED");
      assert.deepEqual(err.details, { field: "payload.displayName", reason });
    }
    assert.equal((await db.doc(`users/${uid}`).get()).get("displayName"), "a".repeat(50));
  });

  test("a replayed opId returns its original result and never overwrites a later name", async () => {
    const uid = uniqueUid("r1b-replay");
    const opId = newOpId();
    await setProfile(verified(uid), { apiVersion: V, opId, payload: { displayName: "First" } });
    await setProfile(verified(uid), { apiVersion: V, opId: newOpId(), payload: { displayName: "Second" } });
    const replay = await setProfile(verified(uid), { apiVersion: V, opId, payload: { displayName: "First" } });
    assert.equal(replay.data.displayName, "First");
    assert.equal((await db.doc(`users/${uid}`).get()).get("displayName"), "Second");
    await expectDomainError(setProfile(verified(uid), { apiVersion: V, opId, payload: { displayName: "Other" } }), "IDEMPOTENCY_KEY_REUSED");
  });

  test("unknown fields are refused (no other account field can be set)", async () => {
    await expectDomainError(
      setProfile(verified(MOM), { apiVersion: V, opId: newOpId(), payload: { displayName: "Mom", email: "x@example.com" } }),
      "VALIDATION_FAILED",
    );
    await expectDomainError(setProfile(verified(MOM), { apiVersion: V, opId: newOpId(), uid: JOE, payload: { displayName: "Mom" } }), "VALIDATION_FAILED");
  });
});

describe("members.list", () => {
  test("a member sees every ACTIVE member's name and role, owner first, and which row is theirs", async () => {
    const res = await listMembers(verified(JOE), { apiVersion: V, familyId: F });
    assert.deepEqual(res.data.members, [
      // R2: memberRef is null for a member caller (only the owner gets references).
      { displayName: "Mom", role: "OWNER", isSelf: false, memberRef: null },
      { displayName: "Joe", role: "MEMBER", isSelf: true, memberRef: null },
    ]);
  });

  test("the response carries no uid, email or family ID", async () => {
    const json = JSON.stringify(await listMembers(verified(MOM), { apiVersion: V, familyId: F }));
    for (const secret of [MOM, JOE, F]) assert.ok(!json.includes(secret), "identifier disclosed");
    assert.ok(!json.includes("@"), "email-like value disclosed");
    for (const m of (JSON.parse(json) as { data: { members: object[] } }).data.members) assert.deepEqual(Object.keys(m).sort(), ["displayName", "isSelf", "memberRef", "role"]); // R2 adds the opaque memberRef
  });

  test("a third household (not a member) and an unknown family get the same NOT_FOUND", async () => {
    const a = await expectDomainError(listMembers(verified(CARA), { apiVersion: V, familyId: F }), "NOT_FOUND");
    const b = await expectDomainError(listMembers(verified(CARA), { apiVersion: V, familyId: "NoSuchFamily000000000" }), "NOT_FOUND");
    assert.deepEqual(a.details, b.details);
  });

  test("an unverified account is refused", async () => {
    await expectDomainError(listMembers(unverified(JOE), { apiVersion: V, familyId: F }), "EMAIL_VERIFICATION_REQUIRED");
  });

  test("a member without a usable name is listed with a null name", async () => {
    const H = await family(uniqueUid("r1b-noname"), "No Names");
    const owner = (await db.doc(`families/${H}`).get()).get("ownerUid") as string;
    const res = await listMembers(verified(owner), { apiVersion: V, familyId: H });
    assert.deepEqual(res.data.members, [{ displayName: null, role: "OWNER", isSelf: true, memberRef: null }]);
  });

  test("a revoked member is refused", async () => {
    const H = await family(uniqueUid("r1b-rev-owner"), "Revokers");
    const owner = (await db.doc(`families/${H}`).get()).get("ownerUid") as string;
    const gone = uniqueUid("r1b-gone");
    await acceptInvite(verified(gone), { apiVersion: V, opId: newOpId(), code: await invite(owner, H) });
    await db.doc(`families/${H}/members/${gone}`).update({ state: "REMOVED_BY_TEST" });
    await expectDomainError(listMembers(verified(gone), { apiVersion: V, familyId: H }), "MEMBERSHIP_REVOKED");
  });
});

describe("invites.preview", () => {
  test("a signed-in, unverified holder sees the family name, the inviter's name and the expiry, nothing else", async () => {
    const code = await invite(MOM, F);
    const res = await preview(unverified(uniqueUid("r1b-unv")), { apiVersion: V, code });
    assert.deepEqual(res.data, { familyName: "The Parks", inviterName: "Mom", expiresAt: new Date(T0 + INVITE_TTL_MS).toISOString() });
    const json = JSON.stringify(res);
    for (const secret of [F, MOM, inviteCodeHash(code)]) assert.ok(!json.includes(secret), "identifier disclosed");
  });

  test("previewing never consumes or changes the invite; the code still joins afterwards", async () => {
    const code = await invite(MOM, F);
    const ref = db.doc(`invites/${inviteCodeHash(code)}`);
    const before = (await ref.get()).data();
    await preview(previewer(), { apiVersion: V, code });
    await preview(previewer(), { apiVersion: V, code });
    assert.deepEqual((await ref.get()).data(), before);
    const joiner = uniqueUid("r1b-after-preview");
    await acceptInvite(verified(joiner), { apiVersion: V, opId: newOpId(), code });
    assert.equal((await db.doc(`families/${F}/members/${joiner}`).get()).get("state"), "ACTIVE");
    await db.doc(`families/${F}/members/${joiner}`).update({ state: "REMOVED_BY_TEST" });
  });

  test("unknown, used, expired, stale and closed-family codes are all the same INVITE_INVALID", async () => {
    const errors: DomainError[] = [];
    errors.push(await expectDomainError(preview(previewer(), { apiVersion: V, code: "0000000000000000" }), "INVITE_INVALID"));

    const used = await invite(MOM, F);
    const user = uniqueUid("r1b-used");
    await acceptInvite(verified(user), { apiVersion: V, opId: newOpId(), code: used });
    await db.doc(`families/${F}/members/${user}`).update({ state: "REMOVED_BY_TEST" });
    errors.push(await expectDomainError(preview(previewer(), { apiVersion: V, code: used }), "INVITE_INVALID"));

    const expired = await invite(MOM, F);
    clock.millis = T0 + INVITE_TTL_MS;
    errors.push(await expectDomainError(preview(previewer(), { apiVersion: V, code: expired }), "INVITE_INVALID"));
    clock.millis = T0;

    const stale = await invite(MOM, F);
    await db.doc(`invites/${inviteCodeHash(stale)}`).update({ familyEpoch: 99 });
    errors.push(await expectDomainError(preview(previewer(), { apiVersion: V, code: stale }), "INVITE_INVALID"));

    const closedOwner = uniqueUid("r1b-closed");
    const closed = await family(closedOwner, "Closed");
    const closedCode = await invite(closedOwner, closed);
    await db.doc(`families/${closed}`).update({ lifecycleState: "CLOSING", closureCaseId: "case-test" });
    errors.push(await expectDomainError(preview(previewer(), { apiVersion: V, code: closedCode }), "INVITE_INVALID"));

    for (const e of errors) assert.deepEqual({ code: e.code, details: e.details, message: e.message }, { code: errors[0]?.code, details: errors[0]?.details, message: errors[0]?.message });
  });

  test(`a full family (${FAMILY_MEMBER_CAPACITY} members) previews as INVITE_INVALID and a seventh member cannot join`, async () => {
    const owner = uniqueUid("r1b-full");
    const H = await family(owner, "Full House");
    for (let i = 1; i < FAMILY_MEMBER_CAPACITY; i++) {
      await acceptInvite(verified(uniqueUid(`r1b-full-${i}`)), { apiVersion: V, opId: newOpId(), code: await invite(owner, H) });
    }
    const last = await invite(owner, H);
    await expectDomainError(preview(previewer(), { apiVersion: V, code: last }), "INVITE_INVALID");
    await expectDomainError(acceptInvite(verified(uniqueUid("r1b-seventh")), { apiVersion: V, opId: newOpId(), code: last }), "FAMILY_FULL");
  });

  test(`rate limit: ${PREVIEW_LIMIT} attempts per hour per account, valid or not; the window then frees up`, async () => {
    const caller = verified(uniqueUid("r1b-limit"));
    const code = await invite(MOM, F);
    for (let i = 0; i < PREVIEW_LIMIT; i++) {
      const attempt = i % 2 === 0 ? preview(caller, { apiVersion: V, code }) : preview(caller, { apiVersion: V, code: "0000000000000000" }).catch(() => null);
      await attempt;
    }
    await expectDomainError(preview(caller, { apiVersion: V, code }), "RATE_LIMITED");
    await expectDomainError(preview(caller, { apiVersion: V, code: "0000000000000000" }), "RATE_LIMITED");
    clock.millis = T0 + PREVIEW_WINDOW_MS;
    await preview(caller, { apiVersion: V, code });
    clock.millis = T0;
    // Another account is not affected by this caller's limit.
    await preview(previewer(), { apiVersion: V, code });
  });

  test("a malformed code is a validation failure (format only; no lookup)", async () => {
    await expectDomainError(preview(previewer(), { apiVersion: V, code: "abc" }), "VALIDATION_FAILED");
    await expectDomainError(preview(previewer(), { apiVersion: V, code: "0000-0000-0000-0000" }), "VALIDATION_FAILED");
  });

  test("Cara's own family is untouched by everything above (third household isolation)", async () => {
    const res = await listMembers(verified(CARA), { apiVersion: V, familyId: G });
    assert.deepEqual(res.data.members, [{ displayName: null, role: "OWNER", isSelf: true, memberRef: null }]);
  });
});
