/**
 * BC-R4b F-1 (register v1.27; PL-PP-WP03-70, D2 over the callable wire): account.delete through the
 * Functions emulator with real Auth-emulator ID tokens.
 *   - a just-registered account (unverified, no name, no family) deletes itself (rule 6);
 *   - a member cannot point account.delete at the owner or the family (NC-202 detector over the wire);
 *     the owner, the family and its list are unchanged; the member's own deletion leaves them intact.
 */
import { strict as assert } from "node:assert";
import { after, before, describe, test } from "node:test";
import { deleteApp, initializeApp } from "@firebase/app";
import type { FirebaseApp } from "@firebase/app";
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from "@firebase/auth";
import type { User } from "@firebase/auth";
import { connectFunctionsEmulator, getFunctions, httpsCallable } from "@firebase/functions";
import type { Functions } from "@firebase/functions";
import { AUTH_HOST, PROJECT, adminAuth, clearAuth, clearFirestore, db, newOpId } from "../support/emulator.js";

const REGION = "us-central1";
const V = "v0.4";

interface Client {
  readonly app: FirebaseApp;
  readonly functions: Functions;
  readonly user: User;
}
const clients: Client[] = [];

async function newClient(label: string, verified: boolean): Promise<Client> {
  const app = initializeApp({ projectId: PROJECT, apiKey: "demo-api-key", appId: `demo-f1-${label}` }, `f1-${label}`);
  const auth = getAuth(app);
  connectAuthEmulator(auth, `http://${AUTH_HOST}`, { disableWarnings: true });
  const functions = getFunctions(app, REGION);
  connectFunctionsEmulator(functions, "127.0.0.1", 5001);
  const cred = await createUserWithEmailAndPassword(auth, `f1-${label}-${newOpId().slice(0, 8)}@example.com`, "f1-password-1");
  if (verified) {
    await adminAuth.updateUser(cred.user.uid, { emailVerified: true });
    await cred.user.getIdToken(true);
  }
  const client = { app, functions, user: cred.user };
  clients.push(client);
  return client;
}

async function call<T>(c: Client, name: string, data: unknown): Promise<T> {
  const res = await httpsCallable(c.functions, name)(data);
  return (res.data as { data: T }).data;
}

/** The HttpsError code and the API v0.4 domain code and reason. */
async function rejection(c: Client, name: string, data: unknown): Promise<{ code: string; domain: string; reason: string | undefined }> {
  try {
    await httpsCallable(c.functions, name)(data);
  } catch (err) {
    const e = err as { code: string; details: { error: { code: string; details?: { reason?: string } } } };
    return { code: e.code, domain: e.details.error.code, reason: e.details.error.details?.reason };
  }
  assert.fail(`${name} unexpectedly succeeded`);
}

const snapshot = async (familyId: string, ownerUid: string) => ({
  family: (await db.doc(`families/${familyId}`).get()).data(),
  items: (await db.collection(`families/${familyId}/listItems`).get()).docs.map((d) => d.id).sort(),
  owner: (await db.doc(`users/${ownerUid}`).get()).data(),
  ownerAuth: (await adminAuth.getUser(ownerUid)).uid,
});

before(async () => {
  await clearFirestore();
  await clearAuth();
});

after(async () => {
  for (const c of clients) await deleteApp(c.app);
});

describe("F-1 account.delete over the wire", () => {
  test("rule 6: a just-registered account (unverified, no name, no family) deletes itself", async () => {
    const N = await newClient("new", false);
    assert.equal(N.user.emailVerified, false);
    assert.deepEqual(await call(N, "accountDelete", { apiVersion: V, opId: newOpId() }), { deletion: "COMPLETED" });
    await assert.rejects(adminAuth.getUser(N.user.uid), (e: { code?: string }) => e.code === "auth/user-not-found");
    assert.equal((await db.doc(`users/${N.user.uid}`).get()).exists, false);
  });

  test("NC-202 detector: a member can't aim account.delete at the owner or the family; their own deletion is personal only", async () => {
    const O = await newClient("owner", true);
    const M = await newClient("member", true);
    const F = (await call<{ familyId: string }>(O, "familiesCreate", { apiVersion: V, opId: newOpId(), payload: { displayName: "Os" } })).familyId;
    const invite = await call<{ code: string }>(O, "invitesCreate", { apiVersion: V, opId: newOpId(), familyId: F, familyEpoch: 1 });
    await call(M, "invitesAccept", { apiVersion: V, opId: newOpId(), code: invite.code });
    await call(O, "itemsAdd", { apiVersion: V, opId: newOpId(), familyId: F, familyEpoch: 1, itemId: newOpId(), name: "Milk", category: "DAIRY", operationCreatedAtMs: Date.now() });
    const before = await snapshot(F, O.user.uid);

    for (const extra of [{ uid: O.user.uid }, { targetUid: O.user.uid }, { familyId: F }]) {
      const r = await rejection(M, "accountDelete", { apiVersion: V, opId: newOpId(), ...extra });
      assert.equal(r.code, "functions/invalid-argument", JSON.stringify(extra));
      assert.equal(r.domain, "VALIDATION_FAILED");
      assert.equal(r.reason, "UNKNOWN_FIELD");
    }
    assert.deepEqual(await snapshot(F, O.user.uid), before, "nothing changed");
    assert.equal((await adminAuth.getUser(M.user.uid)).uid, M.user.uid, "the member is not deleted by a refused request");

    assert.deepEqual(await call(M, "accountDelete", { apiVersion: V, opId: newOpId() }), { deletion: "COMPLETED" });
    await assert.rejects(adminAuth.getUser(M.user.uid), (e: { code?: string }) => e.code === "auth/user-not-found");
    const afterwards = await snapshot(F, O.user.uid);
    assert.equal(afterwards.family?.["lifecycleState"], "ACTIVE");
    assert.deepEqual(afterwards.items, before.items);
    assert.equal(afterwards.ownerAuth, O.user.uid);
    assert.deepEqual(afterwards.owner, before.owner);
  });
});
