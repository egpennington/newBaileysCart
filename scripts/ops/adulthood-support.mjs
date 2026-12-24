#!/usr/bin/env node
// WP-A Slice 5 (T-3; spec r9 §13.4): lists and resolves adulthood requests that are with support.
// Procedure: docs/R4_HOSTED_RUNBOOK.md section 12.
//
//   node scripts/ops/adulthood-support.mjs list --project <id>  |  resolve --project <id> --decision RELEASE|DECLINE --evidence <evidence ref>
//
// The account email is PROMPTED twice for resolve (never on the command line) and never printed. Requires `npm run build` in backend/functions first.
// Hosted runs: impersonated read-only (list) or destructive (resolve) service account (WPD_READONLY_SA / WPD_DESTRUCTIVE_SA); a person's own or Owner credentials and key files
// are refused. Legally dependent: refused unless ADULTHOOD_SELF_RELEASE_ENABLED, which is off. Output: one sanitized JSON object.
import { pathToFileURL } from 'node:url';
import path from 'node:path';

if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
  console.error('REFUSED: KEY_FILE_REFUSED');
  process.exit(2);
}
const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const repoRoot = path.resolve(here, '../..');
const lib = path.resolve(repoRoot, 'backend/functions/lib/src/ops/childOps.js');
const cli = path.resolve(repoRoot, 'backend/functions/lib/src/ops/statusCli.js');
let run;
let io;
try {
  const { runAdulthoodSupport } = await import(pathToFileURL(lib).href);
  const { systemIo } = await import(pathToFileURL(cli).href);
  const { googleIdentityPortFor } = await import(pathToFileURL(path.join(here, 'lib', 'wpd-google-identity.mjs')).href);
  run = runAdulthoodSupport;
  io = systemIo(repoRoot, googleIdentityPortFor);
} catch {
  console.error('FAILED: TOOL_NOT_BUILT');
  process.exit(1);
}
process.exit(await run(process.argv.slice(2), io));
