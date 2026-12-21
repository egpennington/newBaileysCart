/**
 * The project guard shared by every operator tool (moved unchanged from ops/cli.ts for WP-D, so the
 * read-only account-status graph does not import the destructive deletion path; cli.ts re-exports it).
 * Refuses any project but the approved hosted one or a demo- project on the emulators.
 * Returns true for the emulator.
 */
import { HOSTED_PROJECT_ID } from "../hostedProject.js";

export function assertApprovedProject(projectId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const emulator = projectId.startsWith("demo-");
  if (emulator) {
    if (!env["FIRESTORE_EMULATOR_HOST"] || !env["FIREBASE_AUTH_EMULATOR_HOST"]) {
      throw new Error("a demo- project needs FIRESTORE_EMULATOR_HOST and FIREBASE_AUTH_EMULATOR_HOST");
    }
  } else {
    if (projectId !== HOSTED_PROJECT_ID) throw new Error(`refused: only ${HOSTED_PROJECT_ID} or a demo- emulator project`);
    if (env["FIRESTORE_EMULATOR_HOST"] || env["FIREBASE_AUTH_EMULATOR_HOST"]) {
      throw new Error("refused: emulator variables are set for a hosted run");
    }
  }
  return emulator;
}
