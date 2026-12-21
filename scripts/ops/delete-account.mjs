#!/usr/bin/env node
// BC-PLAY-READY-01 R4a + WP-D (CM-DES-08): operator account deletion for requests received through
// the public deletion page (no app needed), BOUND to a prior read-only inspection.
// Procedure: docs/R4_HOSTED_RUNBOOK.md section 9.
//
//   node scripts/ops/delete-account.mjs --project <approved-project-or-demo-x> --correlation <correlation file>
//
// The account email is PROMPTED twice (never on the command line) and never printed. Requires
// `npm run build` in backend/functions first. Hosted runs: impersonated destructive service account
// (WPD_DESTRUCTIVE_SA); a person's own or Owner credentials and key files are refused. It runs the
// same deletion as the app (account.delete) only if the account and its scope still match the
// inspection; prints the outcome, the hashed deletion-record ID and remoteWrites (NONE, OCCURRED or
// UNKNOWN): never the uid or email.
import { pathToFileURL } from 'node:url';
import path from 'node:path';

if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
  console.error('REFUSED: KEY_FILE_REFUSED');
  process.exit(2);
}
const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const repoRoot = path.resolve(here, '../..');
const lib = path.resolve(repoRoot, 'backend/functions/lib/src/ops/boundDeletion.js');
const cli = path.resolve(repoRoot, 'backend/functions/lib/src/ops/statusCli.js');
let run;
let io;
try {
  const { runBoundDeletion } = await import(pathToFileURL(lib).href);
  const { systemIo } = await import(pathToFileURL(cli).href);
  const { googleIdentityPortFor } = await import(pathToFileURL(path.join(here, 'lib', 'wpd-google-identity.mjs')).href);
  run = runBoundDeletion;
  io = systemIo(repoRoot, googleIdentityPortFor);
} catch {
  console.error('FAILED: TOOL_NOT_BUILT');
  process.exit(1);
}
process.exit(await run(process.argv.slice(2), io));
