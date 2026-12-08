/**
 * BC-PLAY-READY-01 R4a: entry point for scripts/ops/delete-account.mjs (operator account deletion).
 * Initializes the Admin SDK for exactly one project: the approved hosted project (Application
 * Default Credentials of the operator, never a key file in the repository), or a demo- project
 * on the local emulators. Anything else is refused before any SDK call.
 */
import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { selectBillingProvider } from "../billing/selectProvider.js";
import { systemClock } from "../domain/clock.js";
import { HOSTED_PROJECT_ID } from "../hostedProject.js";
import { firebaseAuthPort } from "../persistence/accountDeletion.js";
import { operatorDeleteAccount } from "./operatorAccountDeletion.js";
import type { OperatorDeletionResult } from "./operatorAccountDeletion.js";

export async function runOperatorDeletion(projectId: string, email: string, confirmEmail: string): Promise<OperatorDeletionResult> {
  const emulator = projectId.startsWith("demo-");
  if (emulator) {
    if (!process.env["FIRESTORE_EMULATOR_HOST"] || !process.env["FIREBASE_AUTH_EMULATOR_HOST"]) {
      throw new Error("a demo- project needs FIRESTORE_EMULATOR_HOST and FIREBASE_AUTH_EMULATOR_HOST");
    }
  } else {
    if (projectId !== HOSTED_PROJECT_ID) throw new Error(`refused: only ${HOSTED_PROJECT_ID} or a demo- emulator project`);
    if (process.env["FIRESTORE_EMULATOR_HOST"] || process.env["FIREBASE_AUTH_EMULATOR_HOST"]) {
      throw new Error("refused: emulator variables are set for a hosted run");
    }
  }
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
