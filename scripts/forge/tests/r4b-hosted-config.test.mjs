// BC-PLAY-READY-01 R4b hosted configuration (register v1.26; console step 10, 2026-12-09; PL-PP-WP03-69).
// The release build names the approved project. These tests keep every copy of those public values
// in exact agreement and keep each exception exactly as narrow as decided:
//   - release HostedEnvironment.kt == config/hosted-firebase.json (project, app ID, API key, region);
//   - invite links use https://<hostingDomain>/join, and the release manifest declares exactly that
//     one App Links host, with autoVerify;
//   - .gitleaks.toml has exactly one allowlist: the exact key, the gcp-api-key rule, the two files;
//   - the API key appears in no other tracked file.
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const KT = 'android/app/src/release/kotlin/com/penningtonlabs/baileyscart/family/HostedEnvironment.kt';
const RELEASE_MANIFEST = 'android/app/src/release/AndroidManifest.xml';
const cfg = JSON.parse(read('config/hosted-firebase.json'));
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

describe('release hosted configuration (PL-PP-WP03-69)', () => {
  test('config/hosted-firebase.json holds the approved public values', () => {
    assert.equal(cfg.projectId, 'penningtonlabs-baileyscart');
    assert.equal(cfg.region, 'us-central1');
    assert.equal(cfg.hostingDomain, 'baileyscart.com');
    assert.match(cfg.androidAppId, /^1:76152746538:android:[0-9a-f]+$/, 'app ID of project number 76152746538');
    assert.match(cfg.apiKey, /^AIza[0-9A-Za-z_-]{35}$/);
    assert.equal(cfg.apiKeyFile, KT);
  });

  test('the release HostedEnvironment.kt names exactly the same project, app ID, key and region', () => {
    const kt = read(KT);
    const field = (name) => new RegExp(`${name} = "([^"]+)"`).exec(kt)?.[1];
    assert.equal(field('projectId'), cfg.projectId);
    assert.equal(field('applicationId'), cfg.androidAppId);
    assert.equal(field('apiKey'), cfg.apiKey);
    assert.equal(field('region'), cfg.region);
    assert.match(kt, /override val inviteLinkBase: String\? = "https:\/\/baileyscart\.com\/join"/);
    assert.equal(`https://${cfg.hostingDomain}/join`, 'https://baileyscart.com/join');
  });

  test('the release manifest declares exactly one App Links host, the canonical domain, verified', () => {
    const m = read(RELEASE_MANIFEST).replace(/<!--[\s\S]*?-->/g, '');
    const data = [...m.matchAll(/<data ([^>]*)\/>/g)].map((x) => x[1].trim().replace(/\s+/g, ' '));
    assert.deepEqual(data, [`android:scheme="https" android:host="${cfg.hostingDomain}" android:path="/join"`]);
    assert.match(m, /<intent-filter android:autoVerify="true">/);
    assert.equal((m.match(/<intent-filter/g) ?? []).length, 1);
  });

  test('.gitleaks.toml has exactly one allowlist: this key, exactly the two rules that detect it, the two files', () => {
    const t = read('.gitleaks.toml').replace(/^\s*#.*$/gm, '');
    assert.match(t, /\[extend\]\s*useDefault = true/);
    assert.equal((t.match(/\[\[allowlists?\]\]|\[allowlist\]/g) ?? []).length, 1, 'one allowlist only');
    assert.match(t, /targetRules = \["gcp-api-key", "generic-api-key"\]/, 'exactly these two rules');
    assert.equal((t.match(/targetRules/g) ?? []).length, 1);
    assert.match(t, /condition = "AND"/);
    assert.match(t, /regexTarget = "secret"/);
    const regexes = [...(/regexes = \[([^\]]*)\]/.exec(t)?.[1] ?? '').matchAll(/'''([^']*)'''/g)].map((x) => x[1]);
    assert.deepEqual(regexes, [`^${cfg.apiKey.replaceAll('-', '\\-')}$`], 'the exact key, anchored (hyphens escaped)');
    assert.ok(new RegExp(regexes[0]).test(cfg.apiKey) && !new RegExp(regexes[0]).test(cfg.apiKey.slice(0, -1) + 'X'), 'matches this key only');
    const paths = [...(/paths = \[([\s\S]*?)\]/.exec(t)?.[1] ?? '').matchAll(/'''([^']*)'''/g)].map((x) => x[1]);
    assert.deepEqual(paths, [`^${esc(KT).replace(/\\\//g, '/')}$`, '^config/hosted-firebase\\.json$']);
    for (const banned of ['stopwords', 'commits', 'useDefault = false', '[[rules]]']) assert.ok(!t.includes(banned), banned);
  });

  test('the API key appears in no other tracked file', () => {
    const files = execFileSync('git', ['-C', root, 'ls-files', '-co', '--exclude-standard'], { encoding: 'utf8' }).split('\n').filter(Boolean);
    const hits = files.filter((f) => {
      const p = path.join(root, f);
      if (!fs.existsSync(p) || fs.statSync(p).size > 5_000_000) return false;
      return fs.readFileSync(p).includes(cfg.apiKey);
    }).sort();
    assert.deepEqual(hits, [KT, 'config/hosted-firebase.json'].sort());
  });
});
