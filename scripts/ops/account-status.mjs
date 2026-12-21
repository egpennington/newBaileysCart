#!/usr/bin/env node
// WP-D (BC-LEGAL-02; ADR-01 decisions 09-12): read-only account-status tool for privacy deletion
// requests received outside the app. Procedure: docs/R4_HOSTED_RUNBOOK.md section 9.
//
//   node scripts/ops/account-status.mjs inspect --project <id> --out <restricted root directory>
//   node scripts/ops/account-status.mjs verify  --project <id> --correlation <correlation file>
//
// The account email is PROMPTED (never on the command line) and never printed. Requires
// `npm run build` in backend/functions first. Hosted runs: impersonated read-only service account
// (WPD_READONLY_SA), restricted storage root, readiness attestation; no key file is accepted.
// Read-only: it never writes to Firestore or Auth. Output: one sanitized JSON object.
import { pathToFileURL } from 'node:url';
import path from 'node:path';

if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
  console.error('REFUSED: KEY_FILE_REFUSED');
  process.exit(2);
}
const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const repoRoot = path.resolve(here, '../..');
const lib = path.resolve(repoRoot, 'backend/functions/lib/src/ops/statusCli.js');
try {
  const { runAccountStatus, systemIo } = await import(pathToFileURL(lib).href);
  const { googleIdentityPortFor } = await import(pathToFileURL(path.join(here, 'lib', 'wpd-google-identity.mjs')).href);
  process.exit(await runAccountStatus(process.argv.slice(2), systemIo(repoRoot, googleIdentityPortFor)));
} catch {
  console.error('FAILED: TOOL_NOT_BUILT');
  process.exit(1);
}
