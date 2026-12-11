/**
 * BC-ELIG-01 over the callable wire (PL-PP-WP03-72, -73, -79; D2): the Functions emulator uses the
 * demo-only test keys. A deleted account's address, re-registered and confirmed, gets no second trial;
 * the refusal is `failed-precondition` / SUBSCRIPTION_REQUIRED and writes nothing; the session carries
 * the eligibility hints.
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

const V = "v0.4";
interface Client {
  readonly app: FirebaseApp;
  readonly functions: Functions;
  readonly user: User;
}
const clients: Client[] = [];

async function newClient(label: string, email: string): Promise<Client> {
  const app = initializeApp({ projectId: PROJECT, apiKey: "demo-api-key", appId: `demo-elig-${label}` }, `elig-${label}-${newOpId().slice(0, 6)}`);
  const auth = getAuth(app);
  connectAuthEmulator(auth, `http://${AUTH_HOST}`, { disableWarnings: true });
  const functions = getFunctions(app, "us-central1");
  connectFunctionsEmulator(functions, "127.0.0.1", 5001);
  const cred = await createUserWithEmailAndPassword(auth, email, "elig-password-1");
  await adminAuth.updateUser(cred.user.uid, { emailVerified: true });
  await cred.user.getIdToken(true);
  const client = { app, functions, user: cred.user };
  clients.push(client);
  return client;
}
async function call<T>(c: Client, name: string, data: unknown): Promise<T> {
  return ((await httpsCallable(c.functions, name)(data)).data as { data: T }).data;
}
async function rejection(c: Client, name: string, data: unknown): Promise<{ code: string; domain: string }> {
  try {
    await httpsCallable(c.functions, name)(data);
  } catch (err) {
    const e = err as { code: string; details: { error: { code: string } } };
    return { code: e.code, domain: e.details.error.code };
  }
  assert.fail(`${name} unexpectedly succeeded`);
}

before(async () => {
  await clearFirestore();
  await clearAuth();
});
after(async () => {
  for (const c of clients) await deleteApp(c.app);
});

describe("BC-ELIG-01 over the wire", () => {
  test("first account: confirmEmail binds nothing, the trial is granted, the session says INELIGIBLE afterwards", async () => {
    const A = await newClient("a", "wire-same@example.com");
    assert.deepEqual(await call(A, "accountConfirmEmail", { apiVersion: V, opId: newOpId() }), { bound: 0 });
    const fam = await call<{ lifecycleState: string }>(A, "familiesCreate", { apiVersion: V, opId: newOpId(), payload: { displayName: "Wire" } });
    assert.equal(fam.lifecycleState, "ACTIVE");
    const s = await call<{ eligibility: unknown; endedMembership: boolean; trialEligible: boolean }>(A, "accountGetSession", { apiVersion: V });
    assert.deepEqual([s.eligibility, s.endedMembership, s.trialEligible], [{ trial: "INELIGIBLE", reason: "PRIOR_TRIAL" }, false, false]);
    assert.deepEqual(await call(A, "accountDelete", { apiVersion: V, opId: newOpId() }), { deletion: "COMPLETED" });
  });

  test("the same address re-registered: confirmEmail adopts the history; create is refused with nothing written", async () => {
    const B = await newClient("b", "Wire-Same@Example.com");
    assert.deepEqual(await call(B, "accountConfirmEmail", { apiVersion: V, opId: newOpId() }), { bound: 1 });
    const families = (await db.collection("families").get()).size;
    const r = await rejection(B, "familiesCreate", { apiVersion: V, opId: newOpId(), payload: { displayName: "Again" } });
    assert.deepEqual(r, { code: "functions/failed-precondition", domain: "SUBSCRIPTION_REQUIRED" });
    assert.equal((await db.collection("families").get()).size, families, "no family written");
    assert.equal((await db.doc(`users/${B.user.uid}`).get()).get("ownedFamilyId") ?? null, null);
  });

  test("an unverified address can't confirm", async () => {
    const app = initializeApp({ projectId: PROJECT, apiKey: "demo-api-key", appId: "demo-elig-u" }, `elig-u-${newOpId().slice(0, 6)}`);
    const auth = getAuth(app);
    connectAuthEmulator(auth, `http://${AUTH_HOST}`, { disableWarnings: true });
    const functions = getFunctions(app, "us-central1");
    connectFunctionsEmulator(functions, "127.0.0.1", 5001);
    const cred = await createUserWithEmailAndPassword(auth, "wire-unverified@example.com", "elig-password-1");
    const U = { app, functions, user: cred.user };
    clients.push(U);
    const r = await rejection(U, "accountConfirmEmail", { apiVersion: V, opId: newOpId() });
    assert.equal(r.domain, "EMAIL_VERIFICATION_REQUIRED");
  });
});
