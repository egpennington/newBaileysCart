/**
 * D3: BC-UX-01 "Clear purchased items" over the callable wire (contract amendment: `items.delete`
 * `ifChecked`, error ITEM_NOT_PURCHASED). A (owner) and B (member) share F1.
 */
import { strict as assert } from "node:assert";
import { after, before, describe, test } from "node:test";
import { deleteApp, initializeApp } from "@firebase/app";
import type { FirebaseApp } from "@firebase/app";
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from "@firebase/auth";
import type { User } from "@firebase/auth";
import { connectFunctionsEmulator, getFunctions, httpsCallable } from "@firebase/functions";
import type { Functions } from "@firebase/functions";
import { AUTH_HOST, FIRESTORE_HOST, PROJECT, adminAuth, clearAuth, clearFirestore, newOpId } from "../support/emulator.js";

const REGION = "us-central1";
const DOCS = `http://${FIRESTORE_HOST}/v1/projects/${PROJECT}/databases/(default)/documents`;
const V = "v0.4";

interface Client {
  readonly app: FirebaseApp;
  readonly functions: Functions;
  readonly user: User;
}

const clients: Client[] = [];

async function newClient(label: string): Promise<Client> {
  const app = initializeApp({ projectId: PROJECT, apiKey: "demo-api-key", appId: `demo-uxclear-${label}` }, `uxclear-${label}`);
  const auth = getAuth(app);
  connectAuthEmulator(auth, `http://${AUTH_HOST}`, { disableWarnings: true });
  const functions = getFunctions(app, REGION);
  connectFunctionsEmulator(functions, "127.0.0.1", 5001);
  const cred = await createUserWithEmailAndPassword(auth, `${label}-${newOpId().slice(0, 8)}@example.com`, "sync-password-1");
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

/** The domain code from the API v0.4 rejection envelope carried in HttpsError.details. */
async function rejectedCode(c: Client, name: string, data: unknown): Promise<string> {
  try {
    await httpsCallable(c.functions, name)(data);
  } catch (err) {
    return (err as { details: { error: { code: string } } }).details.error.code;
  }
  assert.fail(`${name} unexpectedly succeeded`);
}

async function read(c: Client, path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${DOCS}/${path}`, { headers: { Authorization: `Bearer ${await c.user.getIdToken()}` } });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

interface ListedItem {
  readonly name: string;
  readonly checked: boolean;
}

async function list(c: Client, familyId: string): Promise<Record<string, ListedItem>> {
  const r = await read(c, `families/${familyId}/listItems`);
  assert.equal(r.status, 200);
  const docs = (r.body["documents"] ?? []) as { name: string; fields: Record<string, { stringValue?: string; booleanValue?: boolean }> }[];
  return Object.fromEntries(
    docs.map((d) => [d.name.split("/").pop() ?? "", { name: d.fields["name"]?.stringValue ?? "", checked: d.fields["checked"]?.booleanValue ?? false }]),
  );
}

let A: Client;
let B: Client;
let F1 = "";
const base = () => ({ apiVersion: V, opId: newOpId(), familyId: F1, familyEpoch: 1, operationCreatedAtMs: Date.now() });

before(async () => {
  await clearFirestore();
  await clearAuth();
  A = await newClient("a");
  B = await newClient("b");
  F1 = (await call<{ familyId: string }>(A, "familiesCreate", { apiVersion: V, opId: newOpId(), payload: {} })).familyId;
  const inv = await call<{ code: string | null }>(A, "invitesCreate", { apiVersion: V, opId: newOpId(), familyId: F1, familyEpoch: 1 });
  assert.ok(inv.code !== null);
  await call(B, "invitesAccept", { apiVersion: V, opId: newOpId(), code: inv.code });
});

after(async () => {
  for (const c of clients) await deleteApp(c.app);
});

describe("itemsDelete ifChecked over the wire (WP03-89)", () => {
  test("a purchased item is cleared; an unchecked one is kept with ITEM_NOT_PURCHASED", async () => {
    const bought = newOpId();
    const needed = newOpId();
    await call(A, "itemsAdd", { ...base(), itemId: bought, name: "Coffee", category: "DRY" });
    await call(A, "itemsAdd", { ...base(), itemId: needed, name: "Coffee", category: "DRY" });
    await call(B, "itemsEdit", { ...base(), itemId: bought, patch: { checked: true } });
    await call(B, "itemsDelete", { ...base(), itemId: bought, ifChecked: true });
    assert.equal(await rejectedCode(B, "itemsDelete", { ...base(), itemId: needed, ifChecked: true }), "ITEM_NOT_PURCHASED");
    const items = await list(A, F1);
    assert.equal(items[bought], undefined);
    assert.deepEqual(items[needed], { name: "Coffee", checked: false });
  });

  test("ifChecked other than true is VALIDATION_FAILED", async () => {
    const id = newOpId();
    await call(A, "itemsAdd", { ...base(), itemId: id, name: "Tea", category: "DRY" });
    assert.equal(await rejectedCode(B, "itemsDelete", { ...base(), itemId: id, ifChecked: false }), "VALIDATION_FAILED");
    assert.ok((await list(A, F1))[id]);
  });
});
