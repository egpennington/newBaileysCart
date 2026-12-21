/**
 * BC-PLAY-READY-01 R4a: the original, unbound operator deletion entry (runOperatorDeletion). Since WP-D,
 * scripts/ops/delete-account.mjs runs the BOUND flow (ops/boundDeletion.ts) instead; runOperatorDeletion is
 * kept unchanged only for its existing guard tests and is not reachable from any script.
 * BC-DEL-02 C-6: entry point for scripts/ops/scrub-reverse-edges.mjs (historical attribution remediation).
 * Initializes the Admin SDK for exactly one project: the approved hosted project (Application
 * Default Credentials of the operator, never a key file in the repository), or a demo- project
 * on the local emulators. Anything else is refused before any SDK call.
 */
import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { selectBillingProvider } from "../billing/selectProvider.js";
import { systemClock } from "../domain/clock.js";
import { assertApprovedProject } from "./approvedProject.js";
import { firebaseAuthPort } from "../persistence/accountDeletion.js";
import { operatorDeleteAccount } from "./operatorAccountDeletion.js";
import type { OperatorDeletionResult } from "./operatorAccountDeletion.js";
import { scrubReverseEdges } from "./scrubReverseEdges.js";
import type { RemediationMode, RemediationResult } from "./scrubReverseEdges.js";

/** Refuses any project but the approved hosted one or a demo- project on the emulators (ops/approvedProject.ts). */
export { assertApprovedProject };

/** BC-DEL-02 C-6. Counts only are returned (and printed by the script). */
export async function runReverseEdgeRemediation(projectId: string, mode: string): Promise<RemediationResult> {
  if (mode !== "dry-run" && mode !== "apply") throw new Error("refused: --mode must be dry-run or apply");
  assertApprovedProject(projectId);
  const app = initializeApp({ projectId });
  return scrubReverseEdges(getFirestore(app), mode as RemediationMode);
}

export async function runOperatorDeletion(projectId: string, email: string, confirmEmail: string): Promise<OperatorDeletionResult> {
  const emulator = assertApprovedProject(projectId);
  const app = initializeApp({ projectId });
  const db = getFirestore(app);
  const auth = getAuth(app);
  // The same provider choice as the deployed functions; the emulator stands in for the hosted runtime.
  const env = emulator ? { FUNCTIONS_EMULATOR: "true", GCLOUD_PROJECT: projectId } : { GCLOUD_PROJECT: projectId };
  const provider = selectBillingProvider(env, db);
  return operatorDeleteAccount(
    {
      db,
      clock: systemClock,
      provider,
      auth: firebaseAuthPort(auth),
      users: {
        byEmail: async (e) => {
          try {
            const u = await auth.getUserByEmail(e);
            return { uid: u.uid, emailVerified: u.emailVerified };
          } catch (err) {
            if ((err as { code?: unknown })?.code === "auth/user-not-found") return null;
            throw err;
          }
        },
      },
    },
    email,
    confirmEmail,
  );
}
