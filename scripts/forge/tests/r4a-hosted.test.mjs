// BC-PLAY-READY-01 R4a FORGE self-tests (PL-PP-WP03-62, -65; NC-172 to NC-175 detectors).
// - scripts/check-no-real-firebase.sh: the one approved-project exception (PL P6) and every ban
//   that must survive it, on throwaway git repositories.
// - scripts/check-hosting.mjs and scripts/make-assetlinks.mjs: the Hosting site, the no-app deletion
//   path, invite-fragment confidentiality and the App Links fingerprint rules, on copies of the site.
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assetLinksFor, validateAssetLinks, validateFingerprints } from '../../make-assetlinks.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const posix = (p) => p.replace(/\\/g, '/');
const GUARD = path.join(root, 'scripts/check-no-real-firebase.sh');
const HOSTING = path.join(root, 'scripts/check-hosting.mjs');
const PROJECT = 'penningtonlabs-baileyscart';
const KEY = `AIza${'S'.repeat(20)}yntheticTestKey`; // 39 chars, not a real key
const KEY2 = `AIza${'T'.repeat(20)}yntheticTestKey`;
const KEY_FILE = 'android/app/src/release/kotlin/com/penningtonlabs/baileyscart/family/HostedEnvironment.kt';
const FAKE_FP = Array.from({ length: 32 }, (_, i) => (i * 7 + 3).toString(16).padStart(2, '0').toUpperCase()).join(':');
const UPLOAD_FP = JSON.parse(fs.readFileSync(path.join(root, 'config/signing-fingerprints.json'), 'utf8')).uploadKeySha256;
assert.equal(KEY.length, 39);

const run = (cmd, args, cwd) => spawnSync(cmd, args, { cwd, encoding: 'utf8' });

function guardRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-guard-'));
  const base = {
    'config/hosted-firebase.json': fs.readFileSync(path.join(root, 'config/hosted-firebase.json'), 'utf8'),
    'backend/functions/src/hostedProject.ts': `export const HOSTED_PROJECT_ID = "${PROJECT}";\n`,
    'android/app/src/debug/kotlin/EmulatorEnvironment.kt': 'const val PROJECT_ID = "demo-newbaileyscart"\n',
    'backend/.firebaserc': '{ "projects": { "default": "demo-newbaileyscart" } }\n',
  };
  for (const [rel, content] of Object.entries({ ...base, ...files })) {
    if (content === null) continue;
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  assert.equal(run('git', ['init', '-q'], dir).status, 0);
  assert.equal(run('git', ['add', '-A'], dir).status, 0);
  return dir;
}
const guard = (dir) => run('bash', [posix(GUARD), posix(dir)], root);
const withKey = (key) => JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(root, 'config/hosted-firebase.json'), 'utf8')), apiKey: key });

describe('Firebase guard: one approved project, nothing else (PL P6; NC-172 detector)', () => {
  test('the real repository passes', () => {
    const r = guard(root);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /beyond the approved project 'penningtonlabs-baileyscart'/);
  });

  test('approved project in backend/.firebaserc and the approved key in the release HostedEnvironment.kt pass', () => {
    const r = guard(guardRepo({
      'config/hosted-firebase.json': withKey(KEY),
      'backend/.firebaserc': `{ "projects": { "default": "${PROJECT}" } }\n`,
      [KEY_FILE]: `val apiKey = "${KEY}"\nval projectId = "${PROJECT}"\n`,
    }));
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /approved key in .*HostedEnvironment\.kt only/);
  });

  const failing = [
    ['a different project in .firebaserc', { 'backend/.firebaserc': '{ "projects": { "default": "someone-else" } }\n' }, /non-demo Firebase project ID 'someone-else'/],
    ['the approved project in a .firebaserc outside backend/', { '.firebaserc': `{ "projects": { "default": "${PROJECT}" } }\n` }, /non-demo Firebase project ID/],
    ['a key while the config has none (R4a state)', { [KEY_FILE]: `val apiKey = "${KEY}"\n` }, /API key outside the approved exception/],
    ['the approved key in another file', { 'config/hosted-firebase.json': withKey(KEY), [KEY_FILE]: `"${KEY}"\n`, 'docs/x.md': `${KEY}\n` }, /API key outside the approved exception: docs\/x\.md/],
    ['a different key in the approved file', { 'config/hosted-firebase.json': withKey(KEY), [KEY_FILE]: `"${KEY2}"\n` }, /API key outside the approved exception/],
    ['the approved project ID in a debug source set', { 'android/app/src/debug/kotlin/Leak.kt': `val p = "${PROJECT}"\n` }, /hosted project identifier in a debug source set/],
    ['the approved key in a test-debug source set', { 'config/hosted-firebase.json': withKey(KEY), [KEY_FILE]: `"${KEY}"\n`, 'android/app/src/testDebug/kotlin/Leak.kt': `"${KEY}"\n` }, /(debug source set|outside the approved exception)/],
    ['google-services.json', { 'android/app/google-services.json': '{}\n' }, /real Firebase client config file present/],
    ['a service-account file', { 'ops/service-account-prod.json': '{}\n' }, /real Firebase client config file present/],
    ['a firebaseapp.com host', { 'docs/y.md': `https://${PROJECT}.firebaseapp.com\n` }, /production Firebase reference/],
    ['the Google Services Gradle plugin', { 'android/app/build.gradle.kts': `id("com.google.gms.${'google-services'}")\n` }, /production Firebase reference/],
    ['a backend constant for another project', { 'backend/functions/src/hostedProject.ts': 'export const HOSTED_PROJECT_ID = "other-project";\n' }, /HOSTED_PROJECT_ID missing or different/],
    ['an unknown config key', { 'config/hosted-firebase.json': JSON.stringify({ ...JSON.parse(withKey(null)), extraProjects: ['x'] }) }, /config\/hosted-firebase\.json: invalid \(unknown keys/],
    ['a demo- project in the config', { 'config/hosted-firebase.json': JSON.stringify({ ...JSON.parse(withKey(null)), projectId: 'demo-x' }) }, /invalid \(projectId must be a real/],
    ['an apiKeyFile in the debug source set', { 'config/hosted-firebase.json': JSON.stringify({ ...JSON.parse(withKey(null)), apiKeyFile: 'android/app/src/debug/x.kt' }) }, /apiKeyFile must be the RELEASE/],
    ['another region', { 'config/hosted-firebase.json': JSON.stringify({ ...JSON.parse(withKey(null)), region: 'europe-west1' }) }, /region must be us-central1/],
  ];
  for (const [label, files, expected] of failing) {
    test(`fails: ${label}`, () => {
      const r = guard(guardRepo(files));
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stdout, expected);
    });
  }

  test('without the config file the guard is the WP-00 demo-only guard', () => {
    const r = guard(guardRepo({ 'config/hosted-firebase.json': null, 'backend/.firebaserc': `{ "projects": { "default": "${PROJECT}" } }\n` }));
    assert.equal(r.status, 1);
    assert.match(r.stdout, /non-demo Firebase project ID/);
  });
});

function siteCopy(mutate = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-site-'));
  fs.cpSync(path.join(root, 'backend/hosting'), path.join(dir, 'backend/hosting'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
  fs.copyFileSync(path.join(root, 'backend/firebase.json'), path.join(dir, 'backend/firebase.json'));
  for (const f of ['hosted-firebase.json', 'signing-fingerprints.json']) fs.copyFileSync(path.join(root, 'config', f), path.join(dir, 'config', f));
  for (const [rel, fn] of Object.entries(mutate)) {
    const p = path.join(dir, rel);
    const before = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
    const after = fn(before);
    if (after === null) { fs.rmSync(p, { force: true }); continue; } // a mutation that removes the file
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, after);
  }
  return dir;
}
const hosting = (dir, ...flags) => run(process.execPath, [HOSTING, ...flags, dir], root);
const PUB = 'backend/hosting/public';
const json = (f) => (s) => JSON.stringify(f(JSON.parse(s)), null, 2);
const csp = (fb, value) => {
  fb.hosting.headers[0].headers.find((h) => h.key === 'Content-Security-Policy').value = value;
  return fb;
};

describe('Hosting site (PL-PP-WP03-65; NC-173, NC-174, NC-175 detectors; F-1 NC-211, PL-PP-WP03-71)', () => {
  test('the real site passes in template mode and is deploy-ready except for the PL-approval effective date', () => {
    const ok = hosting(root);
    assert.equal(ok.status, 0, ok.stdout);
    const dep = hosting(root, '--deploy');
    assert.equal(dep.status, 1);
    const fails = dep.stdout.split('\n').filter((l) => l.startsWith('FAIL'));
    assert.deepEqual(fails, ['FAIL: deploy: placeholder {{EFFECTIVE_DATE}} is still present (PL must approve the value)'], dep.stdout);
  });

  test('deploy-ready once the PL effective date is filled in (contact address, domain baileyscart.com and the three-certificate assetlinks.json are already in place)', () => {
    const fill = (s) => s.replaceAll('{{EFFECTIVE_DATE}}', '1 January 2027');
    const dir = siteCopy({ [`${PUB}/privacy.html`]: fill, [`${PUB}/terms.html`]: fill });
    const r = hosting(dir, '--deploy');
    assert.equal(r.status, 0, r.stdout);
    assert.match(r.stdout, /deploy-ready/);
  });

  const failing = [
    ['NC-174: join.js makes a network request', { [`${PUB}/join.js`]: (s) => s.replace('"use strict";', '"use strict"; fetch("/log?c=" + window.location.hash);') }, /join\.js: "fetch" is not allowed/],
    ['NC-174: join.js sends a beacon', { [`${PUB}/join.js`]: (s) => s.replace('"use strict";', '"use strict"; navigator.sendBeacon("/x", location.hash);') }, /"sendBeacon" is not allowed/],
    ['NC-174: join.js keeps the fragment in the address bar', { [`${PUB}/join.js`]: (s) => s.replace('window.history.replaceState(null, "", window.location.pathname);', '') }, /must strip the fragment/],
    ['NC-174: an external script on the join page', { [`${PUB}/join.html`]: (s) => s.replace('<script src="/join.js" defer></script>', '<script src="https://cdn.example.test/a.js"></script><script src="/join.js" defer></script>') }, /script https:\/\/cdn\.example\.test\/a\.js not allowed/],
    ['NC-174: an inline script', { [`${PUB}/join.html`]: (s) => s.replace('</body>', '<script>console.log(location.hash)</script></body>') }, /inline <script>/],
    ['NC-174: an analytics image', { [`${PUB}/index.html`]: (s) => s.replace('</body>', '<img src="https://stats.example.test/p.gif"></body>') }, /image https:\/\/stats\.example\.test\/p\.gif not allowed/],
    ['NC-174: the CSP allows any script origin', { 'backend/firebase.json': json((fb) => csp(fb, "default-src 'none'; script-src *; style-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")) }, /CSP script-src must be exactly 'self'/],
    ['NC-174: the CSP gains connect-src', { 'backend/firebase.json': json((fb) => csp(fb, "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; connect-src https:")) }, /unexpected directive connect-src/],
    ['NC-174: a referrer is sent', { 'backend/firebase.json': json((fb) => { fb.hosting.headers[0].headers = fb.hosting.headers[0].headers.filter((h) => h.key !== 'Referrer-Policy'); return fb; }) }, /Referrer-Policy must be no-referrer/],
    ['NC-175: the no-app deletion path is missing', { [`${PUB}/delete-account.html`]: (s) => s.replace(/<h2 id="without-app">[\s\S]*?<h2 id="what-is-deleted">/, '<h2 id="what-is-deleted">') }, /missing "id="without-app""/],
    ['NC-175: the deletion page loses the "what is kept" disclosure', { [`${PUB}/delete-account.html`]: (s) => s.replace('id="what-is-kept"', 'id="kept"') }, /missing "id="what-is-kept""/],
    // BC-R4b F-1 NC-211 detectors (PL-PP-WP03-71): personal vs owner-authorized family deletion.
    ['NC-211: the deletion page loses the family-member section', { [`${PUB}/delete-account.html`]: (s) => s.replace(/<h3 id="if-member">[\s\S]*?<h3 id="if-owner">/, '<h3 id="if-owner">') }, /missing "id="if-member""/],
    ['NC-211: the deletion page stops saying members keep their accounts', { [`${PUB}/delete-account.html`]: (s) => s.replace('Your members keep their own accounts.', 'Your members are deleted too.') }, /missing "Your members keep their own accounts"/],
    ['NC-211: the privacy policy merges personal and family deletion', { [`${PUB}/privacy.html`]: (s) => s.replace('(personal account deletion)', '') }, /privacy\.html: missing "personal account deletion"/],
    ['an unknown placeholder', { [`${PUB}/privacy.html`]: (s) => s.replace('</body>', '{{PHONE}}</body>') }, /unknown placeholder \{\{PHONE\}\}/],
    // WP-A detectors (CM-WPA-LEGAL-01; PL-PP-WP03-134; NC-391 to NC-395).
    ['NC-391: the terms page is missing', { [`${PUB}/terms.html`]: () => null }, /missing page terms\.html/],
    ['NC-392: a legal page links to another email address', { [`${PUB}/delete-account.html`]: (s) => s.replaceAll('mailto:support@baileyscart.com', 'mailto:someone@example.test') }, /link or resource not allowed: mailto:someone@example\.test/],
    ['NC-393: the terms stop saying the list is not deleted when the trial ends', { [`${PUB}/terms.html`]: (s) => s.replace('<strong>Your list is not deleted.</strong>', '') }, /terms\.html: missing "Your list is not deleted"/],
    ['NC-394: the privacy policy drops the no-late-joining rule', { [`${PUB}/privacy.html`]: (s) => s.replace(', and new members cannot join it', '') }, /privacy\.html: missing "new members cannot join it"/],
    ['NC-395: the old contact placeholder comes back', { [`${PUB}/terms.html`]: (s) => s.replace('</body>', '{{CONTACT_EMAIL}}</body>') }, /unknown placeholder \{\{CONTACT_EMAIL\}\}/],
    ['dotfiles dropped by hosting.ignore', { 'backend/firebase.json': json((fb) => { fb.hosting.ignore.push('**/.*'); return fb; }) }, /must not drop dotfiles/],
    ['an unexpected file is published', { [`${PUB}/debug.txt`]: () => 'x' }, /unexpected file in hosting\/public: debug\.txt/],
  ];
  for (const [label, mutate, expected] of failing) {
    test(`fails: ${label}`, () => {
      const r = hosting(siteCopy(mutate));
      assert.equal(r.status, 1, r.stdout);
      assert.match(r.stdout, expected);
    });
  }
});

describe('App Links: exactly the three Play app-signing certificates, never the upload key (PL requirement 1, BC-R4b-HYBRID-SIGNING; NC-173 detector)', () => {
  const real = JSON.parse(fs.readFileSync(path.join(root, 'config/signing-fingerprints.json'), 'utf8'));
  const clone = (o) => JSON.parse(JSON.stringify(o));

  test('the recorded certificates are valid: three roles, distinct, none the upload key', () => {
    assert.deepEqual(validateFingerprints(real), []);
    assert.deepEqual(real.playAppSigning.map((c) => c.role), ['current-classical', 'post-quantum', 'legacy-deployment']);
    assert.deepEqual(real.playAppSigning.map((c) => c.algorithm), ['RSA-4096', 'ML-DSA-65', 'RSA-4096']);
  });

  test('the committed assetlinks.json names exactly the three SHA-256 fingerprints and validates', () => {
    const doc = JSON.parse(fs.readFileSync(path.join(root, PUB, '.well-known/assetlinks.json'), 'utf8'));
    assert.deepEqual(doc, assetLinksFor(real));
    assert.deepEqual(validateAssetLinks(doc, real), []);
  });

  test('NC-173: only the upload-key fingerprint, or the upload key added, fails', () => {
    const only = assetLinksFor(real); only[0].target.sha256_cert_fingerprints = [UPLOAD_FP];
    const p1 = validateAssetLinks(only, real);
    assert.ok(p1.some((p) => /exactly the three Play app-signing/.test(p)) && p1.some((p) => /upload-key fingerprint must not be listed/.test(p)), p1.join('; '));
    const added = assetLinksFor(real); added[0].target.sha256_cert_fingerprints.push(UPLOAD_FP);
    assert.ok(validateAssetLinks(added, real).some((p) => /upload-key fingerprint must not be listed/.test(p)));
  });

  test('a missing certificate (the post-quantum one), a duplicate, a wrong package or a wrong relation fails', () => {
    const missing = assetLinksFor(real); missing[0].target.sha256_cert_fingerprints.splice(1, 1);
    assert.ok(validateAssetLinks(missing, real).some((p) => /exactly the three/.test(p)));
    const dup = assetLinksFor(real); dup[0].target.sha256_cert_fingerprints[2] = dup[0].target.sha256_cert_fingerprints[0];
    assert.ok(validateAssetLinks(dup, real).some((p) => /exactly the three/.test(p)));
    const pkg = assetLinksFor(real); pkg[0].target.package_name = 'com.penningtonlabs.baileyscart.debug';
    assert.ok(validateAssetLinks(pkg, real).some((p) => /package_name/.test(p)));
    const rel = assetLinksFor(real); rel[0].relation = ['delegate_permission/common.get_login_creds'];
    assert.ok(validateAssetLinks(rel, real).some((p) => /relation/.test(p)));
  });

  test('a bad certificate record is refused: the upload key as an app-signing cert, a missing role, a malformed hash, an extra key', () => {
    const up = clone(real); up.playAppSigning[0].sha256 = UPLOAD_FP;
    assert.ok(validateFingerprints(up).some((p) => /equals the upload-key/.test(p)));
    const two = clone(real); two.playAppSigning.pop();
    assert.ok(validateFingerprints(two).some((p) => /roles must be exactly/.test(p)));
    const bad = clone(real); bad.playAppSigning[1].sha1 = 'E4:AA';
    assert.ok(validateFingerprints(bad).some((p) => /sha1 is not a SHA-1/.test(p)));
    const extra = clone(real); extra.playAppSigning[2].note = 'x';
    assert.ok(validateFingerprints(extra).some((p) => /unexpected keys/.test(p)));
    const v1 = clone(real); v1.schema = 1;
    assert.ok(validateFingerprints(v1).some((p) => /schema 2/.test(p)));
  });

  test('the generator refuses an invalid certificate record and writes nothing', () => {
    const dir = siteCopy({ 'config/signing-fingerprints.json': json((c) => { c.playAppSigning.pop(); return c; }) });
    const before = fs.readFileSync(path.join(dir, PUB, '.well-known/assetlinks.json'), 'utf8');
    const r = run(process.execPath, [path.join(root, 'scripts/make-assetlinks.mjs'), dir], root);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /REFUSED: playAppSigning roles must be exactly/);
    assert.equal(fs.readFileSync(path.join(dir, PUB, '.well-known/assetlinks.json'), 'utf8'), before);
  });

  test('a committed assetlinks.json is checked in template mode too', () => {
    const dir = siteCopy({ [`${PUB}/.well-known/assetlinks.json`]: (s) => s.replace('"F5:AF', '"00:AF') });
    const r = hosting(dir);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /assetlinks: sha256_cert_fingerprints must be exactly the three/);
  });
});

describe('first-deployment containment files (PL requirement 4)', () => {
  test('the lockdown rules deny every client read and write, and only they are referenced by the lockdown config', () => {
    const rules = fs.readFileSync(path.join(root, 'backend/firestore.lockdown.rules'), 'utf8');
    const code = rules.replace(/\/\/[^\n]*/g, '').replace(/\s+/g, ' ').trim();
    assert.equal(code, "rules_version = '2'; service cloud.firestore { match /databases/{database}/documents { match /{document=**} { allow read, write: if false; } } }");
    const cfg = JSON.parse(fs.readFileSync(path.join(root, 'backend/firebase.lockdown.json'), 'utf8'));
    assert.deepEqual(Object.keys(cfg), ['firestore']);
    assert.equal(cfg.firestore.rules, 'firestore.lockdown.rules');
    assert.equal(cfg.firestore.indexes, 'firestore.indexes.json');
  });
});
