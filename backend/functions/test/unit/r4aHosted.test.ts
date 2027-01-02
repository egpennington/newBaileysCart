/**
 * BC-PLAY-READY-01 R4a unit tests: the approved hosted project constants (PL P1, P2), the "billing
 * not offered" liability decision (PL P4; NC-168), and the function deployment options (region,
 * instance caps, schedules; NC-171).
 */
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import { BILLING_MODE_NOT_OFFERED, notOfferedBillingRecord, notOfferedLiability } from "../../src/billing/notOfferedProvider.js";
import { combineLiability } from "../../src/domain/lifecycle.js";
import { HOSTED_PROJECT_ID, HOSTED_REGION, RUNTIME_SERVICE_ACCOUNT, RUNTIME_SERVICE_ACCOUNT_ID, isApprovedHostedRuntime } from "../../src/hostedProject.js";

const config = JSON.parse(readFileSync(resolve("../../config/hosted-firebase.json"), "utf8")) as Record<string, unknown>;

describe("approved hosted project (PL P1, P2)", () => {
  test("the backend constants equal config/hosted-firebase.json", () => {
    assert.equal(HOSTED_PROJECT_ID, config["projectId"]);
    assert.equal(HOSTED_REGION, config["region"]);
    assert.equal(HOSTED_REGION, "us-central1");
  });

  test("only a deployed runtime of exactly that project is the approved hosted runtime", () => {
    assert.equal(isApprovedHostedRuntime({ GCLOUD_PROJECT: HOSTED_PROJECT_ID }), true);
    assert.equal(isApprovedHostedRuntime({ GCP_PROJECT: HOSTED_PROJECT_ID }), true);
    for (const env of [
      {},
      { GCLOUD_PROJECT: HOSTED_PROJECT_ID, FUNCTIONS_EMULATOR: "true" },
      { GCLOUD_PROJECT: `${HOSTED_PROJECT_ID}-staging` },
      { GCLOUD_PROJECT: HOSTED_PROJECT_ID.toUpperCase() },
      { GCLOUD_PROJECT: "demo-newbaileyscart" },
      { GCLOUD_PROJECT: "" },
    ]) {
      assert.equal(isApprovedHostedRuntime(env), false, JSON.stringify(env));
    }
  });
});

describe("billing not offered: liability decision (PL P4; NC-168)", () => {
  const q = { familyId: "f", ownerUid: "o", purchaseRef: null };
  const good = (): Record<string, unknown> => notOfferedBillingRecord(Timestamp.fromMillis(0), 1);

  test("the record families.create writes is the only shape that yields NONE", () => {
    assert.equal(notOfferedLiability(good(), q), "NONE");
    assert.equal(combineLiability(notOfferedLiability(good(), q), "NONE"), "ZERO_VERIFIED");
    const { createdAt: _c, schemaVersion: _s, ...minimal } = good();
    assert.equal(notOfferedLiability(minimal, q), "NONE", "optional timestamps may be absent");
  });

  const bad: ReadonlyArray<readonly [string, Record<string, unknown> | undefined]> = [
    ["missing", undefined],
    ["empty", {}],
    ["PENDING", { ...good(), purchaseState: "PENDING" }],
    ["ACTIVE", { ...good(), purchaseState: "ACTIVE" }],
    ["unknown state", { ...good(), purchaseState: "CANCELLED" }],
    ["state wrong type", { ...good(), purchaseState: 0 }],
    ["state null", { ...good(), purchaseState: null }],
    ["purchaseRef string", { ...good(), purchaseRef: "x" }],
    ["purchaseRef empty string", { ...good(), purchaseRef: "" }],
    ["purchaseRef absent", (({ purchaseRef: _p, ...r }) => r)(good())],
    ["billingMode absent", (({ billingMode: _b, ...r }) => r)(good())],
    ["billingMode other", { ...good(), billingMode: "OFFERED" }],
    ["billingMode case", { ...good(), billingMode: BILLING_MODE_NOT_OFFERED.toLowerCase() }],
    ["extra field", { ...good(), orderId: "GPA.1" }],
    ["createdAt string", { ...good(), createdAt: "2026-12-07" }],
  ];
  for (const [label, record] of bad) {
    test(`fails closed: ${label}`, () => {
      assert.equal(notOfferedLiability(record, q), "UNRESOLVED");
    });
  }

  test("fails closed when the caller holds a purchase reference", () => {
    assert.equal(notOfferedLiability(good(), { ...q, purchaseRef: "fake-paid-1" }), "UNRESOLVED");
  });

  test("a local PENDING or ACTIVE state can never combine to ZERO_VERIFIED", () => {
    assert.equal(combineLiability("NONE", "PENDING"), "UNRESOLVED");
    assert.equal(combineLiability("NONE", "ACTIVE"), "UNRESOLVED");
  });
});

describe("function deployment options (NC-171 detector)", () => {
  const src = readFileSync(resolve("src/index.ts"), "utf8");
  const firstDefinition = Math.min(...["onCall(", "onSchedule("].map((t) => src.indexOf(t)).filter((i) => i >= 0));

  test("setGlobalOptions sets the approved region and an instance cap before any function is defined", () => {
    const at = src.indexOf("setGlobalOptions({ region: HOSTED_REGION, maxInstances: MAX_INSTANCES, serviceAccount: RUNTIME_SERVICE_ACCOUNT })");
    assert.ok(at > 0 && at < firstDefinition, "setGlobalOptions precedes every definition");
    assert.match(src, /export const MAX_INSTANCES = (\d+);/);
    const cap = Number(/export const MAX_INSTANCES = (\d+);/.exec(src)?.[1]);
    assert.ok(cap >= 1 && cap <= 10, `cap ${cap}`);
  });

  test("no function overrides the region or the instance cap", () => {
    assert.equal((src.match(/\bregion\s*:/g) ?? []).length, 1);
    assert.equal((src.match(/\bmaxInstances\s*:/g) ?? []).length, 2, "the global cap and the scheduled cap only");
  });

  test("exactly two schedules, both with the shared options: UTC, no scheduler retries, one instance, 300 s", () => {
    assert.match(src, /SCHEDULE_OPTIONS = \{ timeZone: "Etc\/UTC", retryCount: 0, maxInstances: 1, timeoutSeconds: 300 \} as const;/);
    const schedules = [...src.matchAll(/onSchedule\(\{ \.\.\.SCHEDULE_OPTIONS, schedule: "([^"]+)" \}/g)].map((m) => m[1]);
    assert.deepEqual(schedules, ["every 15 minutes", "every 60 minutes"]);
    assert.equal((src.match(/onSchedule\(/g) ?? []).length, 2);
  });

  test("every callable still uses the App Check options (R1a)", () => {
    const calls = src.match(/onCall\(([A-Z_]+),/g) ?? [];
    assert.equal(calls.length, 38, "19 callables at R4a + account.confirmEmail (BC-ELIG-01) + 8 WP-A Slice 1 (account.register, children.*) + 9 WP-A Slice 4 + children.requestSupportExport (WP-A Slice 5, CM-S5-02)");
    // BC-ELIG-01: the eligibility callables use ELIG_CALLABLE = CALLABLE plus their key secrets.
    // WP-A Slice 1 D1: CHILD_CALLABLE = CALLABLE plus the dedicated child-email key secret.
    assert.ok(calls.every((c) => c === "onCall(CALLABLE," || c === "onCall(ELIG_CALLABLE," || c === "onCall(CHILD_CALLABLE,"), JSON.stringify(calls));
    assert.match(src, /const ELIG_CALLABLE = DEMO_EMULATOR \? CALLABLE : \{ \.\.\.CALLABLE, secrets: ELIGIBILITY_SECRETS \};/);
    assert.match(src, /const CHILD_CALLABLE = DEMO_EMULATOR \? CALLABLE : \{ \.\.\.CALLABLE, secrets: CHILD_EMAIL_SECRETS \};/);
    assert.equal((src.match(/onCall\(/g) ?? []).length, calls.length);
  });
});

describe("dedicated runtime identity (CM-WPA-RUNTIME-01)", () => {
  const src = readFileSync(resolve("src/index.ts"), "utf8");

  test("the runtime identity is the dedicated account of the approved project, and no other account", () => {
    assert.equal(RUNTIME_SERVICE_ACCOUNT_ID, "bc-functions-runtime");
    assert.equal(RUNTIME_SERVICE_ACCOUNT, "bc-functions-runtime@penningtonlabs-baileyscart.iam.gserviceaccount.com");
    assert.equal(RUNTIME_SERVICE_ACCOUNT, `${RUNTIME_SERVICE_ACCOUNT_ID}@${HOSTED_PROJECT_ID}.iam.gserviceaccount.com`);
    // Not the Compute Engine default account, the App Engine default account, the Firebase Admin SDK
    // account (HOSTED-S6-EXCL) or either WP-D operator account.
    for (const forbidden of [/-compute@developer\.gserviceaccount\.com$/, /@appspot\.gserviceaccount\.com$/, /^firebase-adminsdk/, /^wpd-/]) {
      assert.doesNotMatch(RUNTIME_SERVICE_ACCOUNT, forbidden);
    }
  });

  test("the identity is set once, globally; no function overrides it", () => {
    assert.equal((src.match(/\bserviceAccount\s*:/g) ?? []).length, 1);
    assert.match(src, /setGlobalOptions\(\{ region: HOSTED_REGION, maxInstances: MAX_INSTANCES, serviceAccount: RUNTIME_SERVICE_ACCOUNT \}\);/);
  });

  test("every function in the deploy manifest runs as the runtime identity; inventory, region and secret bindings unchanged", async () => {
    const mod = (await import("../../src/index.js")) as Record<string, unknown>;
    type Ep = { serviceAccountEmail?: unknown; region?: unknown; callableTrigger?: unknown; scheduleTrigger?: unknown; secretEnvironmentVariables?: ReadonlyArray<{ key: string }> };
    const eps = Object.entries(mod)
      .filter(([, v]) => typeof v === "function" && (v as { __endpoint?: unknown }).__endpoint !== undefined)
      .map(([name, v]) => [name, (v as unknown as { __endpoint: Ep }).__endpoint] as const);
    assert.equal(eps.filter(([, e]) => e.callableTrigger !== undefined).length, 38);
    assert.equal(eps.filter(([, e]) => e.scheduleTrigger !== undefined).length, 2);
    assert.equal(eps.length, 40);
    for (const [name, e] of eps) {
      assert.equal(e.serviceAccountEmail, RUNTIME_SERVICE_ACCOUNT, name);
      assert.deepEqual(e.region, [HOSTED_REGION], name);
    }
    // Secret bindings (BC-ELIG-01, WP-A Slice 1 D1): each function keeps exactly the secrets it had.
    const bound = Object.fromEntries(eps.map(([n, e]) => [n, (e.secretEnvironmentVariables ?? []).map((x) => x.key).sort().join(",")]));
    const elig = Object.keys(bound).filter((n) => bound[n] === "ELIG_HMAC_K1");
    const child = Object.keys(bound).filter((n) => bound[n] === "CHILD_EMAIL_HMAC_K1");
    const none = Object.keys(bound).filter((n) => bound[n] === "");
    assert.equal(elig.length + child.length + none.length, 40, JSON.stringify(bound));
    assert.equal(elig.length, (src.match(/onCall\(ELIG_CALLABLE,/g) ?? []).length);
    assert.equal(child.length, (src.match(/onCall\(CHILD_CALLABLE,/g) ?? []).length);
    assert.ok(elig.length > 0 && child.length > 0);
  });
});

describe("operator deletion CLI refuses any other project before touching the SDK", () => {
  test("a real project other than the approved one, or emulator variables on a hosted run", async () => {
    const { runOperatorDeletion } = await import("../../src/ops/cli.js");
    const saved = { f: process.env["FIRESTORE_EMULATOR_HOST"], a: process.env["FIREBASE_AUTH_EMULATOR_HOST"] };
    try {
      delete process.env["FIRESTORE_EMULATOR_HOST"];
      delete process.env["FIREBASE_AUTH_EMULATOR_HOST"];
      await assert.rejects(runOperatorDeletion("someone-elses-project", "a@b.c", "a@b.c"), /refused: only/);
      await assert.rejects(runOperatorDeletion("demo-x", "a@b.c", "a@b.c"), /needs FIRESTORE_EMULATOR_HOST/);
      process.env["FIRESTORE_EMULATOR_HOST"] = "127.0.0.1:8080";
      await assert.rejects(runOperatorDeletion(HOSTED_PROJECT_ID, "a@b.c", "a@b.c"), /emulator variables are set/);
    } finally {
      for (const [k, v] of [["FIRESTORE_EMULATOR_HOST", saved.f], ["FIREBASE_AUTH_EMULATOR_HOST", saved.a]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
