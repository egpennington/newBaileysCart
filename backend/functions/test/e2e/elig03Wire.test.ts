/**
 * BC-ELIG-03 over the callable wire (PL-PP-WP03-111; C-17 server side; D2): the Functions emulator runs
 * the production wiring (no test seam). A valid invitation into a family whose trial has ended is
 * rejected as `functions/failed-precondition` with the domain code INVITE_FAMILY_READ_ONLY,
 * retryable false and empty details, and nothing is written. Trial expiry is arranged by moving the
 * family's trialEndsAt into the past (emulator test data; the deployed clock cannot be moved).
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
import { AUTH_HOST, PROJECT, adminAuth, clearAuth, clearFirestore, db, newOpId } from "../support/emulator.js";

const V = "v0.4";
interface Client {
  readonly app: FirebaseApp;
  readonly functions: Functions;
  readonly user: User;
}
const clients: Client[] = [];

async function newClient(label: string, email: string): Promise<Client> {
  const app = initializeApp({ projectId: PROJECT, apiKey: "demo-api-key", appId: `demo-elig03-${label}` }, `elig03-${label}-${newOpId().slice(0, 6)}`);
  const auth = getAuth(app);
  connectAuthEmulator(auth, `http://${AUTH_HOST}`, { disableWarnings: true });
  const functions = getFunctions(app, "us-central1");
  connectFunctionsEmulator(functions, "127.0.0.1", 5001);
  const cred = await createUserWithEmailAndPassword(auth, email, "elig03-password-1");
  await adminAuth.updateUser(cred.user.uid, { emailVerified: true });
  await cred.user.getIdToken(true);
  const client = { app, functions, user: cred.user };
  clients.push(client);
  return client;
}
async function call<T>(c: Client, name: string, data: unknown): Promise<T> {
  return ((await httpsCallable(c.functions, name)(data)).data as { data: T }).data;
}

before(async () => {
  await clearFirestore();
  await clearAuth();
});
after(async () => {
  for (const c of clients) await deleteApp(c.app);
});

describe("BC-ELIG-03 over the wire", () => {
  test("a late acceptance into a read-only family: failed-precondition / INVITE_FAMILY_READ_ONLY, non-retryable, empty details, nothing written", async () => {
    const owner = await newClient("owner", "elig03-owner@example.com");
    const fam = await call<{ familyId: string }>(owner, "familiesCreate", { apiVersion: V, opId: newOpId(), payload: { displayName: "Wire" } });
    const inv = await call<{ code: string }>(owner, "invitesCreate", { apiVersion: V, opId: newOpId(), familyId: fam.familyId, familyEpoch: 1 });
    await db.doc(`families/${fam.familyId}`).update({ trialEndsAt: Timestamp.fromMillis(Date.now() - 60_000) }); // the trial has ended
    const joiner = await newClient("joiner", "elig03-joiner@example.com");
    const invites = JSON.stringify((await db.collection("invites").get()).docs.map((d) => d.data()));
    let caught: unknown;
    try {
      await httpsCallable(joiner.functions, "invitesAccept")({ apiVersion: V, opId: newOpId(), code: inv.code });
    } catch (err) {
      caught = err;
    }
    const e = caught as { code: string; message: string; details: { status: string; error: { code: string; retryable: boolean; details: unknown } } };
    assert.equal(e?.code, "functions/failed-precondition");
    assert.match(e.message, /^Family is read-only\./, "server message (the client SDK appends the HTTP status)");
    assert.deepEqual(e.details.error, { code: "INVITE_FAMILY_READ_ONLY", retryable: false, details: {} });
    assert.equal(JSON.stringify((await db.collection("invites").get()).docs.map((d) => d.data())), invites, "the invite is unchanged");
    assert.equal((await db.doc(`families/${fam.familyId}/members/${joiner.user.uid}`).get()).exists, false);
    assert.equal((await db.doc(`users/${joiner.user.uid}`).get()).exists, false, "no user document (no eligibility fields)");
    const s = await call<{ eligibility: unknown }>(joiner, "accountGetSession", { apiVersion: V });
    assert.deepEqual(s.eligibility, { trial: "ELIGIBLE", reason: "NONE" });
  });
});
