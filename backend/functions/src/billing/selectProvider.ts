/**
 * Runtime provider selection (PL-3B-02). The deterministic fake is used only inside the Functions
 * emulator AND a `demo-` project. R4a (PL P4): the deployed runtime of exactly the approved hosted
 * project (hostedProject.ts) gets the "billing not offered" provider, which fails closed on any
 * record that is not an explicit NOT_OFFERED / NONE record. Every other runtime gets the fail-closed
 * provider. There is no live Google Play adapter to select, and no environment variable can enable
 * one or change the choice: the project ID comes from the platform.
 */
import type { Firestore } from "firebase-admin/firestore";
import { isApprovedHostedRuntime } from "../hostedProject.js";
import { FakeBillingProvider } from "./fakeProvider.js";
import { notOfferedBillingProvider } from "./notOfferedProvider.js";
import { unavailableBillingProvider } from "./provider.js";
import type { BillingProvider } from "./provider.js";

export type RuntimeEnv = Readonly<Record<string, string | undefined>>;

export function isEmulatorDemoRuntime(env: RuntimeEnv): boolean {
  const project = env["GCLOUD_PROJECT"] ?? env["GCP_PROJECT"] ?? "";
  return env["FUNCTIONS_EMULATOR"] === "true" && project.startsWith("demo-");
}

export function selectBillingProvider(env: RuntimeEnv, db: Firestore): BillingProvider {
  if (isEmulatorDemoRuntime(env)) return new FakeBillingProvider();
  if (isApprovedHostedRuntime(env)) return notOfferedBillingProvider(db);
  return unavailableBillingProvider;
}
