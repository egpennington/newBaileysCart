/**
 * BC-PLAY-READY-01 R1a (PL-authorized 2026-12-01; App Check plumbing): App Check is ENFORCED on every
 * callable in every runtime except the Functions emulator running a `demo-` project (the local
 * Emulator Suite, which cannot issue App Check tokens). Fail closed: a deployed function, or any
 * runtime this check does not recognize as the demo emulator, enforces App Check. No environment
 * variable can switch enforcement off in a deployed project (the emulator flag alone is not enough;
 * the project ID must also be `demo-`). Nothing is deployed by this change (Gate C stays closed).
 */
import { isEmulatorDemoRuntime } from "../billing/selectProvider.js";
import type { RuntimeEnv } from "../billing/selectProvider.js";

export function appCheckEnforced(env: RuntimeEnv): boolean {
  return !isEmulatorDemoRuntime(env);
}

/** Options shared by every `onCall` export. */
export function callableOptions(env: RuntimeEnv): { readonly enforceAppCheck: boolean } {
  return { enforceAppCheck: appCheckEnforced(env) };
}
