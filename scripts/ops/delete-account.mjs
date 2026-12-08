#!/usr/bin/env node
// BC-PLAY-READY-01 R4a: operator account deletion for requests received through the public
// deletion page (no app needed). Procedure: docs/R4_HOSTED_RUNBOOK.md, "Account deletion requests".
//
//   node scripts/ops/delete-account.mjs --project <approved-project-or-demo-x> --email <addr> --confirm <addr>
//
// Requires `npm run build` in backend/functions first. Hosted runs use the operator's Application
// Default Credentials (gcloud auth application-default login); no key file is read or accepted.
// Prints the outcome and the hashed deletion-record ID only: never the uid.
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
};
const project = opt('project');
const email = opt('email');
const confirm = opt('confirm');
if (!project || !email || !confirm || args.length !== 6) {
  console.error('usage: delete-account.mjs --project <id> --email <addr> --confirm <addr>');
  process.exit(2);
}
if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
  console.error('refused: GOOGLE_APPLICATION_CREDENTIALS is set; use Application Default Credentials, not a key file');
  process.exit(2);
}
const lib = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../../backend/functions/lib/src/ops/cli.js');
try {
  const { runOperatorDeletion } = await import(pathToFileURL(lib).href);
  const result = await runOperatorDeletion(project, email, confirm);
  console.log(JSON.stringify(result));
  process.exit(result.outcome === 'NO_ACCOUNT' ? 3 : 0);
} catch (err) {
  console.error(`FAILED: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
