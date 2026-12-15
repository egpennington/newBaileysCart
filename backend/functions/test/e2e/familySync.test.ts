/**
 * D3: BC-FAMILY-SYNC-01 end to end on the Emulator Suite (Sync Contract Rev 2). Three Auth-emulator
 * users, each in its own client SDK app: A (owner) and B (invited member) share family F1; C owns F2.
 * Writes go through the deployed-to-emulator callables; reads go to the Firestore emulator REST API
 * with each user's real emulator ID token, so the listItems/listMeta rules are exercised as clients
 * meet them. The Android listener integration is the next step (not covered here).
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
  const app = initializeApp({ projectId: PROJECT, apiKey: "demo-api-key", appId: `demo-sync-${label}` }, `sync-${label}`);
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
let C: Client;
let F1 = "";
let F2 = "";
let code = "";
const milk = newOpId();

before(async () => {
  await clearFirestore();
  await clearAuth();
  A = await newClient("a");
  B = await newClient("b");
  C = await newClient("c");
});

after(async () => {
  for (const c of clients) await deleteApp(c.app);
});

describe("the defining experience over the callable wire", () => {
  test("A creates family F1 and an invite; B accepts it", async () => {
    F1 = (await call<{ familyId: string }>(A, "familiesCreate", { apiVersion: V, opId: newOpId(), payload: {} })).familyId;
    const inv = await call<{ code: string | null }>(A, "invitesCreate", { apiVersion: V, opId: newOpId(), familyId: F1, familyEpoch: 1 });
    assert.ok(inv.code !== null);
    code = inv.code;
    const joined = await call<{ familyId: string; role: string }>(B, "invitesAccept", { apiVersion: V, opId: newOpId(), code });
    assert.deepEqual(joined, { familyId: F1, familyEpoch: 1, role: "MEMBER" });
  });

  test("A adds milk; B reads it from the shared list", async () => {
    await call(A, "itemsAdd", { apiVersion: V, opId: newOpId(), familyId: F1, familyEpoch: 1, itemId: milk, name: "Milk", category: "DAIRY", operationCreatedAtMs: Date.now() });
    assert.deepEqual((await list(B, F1))[milk], { name: "Milk", checked: false });
  });

  test("B checks milk off; A and B both see it checked", async () => {
    await call(B, "itemsEdit", { apiVersion: V, opId: newOpId(), familyId: F1, familyEpoch: 1, itemId: milk, patch: { checked: true }, operationCreatedAtMs: Date.now() });
    assert.equal((await list(A, F1))[milk]?.checked, true);
    assert.equal((await list(B, F1))[milk]?.checked, true);
  });

  test("B can read listMeta/current (the family epoch)", async () => {
    const r = await read(B, `families/${F1}/listMeta/current`);
    assert.equal(r.status, 200);
  });
});

describe("household C is isolated from F1", () => {
  test("C has its own family and list", async () => {
    F2 = (await call<{ familyId: string }>(C, "familiesCreate", { apiVersion: V, opId: newOpId(), payload: {} })).familyId;
    await call(C, "itemsAdd", { apiVersion: V, opId: newOpId(), familyId: F2, familyEpoch: 1, itemId: newOpId(), name: "C bread", category: "DRY", operationCreatedAtMs: Date.now() });
    assert.deepEqual(Object.values(await list(C, F2)).map((i) => i.name), ["C bread"]);
    assert.ok(!Object.values(await list(A, F1)).some((i) => i.name === "C bread"));
  });

  test("C's reads of F1 are denied by the rules; A's and B's reads of F2 likewise", async () => {
    assert.equal((await read(C, `families/${F1}/listItems`)).status, 403);
    assert.equal((await read(C, `families/${F1}/listItems/${milk}`)).status, 403);
    assert.equal((await read(C, `families/${F1}/listMeta/current`)).status, 403);
    assert.equal((await read(A, `families/${F2}/listItems`)).status, 403);
    assert.equal((await read(B, `families/${F2}/listItems`)).status, 403);
  });

  test("C's writes to F1 are rejected (NOT_FOUND) and the used invite is INVITE_INVALID", async () => {
    const base = { apiVersion: V, familyId: F1, familyEpoch: 1, operationCreatedAtMs: Date.now() };
    assert.equal(await rejectedCode(C, "itemsAdd", { ...base, opId: newOpId(), itemId: newOpId(), name: "x", category: "MISC" }), "NOT_FOUND");
    assert.equal(await rejectedCode(C, "itemsEdit", { ...base, opId: newOpId(), itemId: milk, patch: { checked: false } }), "NOT_FOUND");
    assert.equal(await rejectedCode(C, "itemsDelete", { ...base, opId: newOpId(), itemId: milk }), "NOT_FOUND");
    assert.equal(await rejectedCode(C, "invitesCreate", { apiVersion: V, familyId: F1, familyEpoch: 1, opId: newOpId() }), "NOT_FOUND");
    assert.equal(await rejectedCode(C, "invitesAccept", { apiVersion: V, opId: newOpId(), code }), "INVITE_INVALID");
    assert.equal((await list(A, F1))[milk]?.checked, true);
  });
});

// BC-PLAY-READY-01 R1b (A3-PLAY subset): the three new callables over the wire (PL-PP-WP03-52).
describe("R1b callables over the wire", () => {
  test("A names itself; B previews a fresh invite (name, inviter, expiry only) without consuming it", async () => {
    assert.deepEqual(await call(A, "accountSetProfile", { apiVersion: V, opId: newOpId(), payload: { displayName: "Mom" } }), { displayName: "Mom" });
    const inv = await call<{ code: string }>(A, "invitesCreate", { apiVersion: V, opId: newOpId(), familyId: F1, familyEpoch: 1 });
    const seen = await call<Record<string, unknown>>(C, "invitesPreview", { apiVersion: V, code: inv.code });
    assert.deepEqual(Object.keys(seen).sort(), ["expiresAt", "familyName", "inviterName"]);
    assert.equal(seen["inviterName"], "Mom");
    assert.ok(!JSON.stringify(seen).includes(F1));
    // C (a third household) learned the name but still cannot read F1's list.
    assert.equal((await read(C, `families/${F1}/listItems`)).status, 403);
  });

  test("members.list: B sees both members with roles; C gets NOT_FOUND", async () => {
    const res = await call<{ members: { displayName: string | null; role: string; isSelf: boolean }[] }>(B, "membersList", { apiVersion: V, familyId: F1 });
    assert.deepEqual(res.members.map((m) => [m.displayName, m.role, m.isSelf]), [["Mom", "OWNER", false], [null, "MEMBER", true]]);
    assert.equal(await rejectedCode(C, "membersList", { apiVersion: V, familyId: F1 }), "NOT_FOUND");
  });

  test("profiles and preview rate-limit records are not client-readable", async () => {
    assert.equal((await read(B, `users/${A.user.uid}`)).status, 403);
    assert.equal((await read(A, `users/${A.user.uid}`)).status, 403);
    assert.equal((await read(C, `invitePreviewThrottles/${C.user.uid}`)).status, 403);
  });
});

// BC-PLAY-READY-01 R2 (A3-PLAY R2 amendment): members.remove, members.leave and account.delete over
// the wire (PL-PP-WP03-55, -56). These run last: they end B's membership in F1.
describe("R2 callables over the wire", () => {
  test("members.remove: A gets B's opaque memberRef and removes B; B loses list access at once", async () => {
    const res = await call<{ members: { role: string; memberRef: string | null }[] }>(A, "membersList", { apiVersion: V, familyId: F1 });
    const ref = res.members.find((m) => m.role === "MEMBER")?.memberRef;
    assert.match(ref ?? "", /^[A-Za-z0-9_-]{22}$/);
    assert.ok(!JSON.stringify(res).includes(B.user.uid));
    assert.equal(await rejectedCode(B, "membersRemove", { apiVersion: V, opId: newOpId(), familyId: F1, familyEpoch: 1, memberRef: ref }), "OWNER_REQUIRED");
    assert.deepEqual(await call(A, "membersRemove", { apiVersion: V, opId: newOpId(), familyId: F1, familyEpoch: 1, memberRef: ref }), { familyId: F1, removed: true });
    assert.equal((await read(B, `families/${F1}/listItems`)).status, 403);
    assert.equal(await rejectedCode(B, "itemsAdd", { apiVersion: V, opId: newOpId(), familyId: F1, familyEpoch: 1, itemId: newOpId(), name: "x", category: "MISC", operationCreatedAtMs: Date.now() }), "MEMBERSHIP_REVOKED");
    assert.equal((await read(A, `families/${F1}/listItems`)).status, 200);
  });

  test("members.leave: the owner is refused; a former member's leave is a success", async () => {
    assert.equal(await rejectedCode(A, "membersLeave", { apiVersion: V, opId: newOpId(), familyId: F1, familyEpoch: 1 }), "OWNER_CANNOT_LEAVE");
    assert.deepEqual(await call(B, "membersLeave", { apiVersion: V, opId: newOpId(), familyId: F1, familyEpoch: 1 }), { familyId: F1, left: true });
  });

  test("account.delete: a freshly signed-in owner deletes their account; the family closes; the Auth user is gone", async () => {
    const D = await newClient("r2-delete");
    const fam = await call<{ familyId: string }>(D, "familiesCreate", { apiVersion: V, opId: newOpId(), payload: { displayName: "Ds" } });
    assert.deepEqual(await call(D, "accountDelete", { apiVersion: V, opId: newOpId() }), { deletion: "COMPLETED" });
    await assert.rejects(adminAuth.getUser(D.user.uid), (e: { code?: string }) => e.code === "auth/user-not-found");
    const rec = await adminFamily(fam.familyId);
    assert.equal(rec["lifecycleState"], "DELETION_PENDING");
  });
});

async function adminFamily(familyId: string): Promise<Record<string, unknown>> {
  const { db } = await import("../support/emulator.js");
  return (await db.doc(`families/${familyId}`).get()).data() ?? {};
}
