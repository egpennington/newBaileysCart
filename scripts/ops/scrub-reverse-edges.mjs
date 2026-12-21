#!/usr/bin/env node
// BC-DEL-02 C-6 (R2: PL R02-D1, R02-D2): one-time historical remediation of membership attribution
// (`invitedBy`, no longer written since C-4) on reverse edges AND family member documents, whatever
// the family's lifecycle state. Attribution only; nothing else on any document changes.
//
//   node scripts/ops/scrub-reverse-edges.mjs --project <approved-project-or-demo-x> --mode dry-run|apply
//
// Hosted execution is separately authorized and follows the BC-DEL-02 deployment sequence: BOTH
// collection-group indexes (`memberships.invitedBy`, `members.invitedBy`) are READY (DS-1), the
// corrected backend is deployed (DS-2), then dry-run, then a separately approved apply, then a
// closing dry-run that must print `"clean":true` with exit 0 (DS-3). Any other exit status, or no
// printed result, means NOT verified: a failure is never a zero.
// Requires `npm run build` in backend/functions first. Hosted runs use the operator's Application
// Default Credentials (gcloud auth application-default login); no key file is read or accepted.
// Prints counts only (per collection, with family-state categories): never a uid, a path, a family
// ID or an attribution value.
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
};
const project = opt('project');
const mode = opt('mode');
if (!project || !mode || args.length !== 4 || (mode !== 'dry-run' && mode !== 'apply')) {
  console.error('usage: scrub-reverse-edges.mjs --project <id> --mode dry-run|apply');
  process.exit(2);
}
if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
  console.error('refused: GOOGLE_APPLICATION_CREDENTIALS is set; use Application Default Credentials, not a key file');
  process.exit(2);
}
const lib = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../../backend/functions/lib/src/ops/cli.js');
try {
  if (!project.startsWith('demo-')) {
    // The project guard runs first (unchanged behaviour), then the identity check.
    const { assertApprovedProject } = await import(pathToFileURL(path.join(path.dirname(lib), 'approvedProject.js')).href);
    assertApprovedProject(project);
    // WP-D (D-R3-3, D-R5-4): hosted remediation runs only under the destructive service account
    // (WPD_DESTRUCTIVE_SA); a person's own or Owner credentials are refused before anything is read.
    const { createRequire } = await import('node:module');
    const functionsDir = path.resolve(path.dirname(lib), '../../..');
    const { initializeApp, applicationDefault } = createRequire(path.join(functionsDir, 'package.json'))('firebase-admin/app');
    const { enforceIdentity, REMEDIATION_REQUIRED } = await import(pathToFileURL(path.join(path.dirname(lib), 'identityCheck.js')).href);
    const { googleIdentityPortFor } = await import(pathToFileURL(path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'lib', 'wpd-google-identity.mjs')).href);
    const app = initializeApp({ projectId: project, credential: applicationDefault() }, 'wpd-remediation-identity');
    await enforceIdentity(googleIdentityPortFor(app), { profile: 'DESTRUCTIVE', expectedServiceAccount: process.env.WPD_DESTRUCTIVE_SA ?? '', projectId: project, required: REMEDIATION_REQUIRED });
  }
  const { runReverseEdgeRemediation } = await import(pathToFileURL(lib).href);
  const result = await runReverseEdgeRemediation(project, mode);
  console.log(JSON.stringify(result));
  process.exit(0);
} catch (err) {
  console.error(`FAILED: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
