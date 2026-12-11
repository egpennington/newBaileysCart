/**
 * BC-ELIG-01 rules (PL-PP-WP03-83; NC-234 detector): no client can read, list, query or write the
 * eligibility records, or the account's own eligibility fields on users/{uid}. Same method as
 * denyAll.test.ts (Firestore emulator REST, unsigned test tokens; proves rule evaluation only).
 */
import { strict as assert } from "node:assert";
import { before, describe, test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import { FIRESTORE_HOST, PROJECT, clearFirestore, db } from "../support/emulator.js";

const BASE = `http://${FIRESTORE_HOST}/v1/projects/${PROJECT}/databases/(default)/documents`;
const HOLDER = "elig-rules-holder";
const RECORD = "k1.rules-probe-record";

function unsignedToken(uid: string): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  return `${b64({ alg: "none", typ: "JWT" })}.${b64({
    iss: `https://securetoken.google.com/${PROJECT}`,
    aud: PROJECT,
    sub: uid,
    user_id: uid,
    iat: now,
    exp: now + 3600,
    auth_time: now,
    email: `${uid}@example.com`,
    email_verified: true,
    firebase: { sign_in_provider: "password", identities: {} },
  })}.`;
}

async function status(method: string, url: string, token: string | null, body?: unknown): Promise<number> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  const init: RequestInit = { method, headers };
  if (body !== undefined) init.body = JSON.stringify(body);
  return (await fetch(url, init)).status;
}

const callers: Record<string, string | null> = { unauthenticated: null, "the holding account": HOLDER, "another user": "elig-rules-stranger" };

before(async () => {
  await clearFirestore();
  await db.doc(`trialEligibility/${RECORD}`).set({ keyId: "k1", facts: { trialConsumed: true }, firstFactAt: Timestamp.now(), holders: ["token"], expiresAt: null, schemaVersion: 1 });
  await db.doc(`users/${HOLDER}`).set({ eligibilityFacts: { trialConsumed: true }, eligibilityRefs: [{ id: RECORD, holder: "token" }] });
});

describe("eligibility data is server-only (PL-PP-WP03-83)", () => {
  for (const [who, uid] of Object.entries(callers)) {
    const token = uid === null ? null : unsignedToken(uid);
    test(`${who}: can't read, list or write trialEligibility`, async () => {
      assert.equal(await status("GET", `${BASE}/trialEligibility/${RECORD}`, token), 403);
      assert.equal(await status("GET", `${BASE}/trialEligibility`, token), 403);
      assert.equal(await status("PATCH", `${BASE}/trialEligibility/${RECORD}`, token, { fields: { holders: { arrayValue: {} } } }), 403);
      assert.equal(await status("DELETE", `${BASE}/trialEligibility/${RECORD}`, token), 403);
    });
    test(`${who}: can't read or change users/{uid} eligibility fields`, async () => {
      assert.equal(await status("GET", `${BASE}/users/${HOLDER}`, token), 403);
      assert.equal(await status("PATCH", `${BASE}/users/${HOLDER}?updateMask.fieldPaths=eligibilityFacts`, token, { fields: { eligibilityFacts: { mapValue: {} } } }), 403);
    });
  }
  test("the records are unchanged afterwards", async () => {
    assert.deepEqual((await db.doc(`trialEligibility/${RECORD}`).get()).get("holders"), ["token"]);
    assert.deepEqual((await db.doc(`users/${HOLDER}`).get()).get("eligibilityFacts"), { trialConsumed: true });
  });
});
