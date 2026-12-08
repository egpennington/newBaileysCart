#!/usr/bin/env node
// BC-PLAY-READY-01 R4a (PL-PP-WP03-65, PL requirement 1): Android App Links verification file.
//
//   node scripts/make-assetlinks.mjs [repo-root]
//
// Writes backend/hosting/public/.well-known/assetlinks.json from config/signing-fingerprints.json.
// Android verifies an App Link against the certificate of the INSTALLED app. Apps installed from
// Google Play are signed with Google's app-signing key, so the file must name exactly that
// fingerprint (Play Console > Test and release > App integrity > App signing key certificate).
// The upload-key fingerprint is NOT used: it signs only what we send to Play. Refuses to write
// until the PL has recorded the app-signing fingerprint (R4b).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PACKAGE = 'com.penningtonlabs.baileyscart';
const FP = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;

/** Problems with an assetlinks.json document, given config/signing-fingerprints.json. Empty = valid. */
export function validateAssetLinks(doc, fingerprints) {
  const out = [];
  const appSigning = fingerprints?.appSigningKeySha256;
  const upload = fingerprints?.uploadKeySha256;
  if (typeof appSigning !== 'string' || !FP.test(appSigning)) out.push('config/signing-fingerprints.json has no app-signing fingerprint yet');
  if (appSigning && appSigning === upload) out.push('the app-signing fingerprint equals the upload-key fingerprint (Play App Signing uses a different key)');
  if (!Array.isArray(doc) || doc.length !== 1) return [...out, 'must be an array with exactly one statement'];
  const s = doc[0];
  if (JSON.stringify(s?.relation) !== JSON.stringify(['delegate_permission/common.handle_all_urls'])) out.push('relation must be exactly delegate_permission/common.handle_all_urls');
  if (s?.target?.namespace !== 'android_app') out.push('target.namespace must be android_app');
  if (s?.target?.package_name !== PACKAGE) out.push(`target.package_name must be ${PACKAGE}`);
  const fps = s?.target?.sha256_cert_fingerprints;
  if (!Array.isArray(fps) || fps.length !== 1 || fps[0] !== appSigning) out.push('sha256_cert_fingerprints must be exactly [the Play app-signing fingerprint]');
  if (Array.isArray(fps) && upload && fps.includes(upload)) out.push('the upload-key fingerprint must not be listed (App Links verify the installed, Play-signed app)');
  return out;
}

export function assetLinksFor(fingerprints) {
  return [
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: { namespace: 'android_app', package_name: PACKAGE, sha256_cert_fingerprints: [fingerprints.appSigningKeySha256] },
    },
  ];
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(process.argv[2] ?? '.');
  const fingerprints = JSON.parse(fs.readFileSync(path.join(root, 'config/signing-fingerprints.json'), 'utf8'));
  const doc = assetLinksFor(fingerprints);
  const problems = validateAssetLinks(doc, fingerprints);
  if (problems.length) {
    for (const p of problems) console.log(`REFUSED: ${p}`);
    process.exit(1);
  }
  const out = path.join(root, 'backend/hosting/public/.well-known/assetlinks.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(doc, null, 2)}\n`);
  console.log(`WROTE ${path.relative(root, out)} for ${PACKAGE} with the app-signing fingerprint only.`);
}
