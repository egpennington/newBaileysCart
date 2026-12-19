/**
 * BC-DEL-02 over the callable wire (production wiring in src/index.ts, real Auth-emulator ID tokens):
 *   - invitesAccept stores no `invitedBy` on either membership document (C-4, T8);
 *   - an owner's accountDelete clears a member's pre-BC-DEL-02 attribution on both documents (C-2),
 *     then the production purge worker ends the edge without attribution (C-1);
 *   - an inviter whose families are long gone deletes the account; the residue is cleared by uid (C-3).
 * No test hook is set anywhere here: the deployed handler and worker run as wired.
 */
import { strict as assert } from "node:assert";
import { after, before, describe, test } from "node:test";
import { deleteApp, initializeApp } from "@firebase/app";
import type { FirebaseApp } from "@firebase/app";
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from "@firebase/auth";
import type { User } from "@firebase/auth";
import { connectFunctionsEmulator, getFunctions, httpsCallable } from "@firebase/functions";
import type { Functions } from "@firebase/functions";
import { Timestamp } from "firebase-admin/firestore";
import { systemClock } from "../../src/domain/clock.js";
import { remainingReferences } from "../../src/persistence/accountDeletion.js";
import { runPurgeWork } from "../../src/workers/deletionWorkers.js";
import { AUTH_HOST, PROJECT, adminAuth, clearAuth, clearFirestore, db, newOpId } from "../support/emulator.js";

const REGION = "us-central1";
const V = "v0.4";

interface Client {
  readonly app: FirebaseApp;
  readonly functions: Functions;
  readonly user: User;
}
const clients: Client[] = [];

async function newClient(label: string): Promise<Client> {
  const app = initializeApp({ projectId: PROJECT, apiKey: "demo-api-key", appId: `demo-del02-${label}` }, `del02-${label}`);
  const auth = getAuth(app);
  connectAuthEmulator(auth, `http://${AUTH_HOST}`, { disableWarnings: true });
  const functions = getFunctions(app, REGION);
  connectFunctionsEmulator(functions, "127.0.0.1", 5001);
  const cred = await createUserWithEmailAndPassword(auth, `del02-${label}-${newOpId().slice(0, 8)}@example.com`, "del02-password-1");
  await adminAuth.updateUser(cred.user.uid, { emailVerified: true });
  await cred.user.getIdToken(true);
  const client = { app, functions, user: cred.user };
  clients.push(client);
  return client;
}

async function call<T>(c: Client, name: string, data: unknown): Promise<T> {
  const res = await httpsCallable(c.functions, name)(data);
  return (res.data as { data: T }).data;
}
const data = async (p: string) => (await db.doc(p).get()).data();

before(async () => {
  await clearFirestore();
  await clearAuth();
});

after(async () => {
  for (const c of clients) await deleteApp(c.app);
});

describe("BC-DEL-02 over the wire", () => {
  test("invitesAccept stores no invitedBy; the owner's deletion and the purge leave the member's edge without attribution", async () => {
    const O = await newClient("owner");
    const M = await newClient("member");
    const F = (await call<{ familyId: string }>(O, "familiesCreate", { apiVersion: V, opId: newOpId(), payload: { displayName: "Os" } })).familyId;
    const invite = await call<{ code: string }>(O, "invitesCreate", { apiVersion: V, opId: newOpId(), familyId: F, familyEpoch: 1 });
    await call(M, "invitesAccept", { apiVersion: V, opId: newOpId(), code: invite.code });
    const member = `families/${F}/members/${M.user.uid}`;
    const edge = `users/${M.user.uid}/memberships/${F}`;
    for (const p of [member, edge]) assert.deepEqual(Object.keys((await data(p)) ?? {}).sort(), ["joinedAt", "role", "state"], `C-4: ${p}`);
    // The pre-BC-DEL-02 shape, as accept wrote it before C-4.
    for (const p of [member, edge]) await db.doc(p).update({ invitedBy: O.user.uid });
    assert.deepEqual(await call(O, "accountDelete", { apiVersion: V, opId: newOpId() }), { deletion: "COMPLETED" });
    assert.equal((await data(member))?.["invitedBy"], null, "C-2: member document");
    assert.equal((await data(edge))?.["invitedBy"], null, "C-2: reverse edge, before any purge");
    assert.equal((await data(edge))?.["state"], "ACTIVE", "the purge, not account cleanup, ends the edge");
    assert.deepEqual(await runPurgeWork({ db, clock: systemClock }), ["PURGED"]);
    const ended = await data(edge);
    assert.equal(ended?.["endReason"], "FAMILY_DELETED");
    assert.equal(ended?.["invitedBy"], null);
    const job = await data(`purgeJobs/${F}`);
    assert.ok(job?.["edgesScrubbedAt"] instanceof Timestamp);
    assert.equal(job?.["edgesScrubbed"], 1, "only the member's edge remained (the owner's went with the account)");
    assert.deepEqual(await remainingReferences(db, O.user.uid), []);
  });

  test("an inviter whose families are gone deletes the account: residue is cleared by uid, nothing else on the edge changes", async () => {
    const X = await newClient("inviter");
    const holder = `del02-holder-${newOpId().slice(0, 8)}`;
    const residue = `users/${holder}/memberships/gone-${newOpId().slice(0, 8)}`;
    const shape = { role: "MEMBER", state: "REVOKED", endReason: "FAMILY_DELETED", joinedAt: Timestamp.fromMillis(Date.UTC(2026, 10, 1)), revokedAt: Timestamp.fromMillis(Date.UTC(2026, 10, 20)) };
    await db.doc(residue).set({ ...shape, invitedBy: X.user.uid });
    assert.deepEqual(await call(X, "accountDelete", { apiVersion: V, opId: newOpId() }), { deletion: "COMPLETED" });
    assert.deepEqual(await data(residue), { ...shape, invitedBy: null });
    assert.deepEqual(await remainingReferences(db, X.user.uid), []);
  });
});
