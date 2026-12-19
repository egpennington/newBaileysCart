/**
 * BC-DEL-02 (reverse-membership attribution cleanup; A3-PLAY R2 §4 "Other members' invitedBy naming
 * the account -> Set to null"), against the Firestore and Auth emulators. Handlers and workers are
 * called directly with a FakeClock; the callable wire is in test/e2e/del02Wire.test.ts.
 *
 * Since C-4, invites.accept no longer writes `invitedBy`, so every scenario that needs attribution
 * seeds the pre-BC-DEL-02 stored shape (`invitedBy: <inviter uid>` on the member document and on the
 * reverse edge) directly: exactly what accept wrote before this change.
 *
 * Test labels follow the F-1 corrective specification (T1-T8) and CipherMuse's CM-F1-01..05.
 * Assertion messages that name a negative control are its mutation-specific detector (CQ-NCI-01).
 */
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { DocumentReference } from "firebase-admin/firestore";
import { Timestamp } from "firebase-admin/firestore";
import { FakeBillingProvider } from "../../src/billing/fakeProvider.js";
import { accountDeleteHandler } from "../../src/commands/accountDelete.js";
import type { AccountDeleteDeps } from "../../src/commands/accountDelete.js";
import { accountGetSessionHandler } from "../../src/commands/accountGetSession.js";
import { familiesCreateHandler } from "../../src/commands/familiesCreate.js";
import { invitesAcceptHandler, invitesCreateHandler, itemsAddHandler } from "../../src/commands/familySync.js";
import { membersListHandler } from "../../src/commands/membersList.js";
import { retryDelayMs } from "../../src/domain/lifecycle.js";
import { scrubReverseEdges } from "../../src/ops/scrubReverseEdges.js";
import type { CleanupHooks, CleanupPoint, DeletionStep } from "../../src/persistence/accountDeletion.js";
import { deletionRecordId, firebaseAuthPort, remainingReferences } from "../../src/persistence/accountDeletion.js";
import { runAccountDeletionWork, runPurgeWork } from "../../src/workers/deletionWorkers.js";
import { FakeClock, adminAuth, clearAuth, clearFirestore, db, newOpId, uniqueUid } from "../support/emulator.js";
import { World } from "../support/lifecycle.js";

const T0 = Date.UTC(2026, 11, 18, 12, 0, 0, 0);
const clock = new FakeClock(T0);
const V = "v0.4";
const createFamily = familiesCreateHandler({ db, clock });
const createInvite = invitesCreateHandler({ db, clock });
const acceptInvite = invitesAcceptHandler({ db, clock });
const realAuth = firebaseAuthPort(adminAuth);
const verified = (uid: string) => ({ uid, emailVerified: true });
const signedIn = (uid: string) => ({ uid, emailVerified: true, authTimeSeconds: Math.floor(clock.nowMillis() / 1000) });
const deleteReq = () => ({ apiVersion: V, opId: newOpId() });
const deleter = (over: Partial<AccountDeleteDeps> = {}) =>
  accountDeleteHandler({ db, clock, provider: new FakeBillingProvider(), auth: realAuth, log: () => undefined, ...over });
const workDeps = (over: { cleanupHooks?: CleanupHooks } = {}) => ({ db, clock, auth: realAuth, log: () => undefined, ...over });
const injected = () => Object.assign(new Error("injected"), { code: "INJECTED" });
const failOnce = (step: DeletionStep) => {
  let armed = true;
  return (s: DeletionStep | "finalize") => {
    if (armed && s === step) {
      armed = false;
      throw injected();
    }
  };
};
const data = async (p: string) => (await db.doc(p).get()).data();
const exists = async (p: string) => (await db.doc(p).get()).exists;
const edgePath = (uid: string, familyId: string) => `users/${uid}/memberships/${familyId}`;
const memberPath = (familyId: string, uid: string) => `families/${familyId}/members/${uid}`;

async function family(owner: string, name: string): Promise<string> {
  await adminAuth.createUser({ uid: owner }).catch(() => undefined);
  return (await createFamily(verified(owner), { apiVersion: V, opId: newOpId(), payload: { displayName: name } })).data.familyId;
}
async function join(uid: string, owner: string, familyId: string): Promise<void> {
  await adminAuth.createUser({ uid }).catch(() => undefined);
  const code = (await createInvite(verified(owner), { apiVersion: V, opId: newOpId(), familyId, familyEpoch: 1 })).data.code;
  await acceptInvite(verified(uid), { apiVersion: V, opId: newOpId(), code });
}
/** The pre-BC-DEL-02 stored shape: accept wrote the inviter's uid to both membership documents. */
async function seedAttribution(familyId: string, memberUid: string, inviter: string): Promise<void> {
  await db.doc(memberPath(familyId, memberUid)).update({ invitedBy: inviter });
  await db.doc(edgePath(memberUid, familyId)).update({ invitedBy: inviter });
}
/** An extra (historical) member of a family in the pre-BC-DEL-02 shape, on both documents. */
async function seedMember(familyId: string, inviter: string, state: "ACTIVE" | "REVOKED" = "REVOKED"): Promise<string> {
  const uid = uniqueUid("del02-hist");
  const doc = { role: "MEMBER", state, joinedAt: Timestamp.fromMillis(T0 - 86_400_000), invitedBy: inviter, ...(state === "REVOKED" ? { endReason: "LEFT", revokedAt: Timestamp.fromMillis(T0 - 3_600_000) } : {}) };
  await db.doc(memberPath(familyId, uid)).set(doc);
  await db.doc(edgePath(uid, familyId)).set(doc);
  return uid;
}
/** A reverse edge whose family is gone (or any family id given), pre-BC-DEL-02 shape. */
async function seedResidue(inviter: string, opts: { familyId?: string; state?: string; holder?: string } = {}): Promise<string> {
  const holder = opts.holder ?? uniqueUid("del02-holder");
  const familyId = opts.familyId ?? `gone-${uniqueUid("f")}`;
  const state = opts.state ?? "REVOKED";
  await db.doc(edgePath(holder, familyId)).set({
    role: "MEMBER",
    state,
    joinedAt: Timestamp.fromMillis(T0 - 30 * 86_400_000),
    invitedBy: inviter,
    ...(state === "REVOKED" ? { endReason: "FAMILY_DELETED", revokedAt: Timestamp.fromMillis(T0 - 20 * 86_400_000) } : {}),
  });
  return edgePath(holder, familyId);
}
async function purgedPlaceholder(familyId: string): Promise<void> {
  await db.doc(`families/${familyId}`).set({
    ownerUid: "redacted",
    lifecycleState: "DELETION_PENDING",
    familyEpoch: 1,
    lifecycleRevision: 3,
    closureCaseId: null,
    contentPurgedAt: Timestamp.fromMillis(T0 - 10 * 86_400_000),
    schemaVersion: 1,
  });
}

/** Every document in the emulator: path -> canonical JSON of its data (and its update time, if asked). */
async function dumpDatabase(withUpdateTime = false): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const canon = (v: unknown): unknown => {
    if (v instanceof Timestamp) return { $ts: v.toMillis() };
    if (Array.isArray(v)) return v.map(canon);
    if (v !== null && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])]));
    return v;
  };
  const walk = async (refs: readonly DocumentReference[]): Promise<void> => {
    for (const ref of refs) {
      const snap = await ref.get();
      if (snap.exists) out.set(ref.path, JSON.stringify({ d: canon(snap.data()), ...(withUpdateTime ? { u: snap.updateTime?.toMillis() } : {}) }));
      for (const sub of await ref.listCollections()) await walk(await sub.listDocuments());
    }
  };
  for (const col of await db.listCollections()) await walk(await col.listDocuments());
  return out;
}
/** Paths whose content differs between two dumps (added, removed or changed). */
function changedPaths(before: Map<string, string>, after: Map<string, string>): string[] {
  const keys = new Set([...before.keys(), ...after.keys()]);
  return [...keys].filter((k) => before.get(k) !== after.get(k)).sort();
}
/** The fields that differ between two versions of one document. */
function changedFields(before: string | undefined, after: string | undefined): string[] {
  const a = (before ? (JSON.parse(before) as { d: Record<string, unknown> }).d : {}) as Record<string, unknown>;
  const b = (after ? (JSON.parse(after) as { d: Record<string, unknown> }).d : {}) as Record<string, unknown>;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k])).sort();
}

/** Mom owns F with Joe; Cara owns H with Joe. Joe's attribution is seeded in the pre-fix shape. */
async function households() {
  const MOM = uniqueUid("del02-mom");
  const JOE = uniqueUid("del02-joe");
  const CARA = uniqueUid("del02-cara");
  const F = await family(MOM, "The Parks");
  const H = await family(CARA, "The Cs");
  await join(JOE, MOM, F);
  await join(JOE, CARA, H);
  await seedAttribution(F, JOE, MOM);
  await seedAttribution(H, JOE, CARA);
  return { MOM, JOE, CARA, F, H };
}

beforeEach(async () => {
  await clearFirestore();
  await clearAuth();
  clock.millis = T0;
});

describe("BC-DEL-02 C-2: account deletion clears both membership documents (T1, CM-F1-05)", () => {
  test("T1: the owner deletes the account; Joe's reverse edge is clear before the purge (observed before C-3 runs), and stays clear after it", async () => {
    const { MOM, JOE, CARA, F, H } = await households();
    const isolated = [memberPath(H, JOE), edgePath(JOE, H), memberPath(H, CARA), edgePath(CARA, H), `families/${H}`];
    const before = await dumpDatabase();
    let atC2: Record<string, unknown> | undefined;
    const cleanupHooks: CleanupHooks = {
      at: async (p: CleanupPoint) => {
        if (p.kind === "familyAttributionDone") atC2 = await data(edgePath(JOE, F));
      },
    };
    const res = await deleter({ cleanupHooks })(signedIn(MOM), deleteReq());
    assert.equal(res.data.deletion, "COMPLETED");
    // CM-F1-05: observed after C-2 and before C-3, so C-3 cannot mask a defective C-2.
    assert.ok(atC2 !== undefined, "the C-2 observation point ran");
    assert.equal(atC2["invitedBy"], null, "C-2 clears the reverse edge together with the member document (NC-F1b detector)");
    assert.equal((await data(memberPath(F, JOE)))?.["invitedBy"], null);
    assert.equal((await data(edgePath(JOE, F)))?.["invitedBy"], null, "clear before the purge");
    // Isolation: Cara's family and Joe's attribution there are untouched.
    const after = await dumpDatabase();
    for (const p of isolated) assert.equal(after.get(p), before.get(p), `unchanged: ${p}`);
    assert.equal((await data(edgePath(JOE, H)))?.["invitedBy"], CARA);
    // The purge later ends the edge; attribution stays null.
    assert.deepEqual(await runPurgeWork({ db, clock }), ["PURGED"]);
    const edge = await data(edgePath(JOE, F));
    assert.equal(edge?.["invitedBy"], null);
    assert.equal(edge?.["state"], "REVOKED");
    assert.equal(edge?.["endReason"], "FAMILY_DELETED");
    assert.deepEqual(await remainingReferences(db, MOM), []);
  });

  test("C-2 across pages: every member naming the owner (historical members included) is cleared on both documents", async () => {
    const { MOM, JOE, F } = await households();
    const others = [];
    for (let i = 0; i < 5; i++) others.push(await seedMember(F, MOM));
    const res = await deleter({ cleanupHooks: { pageSize: 2 } })(signedIn(MOM), deleteReq());
    assert.equal(res.data.deletion, "COMPLETED");
    for (const m of [JOE, ...others]) {
      assert.equal((await data(memberPath(F, m)))?.["invitedBy"], null, `member ${m}`);
      assert.equal((await data(edgePath(m, F)))?.["invitedBy"], null, `edge ${m}`);
    }
    assert.deepEqual(await remainingReferences(db, MOM), []);
  });
});

describe("BC-DEL-02 C-1: the purge scrubs every reverse edge before the members list goes (T2-T4)", () => {
  test("T2: with account cleanup failed, the purge alone scrubs the edge and attests; cleanup then completes", async () => {
    const { MOM, JOE, F } = await households();
    assert.equal((await deleter({ failBefore: failOnce("dataDeleted") })(signedIn(MOM), deleteReq())).data.deletion, "IN_PROGRESS");
    assert.equal((await data(edgePath(JOE, F)))?.["invitedBy"], MOM, "precondition: cleanup has not run");
    assert.deepEqual(await runPurgeWork({ db, clock }), ["PURGED"]);
    const edge = await data(edgePath(JOE, F));
    assert.equal(edge?.["invitedBy"], null, "the purge alone scrubs the reverse edge's attribution (NC-F1a detector)");
    assert.equal(edge?.["endReason"], "FAMILY_DELETED");
    const job = await data(`purgeJobs/${F}`);
    assert.ok(job?.["edgesScrubbedAt"] instanceof Timestamp, "attestation time");
    assert.equal(job?.["edgesScrubbed"], 2, "Mom's and Joe's reverse edges");
    clock.advance(retryDelayMs(1));
    assert.deepEqual((await runAccountDeletionWork(workDeps())).outcomes, ["COMPLETED"]);
    assert.deepEqual(await remainingReferences(db, MOM), []);
  });

  test("T3: a failure before content deletion leaves the members list intact and the edges already scrubbed; the retry keeps the first attestation", async () => {
    const { MOM, JOE, F } = await households();
    await deleter({ failBefore: failOnce("dataDeleted") })(signedIn(MOM), deleteReq());
    let armed = true;
    const cleanupHooks: CleanupHooks = {
      at: (p) => {
        if (p.kind === "beforeContentDelete" && armed) {
          armed = false;
          throw injected();
        }
      },
    };
    assert.deepEqual(await runPurgeWork({ db, clock, cleanupHooks }), ["RETRY_SCHEDULED"]);
    const edge = await data(edgePath(JOE, F));
    assert.equal(edge?.["invitedBy"], null, "the scrub completes before any content deletion (NC-F1c detector)");
    assert.equal(edge?.["state"], "REVOKED");
    assert.equal((await db.collection(`families/${F}/members`).get()).size, 2, "members list intact after the failure");
    const first = (await data(`purgeJobs/${F}`))?.["edgesScrubbedAt"] as Timestamp;
    assert.ok(first instanceof Timestamp);
    clock.advance(retryDelayMs(1));
    assert.deepEqual(await runPurgeWork({ db, clock, cleanupHooks }), ["PURGED"]);
    const job = await data(`purgeJobs/${F}`);
    assert.equal(job?.["state"], "DONE");
    assert.equal((job?.["edgesScrubbedAt"] as Timestamp).toMillis(), first.toMillis(), "the first attestation is kept");
    assert.equal(job?.["edgesScrubbed"], 2);
    assert.equal((await db.collection(`families/${F}/members`).get()).size, 0);
    assert.equal((await data(edgePath(JOE, F)))?.["invitedBy"], null);
  });

  test("T4: a member deletes their own account while the purge runs; their deleted edge is never recreated", async () => {
    const { MOM, JOE, F } = await households();
    await deleter({ failBefore: failOnce("dataDeleted") })(signedIn(MOM), deleteReq());
    let joeOutcome = "";
    let raced = false;
    const cleanupHooks: CleanupHooks = {
      at: async (p) => {
        if (p.kind === "membersPageRead" && !raced) {
          raced = true;
          assert.ok(p.ids.includes(JOE), "Joe was read in this page");
          joeOutcome = (await deleter()(signedIn(JOE), deleteReq())).data.deletion;
        }
      },
    };
    assert.deepEqual(await runPurgeWork({ db, clock, cleanupHooks }), ["PURGED"]);
    assert.equal(joeOutcome, "COMPLETED");
    assert.equal(await exists(edgePath(JOE, F)), false, "a reverse edge deleted concurrently is never resurrected (NC-F1d detector)");
    assert.equal((await db.collection(`users/${JOE}/memberships`).get()).size, 0);
    const job = await data(`purgeJobs/${F}`);
    assert.equal(job?.["state"], "DONE");
    assert.equal(job?.["edgesScrubbed"], 1, "only Mom's edge was still present");
  });

  test("CM-DEL02-R03: the edge's own state decides the ending: an ended member's ACTIVE edge ends; an ACTIVE member's ended edge keeps its lifecycle metadata; both lose attribution", async () => {
    const { MOM, F } = await households();
    // Mismatched historical documents (pre-BC-DEL-02 shape, attribution naming Mom on both sides).
    const LEFT_AT = Timestamp.fromMillis(T0 - 5 * 86_400_000);
    const joined = Timestamp.fromMillis(T0 - 40 * 86_400_000);
    const ann = uniqueUid("del02-ann"); // member document ended, reverse edge still ACTIVE
    await db.doc(memberPath(F, ann)).set({ role: "MEMBER", state: "REVOKED", endReason: "LEFT", revokedAt: LEFT_AT, joinedAt: joined, invitedBy: MOM });
    await db.doc(edgePath(ann, F)).set({ role: "MEMBER", state: "ACTIVE", joinedAt: joined, invitedBy: MOM });
    const ben = uniqueUid("del02-ben"); // member document ACTIVE, reverse edge already ended
    await db.doc(memberPath(F, ben)).set({ role: "MEMBER", state: "ACTIVE", joinedAt: joined, invitedBy: MOM });
    await db.doc(edgePath(ben, F)).set({ role: "MEMBER", state: "REVOKED", endReason: "LEFT", revokedAt: LEFT_AT, joinedAt: joined, invitedBy: MOM });
    await deleter({ failBefore: failOnce("dataDeleted") })(signedIn(MOM), deleteReq());
    clock.advance(60_000);
    assert.deepEqual(await runPurgeWork({ db, clock }), ["PURGED"]);
    const annEdge = await data(edgePath(ann, F));
    assert.equal(annEdge?.["state"], "REVOKED", "an ended member's ACTIVE reverse edge is ended by the purge (NC-312 detector)");
    assert.equal(annEdge?.["endReason"], "FAMILY_DELETED");
    assert.equal((annEdge?.["revokedAt"] as Timestamp).toMillis(), T0 + 60_000);
    assert.equal(annEdge?.["invitedBy"], null, "attribution cleared on the ended member's edge");
    assert.equal((annEdge?.["joinedAt"] as Timestamp).toMillis(), joined.toMillis());
    const benEdge = await data(edgePath(ben, F));
    assert.deepEqual(
      { state: benEdge?.["state"], endReason: benEdge?.["endReason"], revokedAt: (benEdge?.["revokedAt"] as Timestamp).toMillis() },
      { state: "REVOKED", endReason: "LEFT", revokedAt: LEFT_AT.toMillis() },
      "an already-ended reverse edge keeps its lifecycle metadata, even when its member document says ACTIVE (NC-313 detector)",
    );
    assert.equal(benEdge?.["invitedBy"], null, "attribution cleared on the ended edge");
    assert.equal((benEdge?.["joinedAt"] as Timestamp).toMillis(), joined.toMillis());
  });

  test("C-1 across pages with a failure part-way: no attestation, members list intact; the retry finishes and attests every edge", async () => {
    const { MOM, JOE, F } = await households();
    const others = [];
    for (let i = 0; i < 4; i++) others.push(await seedMember(F, MOM, i % 2 === 0 ? "ACTIVE" : "REVOKED"));
    await deleter({ failBefore: failOnce("dataDeleted") })(signedIn(MOM), deleteReq());
    let pages = 0;
    let armed = true;
    const cleanupHooks: CleanupHooks = {
      pageSize: 2,
      at: (p) => {
        if (p.kind !== "membersPageRead") return;
        pages += 1;
        if (armed && pages === 2) {
          armed = false;
          throw injected();
        }
      },
    };
    assert.deepEqual(await runPurgeWork({ db, clock, cleanupHooks }), ["RETRY_SCHEDULED"]);
    const job1 = await data(`purgeJobs/${F}`);
    assert.equal(job1?.["edgesScrubbedAt"], undefined, "no attestation after a partial scrub (NC-F1m detector)");
    assert.equal(job1?.["edgesScrubbed"], undefined);
    assert.equal((await db.collection(`families/${F}/members`).get()).size, 6, "members list intact");
    const all = [MOM, JOE, ...others];
    const cleanAfterFirst = (await Promise.all(all.map((m) => data(edgePath(m, F))))).filter((e) => e?.["invitedBy"] == null && e?.["state"] !== "ACTIVE").length;
    assert.equal(cleanAfterFirst >= 2 && cleanAfterFirst < 6, true, `partial progress kept (${cleanAfterFirst})`);
    clock.advance(retryDelayMs(1));
    assert.deepEqual(await runPurgeWork({ db, clock, cleanupHooks }), ["PURGED"]);
    const job2 = await data(`purgeJobs/${F}`);
    assert.equal(job2?.["edgesScrubbed"], 6, "every reverse edge attested");
    for (const m of all) {
      const e = await data(edgePath(m, F));
      assert.ok(e !== undefined && (e["invitedBy"] === null || !("invitedBy" in e)), `edge ${m} carries no attribution`);
      assert.notEqual(e?.["state"], "ACTIVE", `edge ${m} ended`);
    }
  });
});

describe("BC-DEL-02 C-3: residue found by uid, revalidated in its transaction (T5b, CM-F1-01, CM-F1-03)", () => {
  async function inviter(): Promise<string> {
    const X = uniqueUid("del02-x");
    await adminAuth.createUser({ uid: X });
    return X;
  }

  test("T5(b): an account whose invitations outlived their families: deletion clears the residue by uid; the database changes nowhere else", async () => {
    const X = await inviter();
    const gone = await seedResidue(X);
    const purgedId = `purged-${uniqueUid("f")}`;
    await purgedPlaceholder(purgedId);
    const purged = await seedResidue(X, { familyId: purgedId });
    const live = await family(uniqueUid("del02-owner"), "Live");
    const unrelated = await seedResidue(uniqueUid("del02-y"), { familyId: live, state: "ACTIVE" });
    const before = await dumpDatabase();
    assert.equal((await deleter()(signedIn(X), deleteReq())).data.deletion, "COMPLETED");
    for (const p of [gone, purged]) assert.equal((await data(p))?.["invitedBy"], null, "C-3 clears residue whose family is gone or purged (NC-F1e detector)");
    assert.deepEqual(await remainingReferences(db, X), []);
    // T7: only the two edges' invitedBy, plus the deletion record, changed.
    const after = await dumpDatabase();
    assert.deepEqual(changedPaths(before, after), [`accountDeletions/${deletionRecordId(X)}`, gone, purged].sort());
    for (const p of [gone, purged]) assert.deepEqual(changedFields(before.get(p), after.get(p)), ["invitedBy"]);
    assert.equal(after.get(unrelated), before.get(unrelated));
  });

  test("CM-F1-01: an edge whose attribution changes after selection, or that disappears, is not modified; a cleared edge keeps every other field", async () => {
    const X = await inviter();
    const changed = await seedResidue(X);
    const removed = await seedResidue(X);
    const cleared = await seedResidue(X, { state: "ACTIVE" });
    const beforeCleared = await data(cleared);
    let raced = false;
    const cleanupHooks: CleanupHooks = {
      at: async (p) => {
        if (p.kind === "residuePageSelected" && !raced) {
          raced = true;
          assert.equal(p.refs.length, 3, "all three selected");
          await db.doc(changed).update({ invitedBy: "someone-else" });
          await db.doc(removed).delete();
        }
      },
    };
    assert.equal((await deleter({ cleanupHooks })(signedIn(X), deleteReq())).data.deletion, "COMPLETED");
    assert.equal((await data(changed))?.["invitedBy"], "someone-else", "attribution changed after selection is left as it is (NC-F1g detector)");
    assert.equal(await exists(removed), false, "an edge deleted after selection is not recreated");
    const after = await data(cleared);
    assert.equal(after?.["invitedBy"], null);
    const { invitedBy: _a, ...restBefore } = beforeCleared ?? {};
    const { invitedBy: _b, ...restAfter } = after ?? {};
    assert.deepEqual(restAfter, restBefore, "C-3 changes attribution only: state, role and timestamps are preserved (NC-F1h detector)");
  });

  test("CM-F1-03: residue across several pages is cleared with none skipped", async () => {
    const X = await inviter();
    const edges = [];
    for (let i = 0; i < 5; i++) edges.push(await seedResidue(X));
    assert.equal((await deleter({ cleanupHooks: { pageSize: 2 } })(signedIn(X), deleteReq())).data.deletion, "COMPLETED");
    for (const e of edges) assert.equal((await data(e))?.["invitedBy"], null, "every residue edge across pages is cleared (NC-F1l detector)");
  });

  test("CM-F1-03: a failure after partial progress leaves the record PENDING; the worker's retry finishes without recreating anything", async () => {
    const X = await inviter();
    const edges = [];
    for (let i = 0; i < 5; i++) edges.push(await seedResidue(X));
    let armed = true;
    const cleanupHooks: CleanupHooks = {
      pageSize: 2,
      at: (p) => {
        if (p.kind === "residuePageDone" && armed) {
          armed = false;
          throw injected();
        }
      },
    };
    assert.equal((await deleter({ cleanupHooks })(signedIn(X), deleteReq())).data.deletion, "IN_PROGRESS");
    const rec = await data(`accountDeletions/${deletionRecordId(X)}`);
    assert.equal(rec?.["state"], "PENDING");
    assert.equal((rec?.["steps"] as Record<string, boolean>)["dataDeleted"], false);
    const clearedFirst = (await Promise.all(edges.map(data))).filter((e) => e?.["invitedBy"] === null).length;
    assert.equal(clearedFirst, 2, "the first page's progress is kept");
    clock.advance(retryDelayMs(1));
    assert.deepEqual((await runAccountDeletionWork(workDeps({ cleanupHooks: { pageSize: 2 } }))).outcomes, ["COMPLETED"]);
    for (const e of edges) assert.equal((await data(e))?.["invitedBy"], null);
    assert.equal((await db.collectionGroup("memberships").get()).size, 5, "no edge created or lost");
  });
});

describe("BC-DEL-02 C-6 (R2): attribution-only remediation of every attributed membership document (A-1 to A-8, CM-F1-02, CM-F1-03, T7)", () => {
  const zero = { absent: 0, purged: 0, deletionPending: 0, live: 0 };
  const counts = (over: { examined?: number; cleared?: number; skippedChanged?: number; byFamily?: Partial<typeof zero> } = {}) => ({
    examined: over.examined ?? 0,
    cleared: over.cleared ?? 0,
    skippedChanged: over.skippedChanged ?? 0,
    skippedUnexpectedPath: 0,
    byFamily: { ...zero, ...(over.byFamily ?? {}) },
  });
  const session = accountGetSessionHandler({ db, clock, integrityLog: () => undefined });
  const addItem = itemsAddHandler({ db, clock });
  const listMembers = membersListHandler({ db, clock });
  const injectedOnce = (kind: CleanupPoint["kind"], collection?: string): NonNullable<CleanupHooks["at"]> => {
    let armed = true;
    return (p) => {
      if (armed && p.kind === kind && (collection === undefined || (p.kind === "beforeSelect" && p.collection === collection))) {
        armed = false;
        throw injected();
      }
    };
  };

  test("A-1: a live ACTIVE family: apply clears invitedBy on the reverse edge and the member document only; the member keeps full access", async () => {
    const { JOE, F, H } = await households();
    const before = await dumpDatabase();
    const res = await scrubReverseEdges(db, "apply");
    assert.equal((await data(edgePath(JOE, F)))?.["invitedBy"], null, "a live family's reverse-edge attribution is cleared (NC-314 detector)");
    assert.equal((await data(memberPath(F, JOE)))?.["invitedBy"], null, "a live family's member-document attribution is cleared (NC-320 detector)");
    assert.equal((await data(edgePath(JOE, F)))?.["state"], "ACTIVE", "remediation never ends a membership: attribution only (NC-315 detector)");
    assert.equal((await data(memberPath(F, JOE)))?.["state"], "ACTIVE");
    assert.deepEqual(res, {
      mode: "apply",
      reverseEdges: counts({ examined: 2, cleared: 2, byFamily: { live: 2 } }),
      memberDocuments: counts({ examined: 2, cleared: 2, byFamily: { live: 2 } }),
      clean: false,
    });
    // T7: only the four attributed documents changed, and only their invitedBy.
    const after = await dumpDatabase();
    const touched = [memberPath(F, JOE), edgePath(JOE, F), memberPath(H, JOE), edgePath(JOE, H)].sort();
    assert.deepEqual(changedPaths(before, after), touched);
    for (const p of touched) assert.deepEqual(changedFields(before.get(p), after.get(p)), ["invitedBy"]);
    // Access is unchanged: session, members.list and a write.
    assert.ok((await session(verified(JOE), { apiVersion: V })).data.joinedFamilies.some((f) => f.familyId === F && f.accessMode === "READ_WRITE"));
    assert.equal((await listMembers(verified(JOE), { apiVersion: V, familyId: F })).data.members.length, 2);
    await addItem(verified(JOE), { apiVersion: V, opId: newOpId(), familyId: F, familyEpoch: 1, itemId: randomUUID(), name: "Milk", category: "DAIRY", operationCreatedAtMs: clock.nowMillis() });
  });

  test("A-2: a DELETION_PENDING family whose purge is in FAILED_REVIEW: both documents are cleared; the job, the family and the members list are untouched", async () => {
    const { MOM, JOE, F, H } = await households();
    await deleter({ failBefore: failOnce("dataDeleted") })(signedIn(MOM), deleteReq());
    await db.doc(`purgeJobs/${F}`).update({ state: "FAILED_REVIEW", attempts: 8, lastErrorCode: "INJECTED" });
    const before = await dumpDatabase(true);
    const res = await scrubReverseEdges(db, "apply");
    assert.equal((await data(edgePath(JOE, F)))?.["invitedBy"], null, "FAILED_REVIEW-purge family: reverse edge cleared");
    assert.equal((await data(memberPath(F, JOE)))?.["invitedBy"], null, "FAILED_REVIEW-purge family: member document cleared");
    const after = await dumpDatabase(true);
    for (const p of [`purgeJobs/${F}`, `families/${F}`]) assert.equal(after.get(p), before.get(p), `unchanged: ${p}`);
    assert.equal((await db.collection(`families/${F}/members`).get()).size, 2);
    assert.deepEqual(changedPaths(before, after), [memberPath(F, JOE), edgePath(JOE, F), memberPath(H, JOE), edgePath(JOE, H)].sort());
    assert.deepEqual(res.reverseEdges.byFamily, { ...zero, deletionPending: 1, live: 1 });
    assert.deepEqual(res.memberDocuments.byFamily, { ...zero, deletionPending: 1, live: 1 });
  });

  test("A-3: a CLOSING family in its recovery window: both documents are cleared; the owner can still restore it", async () => {
    const w = new World();
    const { uid, familyId } = await w.trialFamily("del02-closer");
    const member = await w.member(familyId, "del02-m");
    for (const p of [memberPath(familyId, member), edgePath(member, familyId)]) await db.doc(p).update({ invitedBy: uid });
    await w.close(verified(uid), await w.closeReq(uid, familyId));
    assert.equal((await data(`families/${familyId}`))?.["lifecycleState"], "CLOSING");
    const res = await scrubReverseEdges(db, "apply");
    for (const p of [memberPath(familyId, member), edgePath(member, familyId)]) assert.equal((await data(p))?.["invitedBy"], null, p);
    assert.equal(res.reverseEdges.cleared + res.memberDocuments.cleared, 2);
    w.clock.advance(3_600_000);
    const restored = await w.restore(verified(uid), w.restoreReq(familyId));
    assert.equal(restored.data.lifecycleState, "ACTIVE");
  });

  test("A-4: absent and purged families: reverse edges are cleared, attribution only; the database changes nowhere else", async () => {
    const gone = await seedResidue(uniqueUid("del02-x"));
    const purgedId = `purged-${uniqueUid("f")}`;
    await purgedPlaceholder(purgedId);
    const purged = await seedResidue(uniqueUid("del02-y"), { familyId: purgedId, state: "ACTIVE" });
    const before = await dumpDatabase(true);
    const res = await scrubReverseEdges(db, "apply");
    assert.deepEqual(res.reverseEdges, counts({ examined: 2, cleared: 2, byFamily: { absent: 1, purged: 1 } }));
    assert.deepEqual(res.memberDocuments, counts());
    const after = await dumpDatabase(true);
    assert.deepEqual(changedPaths(before, after), [gone, purged].sort());
    for (const p of [gone, purged]) assert.deepEqual(changedFields(before.get(p), after.get(p)), ["invitedBy"]);
    assert.equal((await data(purged))?.["state"], "ACTIVE");
  });

  test("A-5: a document deleted, or whose attribution changes, between selection and execution is not modified and never recreated (both collections)", async () => {
    const { JOE, F, H } = await households();
    const cleanupHooks: CleanupHooks = {
      at: async (p) => {
        if (p.kind !== "residuePageSelected" || p.refs.length === 0) return;
        if (p.refs[0]?.path.startsWith("users/")) {
          await db.doc(edgePath(JOE, F)).update({ invitedBy: "changed" });
          await db.doc(edgePath(JOE, H)).delete();
        } else {
          await db.doc(memberPath(F, JOE)).update({ invitedBy: "changed" });
          await db.doc(memberPath(H, JOE)).delete();
        }
      },
    };
    const res = await scrubReverseEdges(db, "apply", cleanupHooks);
    assert.equal(await exists(edgePath(JOE, H)), false, "a reverse edge deleted after selection is never recreated (NC-317 detector)");
    assert.equal(await exists(memberPath(H, JOE)), false, "a member document deleted after selection is never recreated (NC-317 detector)");
    assert.equal((await data(edgePath(JOE, F)))?.["invitedBy"], "changed", "an attribution changed after selection is left as it is (NC-316 detector)");
    assert.equal((await data(memberPath(F, JOE)))?.["invitedBy"], "changed", "an attribution changed after selection is left as it is (NC-316 detector)");
    assert.deepEqual([res.reverseEdges.cleared, res.reverseEdges.skippedChanged, res.memberDocuments.cleared, res.memberDocuments.skippedChanged], [0, 2, 0, 2]);
  });

  test("A-6: dry-run writes nothing (not even same-value writes) and reports counts by collection and family state", async () => {
    await households(); // live: 2 reverse edges, 2 member documents
    await seedResidue(uniqueUid("del02-x")); // absent
    const purgedId = `purged-${uniqueUid("f")}`;
    await purgedPlaceholder(purgedId);
    await seedResidue(uniqueUid("del02-y"), { familyId: purgedId }); // purged
    const pendingId = `pending-${uniqueUid("f")}`;
    await db.doc(`families/${pendingId}`).set({ ownerUid: "someone", lifecycleState: "DELETION_PENDING", familyEpoch: 1, schemaVersion: 1 });
    const holder = uniqueUid("del02-z");
    await seedResidue("someone", { familyId: pendingId, holder });
    await db.doc(memberPath(pendingId, holder)).set({ role: "MEMBER", state: "ACTIVE", joinedAt: Timestamp.fromMillis(T0), invitedBy: "someone" });
    await db.doc(edgePath(uniqueUid("del02-plain"), `gone-${uniqueUid("f")}`)).set({ role: "MEMBER", state: "REVOKED", joinedAt: Timestamp.fromMillis(T0) });
    const before = await dumpDatabase(true);
    const dry = await scrubReverseEdges(db, "dry-run");
    assert.deepEqual(changedPaths(before, await dumpDatabase(true)), [], "dry-run performs no write, not even a same-value one (NC-318 detector)");
    assert.deepEqual(dry, {
      mode: "dry-run",
      reverseEdges: counts({ examined: 5, byFamily: { absent: 1, purged: 1, deletionPending: 1, live: 2 } }),
      memberDocuments: counts({ examined: 3, byFamily: { deletionPending: 1, live: 2 } }),
      clean: false,
    });
  });

  test("A-7: after apply, a closing dry-run reports zero in both collections; attribution left in either collection is never reported clean; a failed query is never reported as zero", async () => {
    await households();
    await seedResidue(uniqueUid("del02-x"));
    await scrubReverseEdges(db, "apply");
    const closing = await scrubReverseEdges(db, "dry-run");
    assert.deepEqual(closing, { mode: "dry-run", reverseEdges: counts(), memberDocuments: counts(), clean: true });
    // Attribution left only on a member document: not clean.
    const F2 = await family(uniqueUid("del02-o2"), "Second");
    const m2 = uniqueUid("del02-m2");
    await db.doc(memberPath(F2, m2)).set({ role: "MEMBER", state: "ACTIVE", joinedAt: Timestamp.fromMillis(T0), invitedBy: "x" });
    const residual = await scrubReverseEdges(db, "dry-run");
    assert.equal(residual.clean, false, "a member document still carrying attribution is never reported clean (NC-323 detector)");
    assert.equal(residual.memberDocuments.examined, 1);
    // A failed selection rejects; no result (and so no zero) is produced.
    for (const collection of ["memberships", "members"]) {
      await assert.rejects(scrubReverseEdges(db, "dry-run", { at: injectedOnce("beforeSelect", collection) }), /injected/, `a failed ${collection} query is never reported as zero (NC-322 detector)`);
    }
  });

  test("A-8: across pages, interrupted after the first page, a rerun finishes both collections with nothing skipped or recreated", async () => {
    const F = await family(uniqueUid("del02-own"), "Pages");
    const docs: string[] = [];
    for (let i = 0; i < 3; i++) {
      const m = await seedMember(F, "old-owner", "ACTIVE");
      docs.push(memberPath(F, m), edgePath(m, F));
    }
    await assert.rejects(scrubReverseEdges(db, "apply", { pageSize: 2, at: injectedOnce("residuePageDone") }), /injected/);
    assert.equal((await Promise.all(docs.map(data))).filter((d) => d?.["invitedBy"] === null).length, 2, "the first page's progress is kept");
    const rest = await scrubReverseEdges(db, "apply", { pageSize: 2 });
    for (const d of docs) assert.equal((await data(d))?.["invitedBy"], null, "every attributed document across pages is cleared (NC-319 detector)");
    assert.equal(rest.reverseEdges.cleared + rest.memberDocuments.cleared, 4);
    assert.equal((await db.collectionGroup("memberships").get()).size, 4, "3 member edges + the owner's edge; none created or lost");
    assert.equal((await db.collectionGroup("members").get()).size, 4);
    const closing = await scrubReverseEdges(db, "dry-run", { pageSize: 2 });
    assert.equal(closing.clean, true);
  });

  test("the operator script runs against the emulator, prints counts only, refuses an unapproved project, and its closing dry-run reports clean", async () => {
    const { JOE } = await households();
    const root = fileURLToPath(new URL("../../../../../", import.meta.url));
    const script = path.join(root, "scripts/ops/scrub-reverse-edges.mjs");
    const run = (args: string[], env: NodeJS.ProcessEnv = process.env) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env });
    const dry = run(["--project", "demo-newbaileyscart", "--mode", "dry-run"]);
    assert.equal(dry.status, 0, dry.stderr);
    const out = JSON.parse(dry.stdout) as { reverseEdges: { examined: number }; memberDocuments: { examined: number }; clean: boolean };
    assert.deepEqual([out.reverseEdges.examined, out.memberDocuments.examined, out.clean], [2, 2, false]);
    assert.ok(!dry.stdout.includes(JOE) && !dry.stdout.includes("users/") && !dry.stdout.includes("families/"), "counts only");
    const bad = run(["--project", "someone-elses-project", "--mode", "dry-run"]);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /refused: only/);
    assert.equal(bad.stdout, "", "a refused run prints no result");
    assert.equal(run(["--project", "demo-newbaileyscart", "--mode", "everything"]).status, 2);
    assert.equal(run(["--project", "demo-newbaileyscart", "--mode", "apply"], { ...process.env, GOOGLE_APPLICATION_CREDENTIALS: "x.json" }).status, 2);
    const apply = run(["--project", "demo-newbaileyscart", "--mode", "apply"]);
    assert.equal(apply.status, 0, apply.stderr);
    const applied = JSON.parse(apply.stdout) as { reverseEdges: { cleared: number }; memberDocuments: { cleared: number } };
    assert.deepEqual([applied.reverseEdges.cleared, applied.memberDocuments.cleared], [2, 2]);
    const closing = run(["--project", "demo-newbaileyscart", "--mode", "dry-run"]);
    assert.equal(closing.status, 0);
    assert.equal((JSON.parse(closing.stdout) as { clean: boolean }).clean, true);
  });
});

describe("BC-DEL-02 C-4: invites.accept no longer collects attribution (T8)", () => {
  test("T8: an acceptance writes no invitedBy to the member document or the reverse edge", async () => {
    const MOM = uniqueUid("del02-mom");
    const JOE = uniqueUid("del02-joe");
    const F = await family(MOM, "The Parks");
    await join(JOE, MOM, F);
    for (const p of [memberPath(F, JOE), edgePath(JOE, F)]) {
      const d = await data(p);
      assert.ok(d !== undefined, p);
      assert.ok(!("invitedBy" in d), `no invitedBy on ${p} (NC-F1f detector)`);
      assert.deepEqual(Object.keys(d).sort(), ["joinedAt", "role", "state"]);
    }
  });
});
