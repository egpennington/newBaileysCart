/**
 * BC-PLAY-READY-01 R4a (PL decisions P1, P2, P4; 2026-12-07). The one hosted Firebase project this
 * code base may treat as its own. The value must equal `projectId` in config/hosted-firebase.json
 * (checked by test/unit/hostedProject.test.ts and scripts/check-no-real-firebase.sh).
 *
 * P1 approved the ID "subject to availability": if Firebase refuses it at project creation, R4b
 * changes this constant and the config file together, under PL approval.
 */
import type { RuntimeEnv } from "./billing/selectProvider.js";

export const HOSTED_PROJECT_ID = "penningtonlabs-baileyscart";
export const HOSTED_REGION = "us-central1";

/**
 * CM-WPA-RUNTIME-01 (PL approval, CipherMuse Option A): the dedicated Cloud Functions runtime
 * identity. Every deployed function runs as this user-managed service account, never as the Compute
 * Engine default account (which a project without an organization grants Editor) and never as the
 * Firebase Admin SDK account (HOSTED-S6-EXCL). It holds no operator role: the WP-D operator accounts
 * `wpd-readonly` and `wpd-destructive` are separate, and it builds nothing (the build identity is a
 * separate account, verified at provisioning). Its permissions are granted at provisioning (runbook
 * section 5) and are limited to what the functions use: Firestore entities (Cloud Datastore User),
 * Firebase Authentication users (get, create, update, delete) and the two HMAC secrets, each granted
 * on the secret itself. The Functions emulator ignores this option.
 */
export const RUNTIME_SERVICE_ACCOUNT_ID = "bc-functions-runtime";
export const RUNTIME_SERVICE_ACCOUNT = `${RUNTIME_SERVICE_ACCOUNT_ID}@${HOSTED_PROJECT_ID}.iam.gserviceaccount.com`;

/** True only in a deployed (non-emulator) runtime of exactly the approved project. */
export function isApprovedHostedRuntime(env: RuntimeEnv): boolean {
  if (env["FUNCTIONS_EMULATOR"] === "true") return false;
  const project = env["GCLOUD_PROJECT"] ?? env["GCP_PROJECT"] ?? "";
  return project === HOSTED_PROJECT_ID;
}
