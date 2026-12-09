#!/usr/bin/env node
// BC-PLAY-READY-01 R4a/R4b (PL-PP-WP03-65, PL requirement 1, register BC-R4b-HYBRID-SIGNING and
// BC-R4b-CERTS): Android App Links verification file.
//
//   node scripts/make-assetlinks.mjs [repo-root]
//
// Writes backend/hosting/public/.well-known/assetlinks.json from config/signing-fingerprints.json.
// Android verifies an App Link against the certificate of the INSTALLED app. Play installs are signed
// by Google-held keys. With quantum-ready hybrid signing, Play holds THREE app-signing certificates
// (current classical RSA, post-quantum ML-DSA-65, legacy deployment RSA), and which one a phone sees
// depends on its Android version. So the file names EXACTLY those three SHA-256 fingerprints: no
// more, no fewer, and never the upload-key fingerprint (which signs only what we upload to Play).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PACKAGE = 'com.penningtonlabs.baileyscart';
export const ROLES = Object.freeze(['current-classical', 'post-quantum', 'legacy-deployment']);
const SHA256 = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;
const SHA1 = /^([0-9A-F]{2}:){19}[0-9A-F]{2}$/;

/** Problems with config/signing-fingerprints.json itself. Empty = valid. */
export function validateFingerprints(fp) {
  const out = [];
  if (fp?.schema !== 2) out.push('config/signing-fingerprints.json must be schema 2 (Play hybrid signing: three app-signing certificates)');
  if (fp?.androidPackage !== PACKAGE) out.push(`androidPackage must be ${PACKAGE}`);
  if (typeof fp?.uploadKeySha256 !== 'string' || !SHA256.test(fp.uploadKeySha256)) out.push('uploadKeySha256 must be a SHA-256 fingerprint');
  const certs = Array.isArray(fp?.playAppSigning) ? fp.playAppSigning : null;
  if (!certs) return [...out, 'playAppSigning must list the Play app-signing certificates'];
  if (JSON.stringify(certs.map((c) => c?.role)) !== JSON.stringify(ROLES)) out.push(`playAppSigning roles must be exactly ${ROLES.join(', ')} (in that order)`);
  for (const c of certs) {
    const keys = Object.keys(c ?? {}).sort().join(',');
    if (keys !== 'algorithm,file,role,sha1,sha256') out.push(`${c?.role}: unexpected keys ${keys}`);
    if (!SHA256.test(c?.sha256 ?? '')) out.push(`${c?.role}: sha256 is not a SHA-256 fingerprint`);
    if (!SHA1.test(c?.sha1 ?? '')) out.push(`${c?.role}: sha1 is not a SHA-1 fingerprint`);
    if (c?.sha256 === fp?.uploadKeySha256) out.push(`${c?.role}: equals the upload-key fingerprint (Play app signing uses Google-held keys)`);
  }
  if (new Set(certs.map((c) => c?.sha256)).size !== certs.length) out.push('playAppSigning SHA-256 fingerprints must be distinct');
  if (new Set(certs.map((c) => c?.sha1)).size !== certs.length) out.push('playAppSigning SHA-1 fingerprints must be distinct');
  return out;
}

/** Problems with an assetlinks.json document, given config/signing-fingerprints.json. Empty = valid. */
export function validateAssetLinks(doc, fingerprints) {
  const out = validateFingerprints(fingerprints);
  const want = (Array.isArray(fingerprints?.playAppSigning) ? fingerprints.playAppSigning : []).map((c) => c?.sha256).sort();
  const upload = fingerprints?.uploadKeySha256;
  if (!Array.isArray(doc) || doc.length !== 1) return [...out, 'must be an array with exactly one statement'];
  const s = doc[0];
  if (JSON.stringify(s?.relation) !== JSON.stringify(['delegate_permission/common.handle_all_urls'])) out.push('relation must be exactly delegate_permission/common.handle_all_urls');
  if (s?.target?.namespace !== 'android_app') out.push('target.namespace must be android_app');
  if (s?.target?.package_name !== PACKAGE) out.push(`target.package_name must be ${PACKAGE}`);
  const fps = s?.target?.sha256_cert_fingerprints;
  if (!Array.isArray(fps) || JSON.stringify([...fps].sort()) !== JSON.stringify(want)) out.push('sha256_cert_fingerprints must be exactly the three Play app-signing SHA-256 fingerprints');
  if (Array.isArray(fps) && upload && fps.includes(upload)) out.push('the upload-key fingerprint must not be listed (App Links verify the installed, Play-signed app)');
  return out;
}

export function assetLinksFor(fingerprints) {
  return [
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: { namespace: 'android_app', package_name: PACKAGE, sha256_cert_fingerprints: fingerprints.playAppSigning.map((c) => c.sha256) },
    },
  ];
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(process.argv[2] ?? '.');
  const fingerprints = JSON.parse(fs.readFileSync(path.join(root, 'config/signing-fingerprints.json'), 'utf8'));
  const pre = validateFingerprints(fingerprints);
  if (pre.length) {
    for (const p of pre) console.log(`REFUSED: ${p}`);
    process.exit(1);
  }
  const doc = assetLinksFor(fingerprints);
  const problems = validateAssetLinks(doc, fingerprints);
  if (problems.length) {
    for (const p of problems) console.log(`REFUSED: ${p}`);
    process.exit(1);
  }
  const out = path.join(root, 'backend/hosting/public/.well-known/assetlinks.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(doc, null, 2)}\n`);
  console.log(`WROTE ${path.relative(root, out)} for ${PACKAGE} with the three Play app-signing fingerprints (${ROLES.join(', ')}).`);
}
