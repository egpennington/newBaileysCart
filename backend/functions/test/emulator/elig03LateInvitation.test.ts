/**
 * BC-ELIG-03 (D-ELIG-3; contract amendment v0.1) D2 against the Firestore and Auth emulators, with the
 * emulator-only eligibility keys. Real invites.accept transactions; every refusal is checked against a
 * before/after snapshot of EVERY document in the database (all collections and subcollections).
 * ProofPoints PL-PP-WP03-109 (zero mutation, eligibility preserved), PL-PP-WP03-110 (time, retry,
 * concurrency), PL-PP-WP03-111 (replay and compatibility). Handlers are called directly with a FakeClock.
 *
 * C-07 and C-14 use the test-only `afterAcceptReads` seam (never set in production wiring): it runs
 * inside each transaction attempt after the reads. C-07 ends the first attempt with a gRPC ABORTED
 * (code 10) error, the code the Admin SDK treats as transaction contention and retries on.
 */
import { strict as assert } from "node:assert";
import { beforeEach, describe, test } from "node:test";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import type { DocumentReference } from "firebase-admin/firestore";
import { accountGetSessionHandler } from "../../src/commands/accountGetSession.js";
import { familiesCreateHandler } from "../../src/commands/familiesCreate.js";
import { FAMILY_MEMBER_CAPACITY, INVITE_TTL_MS, inviteCodeHash, invitesAcceptHandler, invitesCreateHandler } from "../../src/commands/familySync.js";
import type { SyncDeps } from "../../src/commands/familySync.js";
import { TRIAL_DURATION_MS } from "../../src/domain/family.js";
import { emulatorKeyRing } from "../../src/eligibility/keys.js";
import { firebaseEligibilityAuthPort } from "../../src/persistence/eligibility.js";
import type { EligibilityDeps } from "../../src/persistence/eligibility.js";
import type { DomainErrorCode } from "../../src/contract/errors.js";
import { FakeClock, PROJECT, adminAuth, clearAuth, clearFirestore, db, expectDomainError, newOpId, uniqueUid } from "../support/emulator.js";

const T0 = Date.UTC(2026, 11, 17, 12, 0, 0, 0);
const HOUR = 3_600_000;
const clock = new FakeClock(T0);
const V = "v0.4";
const eligibility: EligibilityDeps = { keys: () => emulatorKeyRing(PROJECT), auth: firebaseEligibilityAuthPort(adminAuth) };
const deps: SyncDeps = { db, clock, eligibility };
const createFamily = familiesCreateHandler(deps);
const createInvite = invitesCreateHandler(deps);
const session = accountGetSessionHandler({ db, clock, integrityLog: () => undefined });
const verified = (uid: string) => ({ uid, emailVerified: true });

async function account(label: string): Promise<string> {
  const uid = uniqueUid(label);
  await adminAuth.createUser({ uid, email: `${uid}@example.com`, emailVerified: true });
  return uid;
}
const create = async (uid: string) => (await createFamily(verified(uid), { apiVersion: V, opId: newOpId(), payload: { displayName: "Won" } })).data;
async function invite(owner: string, familyId: string): Promise<string> {
  const code = (await createInvite(verified(owner), { apiVersion: V, opId: newOpId(), familyId, familyEpoch: 1 })).data.code;
  assert.ok(code, "invite code");
  return code;
}
const accept = (uid: string, code: string, opId = newOpId(), d: SyncDeps = deps) => invitesAcceptHandler(d)(verified(uid), { apiVersion: V, opId, code });

/** Every document in the database, recursively, as canonical JSON (Timestamps as millis). */
async function snapshotEverything(): Promise<string> {
  const out: [string, unknown][] = [];
  const norm = (v: unknown): unknown =>
    v instanceof Timestamp ? { ts: v.toMillis() } : Array.isArray(v) ? v.map(norm) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, norm(x)])) : v;
  async function walk(refs: DocumentReference[]): Promise<void> {
    for (const ref of refs) {
      const snap = await ref.get();
      if (snap.exists) out.push([ref.path, norm(snap.data())]);
      for (const sub of await ref.listCollections()) await walk(await sub.listDocuments());
    }
  }
  for (const col of await db.listCollections()) await walk(await col.listDocuments());
  out.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify(out);
}

/** The domain code a call is rejected with, or "SUCCEEDED" (so detectors fail on an assertion, not a throw). */
async function outcome(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "SUCCEEDED";
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
}

/** Refused with `code`, and the database is byte-identical before and after (BC-ELIG-03 §7). */
async function refusedWithoutMutation(call: () => Promise<unknown>, code: DomainErrorCode, label: string): Promise<void> {
  const before = await snapshotEverything();
  await expectDomainError(call(), code);
  assert.equal(await snapshotEverything(), before, `${label}: a refusal changes no document at all (zero business mutation)`);
}

/** An owner with a trial family created at T0; the family's trialEndsAt. */
async function trialFamily() {
  const OWNER = await account("c-owner");
  const fam = await create(OWNER);
  return { OWNER, F: fam.familyId, END: T0 + TRIAL_DURATION_MS };
}

const facts = async (uid: string) => (await db.doc(`users/${uid}`).get()).get("eligibilityFacts");
const eligibilityDocs = async () => JSON.stringify((await db.collection("trialEligibility").get()).docs.map((d) => [d.id, d.data()]).sort());
const sessionElig = async (uid: string) => (await session(verified(uid), { apiVersion: V })).data.eligibility;

beforeEach(async () => {
  await clearFirestore();
  await clearAuth();
  clock.millis = T0;
});

describe("BC-ELIG-03 refusal and zero mutation (PL-PP-WP03-109)", () => {
  test("C-01: accepted before expiry succeeds and records membershipAccepted (existing behaviour)", async () => {
    const { OWNER, F, END } = await trialFamily();
    clock.millis = END - HOUR; // invites live 48 hours: issue it shortly before the trial ends
    const code = await invite(OWNER, F);
    const J = await account("c01");
    clock.millis = END - 1;
    const res = await accept(J, code);
    assert.equal(res.data.familyId, F);
    assert.equal((await db.doc(`families/${F}/members/${J}`).get()).get("state"), "ACTIVE");
    assert.deepEqual(await facts(J), { membershipAccepted: true });
  });

  test("C-02: exactly at trialEndsAt the acceptance is refused and nothing changes", async () => {
    const { OWNER, F, END } = await trialFamily();
    clock.millis = END - HOUR;
    const code = await invite(OWNER, F);
    const J = await account("c02");
    clock.millis = END;
    await refusedWithoutMutation(() => accept(J, code), "INVITE_FAMILY_READ_ONLY", "C-02");
  });

  test("C-03: after expiry (invite still unexpired) the acceptance is refused; invite, membership, edges, eligibility, listMeta, idempotency all untouched (NC-289, NC-290 detectors)", async () => {
    const { OWNER, F, END } = await trialFamily();
    clock.millis = END - HOUR; // the invite is issued before expiry and stays valid for 48 hours
    const code = await invite(OWNER, F);
    const J = await account("c03");
    clock.millis = END + HOUR;
    const opId = newOpId();
    const before = await snapshotEverything();
    assert.equal(await outcome(accept(J, code, opId)), "INVITE_FAMILY_READ_ONLY", "a late acceptance into a read-only family is refused (NC-289 detector)");
    assert.equal(await facts(J), undefined, "no eligibility fact is recorded on refusal (NC-290 detector)");
    assert.equal(await snapshotEverything(), before, "C-03: a refusal changes no document at all (zero business mutation)");
    const inv = (await db.doc(`invites/${inviteCodeHash(code)}`).get()).data();
    assert.equal(inv?.["consumedBy"], null, "the invite is not consumed");
    assert.equal((await db.doc(`families/${F}/members/${J}`).get()).exists, false, "no membership");
    assert.equal((await db.doc(`users/${J}/memberships/${F}`).get()).exists, false, "no reverse edge");
    assert.equal((await db.collection("idempotency").where("opId", "==", opId).get()).size, 0, "no idempotency record");
    assert.deepEqual(await sessionElig(J), { trial: "ELIGIBLE", reason: "NONE" }, "the recipient stays eligible");
  });

  test("C-04: an expired invite gets the existing INVITE_INVALID (expiry is checked first), nothing changes", async () => {
    const { OWNER, F, END } = await trialFamily();
    clock.millis = END - HOUR;
    const code = await invite(OWNER, F);
    const J = await account("c04");
    clock.millis = END - HOUR + INVITE_TTL_MS;
    await refusedWithoutMutation(() => accept(J, code), "INVITE_INVALID", "C-04");
  });

  test("C-05: a consumed invite gets INVITE_INVALID, also after expiry", async () => {
    const { OWNER, F, END } = await trialFamily();
    const code = await invite(OWNER, F);
    await accept(await account("c05a"), code);
    const J = await account("c05b");
    await refusedWithoutMutation(() => accept(J, code), "INVITE_INVALID", "C-05 before expiry");
    clock.millis = END + 1;
    await refusedWithoutMutation(() => accept(J, code), "INVITE_INVALID", "C-05 after expiry");
  });

  test("C-09: a recipient who already used a trial is refused; their facts, records and ineligibility are unchanged", async () => {
    const { OWNER, F, END } = await trialFamily();
    clock.millis = END - HOUR;
    const code = await invite(OWNER, F);
    const J = await account("c09");
    await create(J); // J's own trial (TRIAL_CONSUMED)
    clock.millis = END + HOUR;
    const factsBefore = await facts(J);
    const recsBefore = await eligibilityDocs();
    await refusedWithoutMutation(() => accept(J, code), "INVITE_FAMILY_READ_ONLY", "C-09");
    assert.deepEqual(await facts(J), factsBefore);
    assert.equal(await eligibilityDocs(), recsBefore);
    assert.deepEqual(await sessionElig(J), { trial: "INELIGIBLE", reason: "PRIOR_TRIAL" }, "existing ineligibility unchanged");
  });

  test("C-10: an eligible recipient is refused, then creates their own family and gets the trial", async () => {
    const { OWNER, F, END } = await trialFamily();
    clock.millis = END - HOUR;
    const code = await invite(OWNER, F);
    const J = await account("c10");
    clock.millis = END + HOUR;
    await refusedWithoutMutation(() => accept(J, code), "INVITE_FAMILY_READ_ONLY", "C-10");
    const own = await create(J);
    assert.equal(own.lifecycleState, "ACTIVE");
    assert.ok(own.trialEndsAt, "a trial family");
    assert.deepEqual(await facts(J), { trialConsumed: true });
  });

  test("C-11: a closed family or an epoch mismatch keeps the existing INVITE_INVALID", async () => {
    const { OWNER, F, END } = await trialFamily();
    const code = await invite(OWNER, F);
    const J = await account("c11");
    clock.millis = END + 1;
    await db.doc(`families/${F}`).update({ familyEpoch: 2 }); // test data: the invite's epoch is now stale
    await refusedWithoutMutation(() => accept(J, code), "INVITE_INVALID", "C-11 epoch");
    await db.doc(`families/${F}`).update({ familyEpoch: 1, lifecycleState: "CLOSING", closureCaseId: "case-c11" });
    await refusedWithoutMutation(() => accept(J, code), "INVITE_INVALID", "C-11 closed");
  });

  test("C-13: an ACTIVE family with no trialEndsAt fails closed with INTERNAL and changes nothing", async () => {
    const { OWNER, F } = await trialFamily();
    const code = await invite(OWNER, F);
    await db.doc(`families/${F}`).update({ trialEndsAt: FieldValue.delete() }); // test data: missing trial information
    const J = await account("c13");
    await refusedWithoutMutation(() => accept(J, code), "INTERNAL", "C-13");
  });

  test("C-15: an existing member of a read-only family gets ALREADY_MEMBER", async () => {
    const { OWNER, F, END } = await trialFamily();
    const M = await account("c15");
    await accept(M, await invite(OWNER, F));
    clock.millis = END - HOUR;
    const code = await invite(OWNER, F);
    clock.millis = END + HOUR;
    await refusedWithoutMutation(() => accept(M, code), "ALREADY_MEMBER", "C-15");
  });

  test("C-16: a read-only family at capacity gets INVITE_FAMILY_READ_ONLY, not FAMILY_FULL", async () => {
    const { OWNER, F, END } = await trialFamily();
    for (let i = 1; i < FAMILY_MEMBER_CAPACITY; i++) await accept(await account(`c16-${i}`), await invite(OWNER, F));
    clock.millis = END - HOUR;
    const code = await invite(OWNER, F);
    clock.millis = END + HOUR;
    const X = await account("c16-x");
    await refusedWithoutMutation(() => accept(X, code), "INVITE_FAMILY_READ_ONLY", "C-16");
  });
});

describe("BC-ELIG-03 time, retry and concurrency (PL-PP-WP03-110)", () => {
  test("C-07: a retry that crosses trialEndsAt takes fresh time and is refused, nothing changes (NC-293 detector)", async () => {
    const { OWNER, F, END } = await trialFamily();
    clock.millis = END - HOUR;
    const code = await invite(OWNER, F);
    const J = await account("c07");
    clock.millis = END - 1; // the first attempt decides before expiry
    const attempts: number[] = [];
    const seam: SyncDeps = {
      ...deps,
      afterAcceptReads: async (attempt) => {
        attempts.push(attempt);
        if (attempt === 1) {
          clock.millis = END; // time passes while the attempt is aborted by contention
          throw Object.assign(new Error("injected contention (ABORTED)"), { code: 10 });
        }
      },
    };
    const before = await snapshotEverything();
    assert.equal(await outcome(accept(J, code, newOpId(), seam)), "INVITE_FAMILY_READ_ONLY", "the retry re-reads server time inside the transaction and refuses at trialEndsAt (NC-293 detector)");
    assert.deepEqual(attempts, [1, 2], "the Admin SDK retried the transaction once");
    assert.equal(await snapshotEverything(), before, "the retry at trialEndsAt re-evaluated access with fresh time and refused");
  });

  test("C-14: an attempt that decides before expiry and commits after it, without a retry, succeeds (ratified §4.3)", async () => {
    const { OWNER, F, END } = await trialFamily();
    clock.millis = END - HOUR;
    const code = await invite(OWNER, F);
    const J = await account("c14");
    clock.millis = END - 1;
    const attempts: number[] = [];
    const seam: SyncDeps = {
      ...deps,
      afterAcceptReads: async (attempt) => {
        attempts.push(attempt);
        clock.millis = END + HOUR; // the clock moves past expiry before this attempt commits
      },
    };
    const res = await accept(J, code, newOpId(), seam);
    assert.deepEqual(attempts, [1]);
    assert.equal(res.data.familyId, F);
    assert.equal(res.serverTime, new Date(END - 1).toISOString(), "decided at the attempt's own time");
    assert.deepEqual(await facts(J), { membershipAccepted: true });
  });

  test("C-06: concurrent acceptances of one code: a single winner in a READ_WRITE family", async () => {
    const { OWNER, F } = await trialFamily();
    const code = await invite(OWNER, F);
    const [a, b] = [await account("c06a"), await account("c06b")];
    const results = await Promise.allSettled([accept(a, code), accept(b, code)]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1, "exactly one acceptance commits");
    const loser = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    assert.equal((loser.reason as { code?: string }).code, "INVITE_INVALID");
    const members = (await db.collection(`families/${F}/members`).get()).docs.filter((d) => d.get("role") === "MEMBER");
    assert.equal(members.length, 1, "one membership");
  });

  test("C-06: concurrent acceptances into a READ_ONLY family are all refused; nothing changes", async () => {
    const { OWNER, F, END } = await trialFamily();
    clock.millis = END - HOUR;
    const code = await invite(OWNER, F);
    const [a, b, c] = [await account("c06c"), await account("c06d"), await account("c06e")];
    clock.millis = END + HOUR;
    const before = await snapshotEverything();
    const results = await Promise.allSettled([accept(a, code), accept(b, code), accept(c, code)]);
    for (const r of results) {
      assert.equal(r.status, "rejected");
      assert.equal(((r as PromiseRejectedResult).reason as { code?: string }).code, "INVITE_FAMILY_READ_ONLY");
    }
    assert.equal(await snapshotEverything(), before, "C-06 read-only: nothing changes");
  });
});

describe("BC-ELIG-03 replay and compatibility (PL-PP-WP03-111)", () => {
  test("C-08: an acceptance committed before expiry whose response was lost replays as success after expiry (NC-295 detector)", async () => {
    const { OWNER, F, END } = await trialFamily();
    clock.millis = END - HOUR;
    const code = await invite(OWNER, F);
    const J = await account("c08");
    const opId = newOpId();
    clock.millis = END - 1;
    const first = await accept(J, code, opId);
    const factsAfterFirst = await facts(J);
    const recsAfterFirst = await eligibilityDocs();
    clock.millis = END + 86_400_000;
    const before = await snapshotEverything();
    let replay: unknown;
    let replayError = "none";
    try {
      replay = await accept(J, code, opId);
    } catch (e) {
      replayError = (e as { code?: string }).code ?? String(e);
    }
    assert.equal(replayError, "none", "a committed acceptance is not retroactively refused after expiry (NC-295 detector)");
    assert.deepEqual(replay, first, "the committed acceptance is replayed, not refused as read-only after expiry");
    assert.equal(await snapshotEverything(), before, "the replay writes nothing");
    assert.deepEqual(await facts(J), factsAfterFirst);
    assert.equal(await eligibilityDocs(), recsAfterFirst);
  });

  test("C-08: the existing replay rules still apply: a different request with the same opId is IDEMPOTENCY_KEY_REUSED", async () => {
    const { OWNER, F, END } = await trialFamily();
    const J = await account("c08b");
    const opId = newOpId();
    await accept(J, await invite(OWNER, F), opId);
    const other = await invite(OWNER, F); // issued before expiry
    clock.millis = END + 1;
    await refusedWithoutMutation(() => accept(J, other, opId), "IDEMPOTENCY_KEY_REUSED", "C-08 mismatch");
  });

  test("C-12: simulated restored READ_WRITE access (a later trialEndsAt; no billing exists) permits acceptance after the original end", async () => {
    const { OWNER, F, END } = await trialFamily();
    clock.millis = END - HOUR;
    const code = await invite(OWNER, F);
    clock.millis = END + HOUR;
    await db.doc(`families/${F}`).update({ trialEndsAt: Timestamp.fromMillis(END + 30 * 86_400_000) }); // test data: access mode READ_WRITE again
    const J = await account("c12");
    const res = await accept(J, code);
    assert.equal(res.data.familyId, F);
  });
});
