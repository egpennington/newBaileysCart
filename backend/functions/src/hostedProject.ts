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

/** True only in a deployed (non-emulator) runtime of exactly the approved project. */
export function isApprovedHostedRuntime(env: RuntimeEnv): boolean {
  if (env["FUNCTIONS_EMULATOR"] === "true") return false;
  const project = env["GCLOUD_PROJECT"] ?? env["GCP_PROJECT"] ?? "";
  return project === HOSTED_PROJECT_ID;
}
