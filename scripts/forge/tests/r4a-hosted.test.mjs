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
import { assetLinksFor, validateAssetLinks } from '../../make-assetlinks.mjs';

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

describe('Hosting site (PL-PP-WP03-65; NC-173, NC-174, NC-175 detectors)', () => {
  test('the real site passes in template mode and is not yet deploy-ready', () => {
    const ok = hosting(root);
    assert.equal(ok.status, 0, ok.stdout);
    const dep = hosting(root, '--deploy');
    assert.equal(dep.status, 1);
    assert.match(dep.stdout, /placeholder \{\{CONTACT_EMAIL\}\} is still present/);
    assert.match(dep.stdout, /hostingDomain is not set/);
    assert.match(dep.stdout, /missing \.well-known\/assetlinks\.json/);
  });

  test('deploy-ready once the PL values, the domain and the app-signing fingerprint exist', () => {
    const fill = (s) => s.replaceAll('{{CONTACT_EMAIL}}', 'support@example.test').replaceAll('{{EFFECTIVE_DATE}}', '1 January 2027');
    const dir = siteCopy({
      [`${PUB}/privacy.html`]: fill,
      [`${PUB}/delete-account.html`]: fill,
      'config/hosted-firebase.json': json((c) => ({ ...c, hostingDomain: 'penningtonlabs-baileyscart.web.app' })),
      'config/signing-fingerprints.json': json((c) => ({ ...c, appSigningKeySha256: FAKE_FP })),
    });
    const fp = JSON.parse(fs.readFileSync(path.join(dir, 'config/signing-fingerprints.json'), 'utf8'));
    fs.mkdirSync(path.join(dir, PUB, '.well-known'), { recursive: true });
    fs.writeFileSync(path.join(dir, PUB, '.well-known/assetlinks.json'), JSON.stringify(assetLinksFor(fp)));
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
    ['an unknown placeholder', { [`${PUB}/privacy.html`]: (s) => s.replace('</body>', '{{PHONE}}</body>') }, /unknown placeholder \{\{PHONE\}\}/],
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

describe('App Links: the Play app-signing fingerprint, never the upload key (PL requirement 1; NC-173 detector)', () => {
  const fp = { uploadKeySha256: UPLOAD_FP, appSigningKeySha256: FAKE_FP };

  test('the generated file names exactly the app-signing fingerprint and validates', () => {
    const doc = assetLinksFor(fp);
    assert.deepEqual(doc[0].target.sha256_cert_fingerprints, [FAKE_FP]);
    assert.deepEqual(validateAssetLinks(doc, fp), []);
  });

  test('NC-173: a file with only the upload-key fingerprint fails', () => {
    const doc = assetLinksFor({ appSigningKeySha256: UPLOAD_FP });
    const problems = validateAssetLinks(doc, fp);
    assert.ok(problems.some((p) => /exactly \[the Play app-signing fingerprint\]/.test(p)), problems.join('; '));
    assert.ok(problems.some((p) => /upload-key fingerprint must not be listed/.test(p)), problems.join('; '));
  });

  test('both fingerprints, a wrong package, or a recorded app-signing value equal to the upload key all fail', () => {
    const both = assetLinksFor(fp);
    both[0].target.sha256_cert_fingerprints.push(UPLOAD_FP);
    assert.notDeepEqual(validateAssetLinks(both, fp), []);
    const pkg = assetLinksFor(fp);
    pkg[0].target.package_name = 'com.penningtonlabs.baileyscart.debug';
    assert.ok(validateAssetLinks(pkg, fp).some((p) => /package_name/.test(p)));
    assert.ok(validateAssetLinks(assetLinksFor(fp), { uploadKeySha256: UPLOAD_FP, appSigningKeySha256: UPLOAD_FP }).some((p) => /equals the upload-key/.test(p)));
  });

  test('the generator refuses while no app-signing fingerprint is recorded (R4a state)', () => {
    const r = run(process.execPath, [path.join(root, 'scripts/make-assetlinks.mjs'), siteCopy()], root);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /REFUSED: config\/signing-fingerprints\.json has no app-signing fingerprint yet/);
  });

  test('a committed assetlinks.json is checked even in template mode', () => {
    const dir = siteCopy({ [`${PUB}/.well-known/assetlinks.json`]: () => JSON.stringify(assetLinksFor({ appSigningKeySha256: UPLOAD_FP })) });
    const r = hosting(dir);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /assetlinks: /);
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
