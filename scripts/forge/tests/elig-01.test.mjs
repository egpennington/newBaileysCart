// BC-ELIG-01 (register v1.29; architecture document 14; PL-PP-WP03-74, -75, -81, -84).
// Static guards for the eligibility wiring, the key-storage rule and the app's conversion behaviour:
//   - every live eligibility key is bound to the eligibility functions, and only to them (NC-243);
//   - no eligibility key material is tracked (NC-220);
//   - the conversion screen keeps Delete account, Join and Sign out (NC-221), maps SUBSCRIPTION_REQUIRED
//     to the approved D-Y2 copy (NC-222) and is chosen from the server's status only (NC-235).
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
const FN = 'backend/functions/src';
const FAMILY = 'android/app/src/main/kotlin/com/penningtonlabs/baileyscart/family';

describe('BC-ELIG-01 key binding (NC-243 detectors; PL-PP-WP03-74, -81)', () => {
  const keys = read(`${FN}/eligibility/keys.ts`);
  const index = read(`${FN}/index.ts`);

  test('the keyring lists one secret per key, named ELIG_HMAC_K<n>, ids unique, primary live', () => {
    const block = /ELIGIBILITY_KEYRING_CONFIG[^=]*=\s*\{([\s\S]*?)\n\};/.exec(keys)?.[1] ?? '';
    const entries = [...block.matchAll(/\{ id: "(k\d+)", secret: "([A-Z0-9_]+)" \}/g)].map((m) => ({ id: m[1], secret: m[2] }));
    assert.ok(entries.length >= 1, 'at least one key');
    for (const e of entries) assert.equal(e.secret, `ELIG_HMAC_K${e.id.slice(1)}`, `secret name for ${e.id}`);
    assert.equal(new Set(entries.map((e) => e.id)).size, entries.length, 'unique ids');
    const primary = /primary: "(k\d+)"/.exec(block)?.[1];
    assert.ok(entries.some((e) => e.id === primary), 'primary is a live key');
  });

  test('index.ts binds a defineSecret for every live key and passes them to the eligibility callables only', () => {
    assert.match(index, /export const ELIGIBILITY_SECRETS = ELIGIBILITY_KEYRING_CONFIG\.keys\.map\(\(k\) => defineSecret\(k\.secret\)\);/);
    assert.match(index, /const ELIG_CALLABLE = DEMO_EMULATOR \? CALLABLE : \{ \.\.\.CALLABLE, secrets: ELIGIBILITY_SECRETS \};/);
    const eligCalls = [...index.matchAll(/export const (\w+) = onCall\(ELIG_CALLABLE,/g)].map((m) => m[1]).sort();
    assert.deepEqual(eligCalls, ['accountConfirmEmail', 'familiesCreate', 'invitesAccept']);
    assert.doesNotMatch(index, /secrets:\s*\[/, 'no other inline secret binding');
    assert.doesNotMatch(index + keys, /latest/i, 'never a "latest" version reference');
  });

  test('production wiring always passes the eligibility dependency to create, accept and confirmEmail', () => {
    assert.match(index, /familiesCreateHandler\(\{ db, clock: systemClock, eligibility \}\)/);
    assert.match(index, /invitesAcceptHandler\(\{ \.\.\.syncDeps, eligibility \}\)/);
    assert.match(index, /accountConfirmEmailHandler\(\{ db, clock: systemClock, eligibility \}\)/);
    assert.doesNotMatch(index, /billingOffered/, 'production never opts into the billing-offered mode');
  });

  test('the emulator test key is used only in the demo emulator', () => {
    assert.match(index, /const DEMO_EMULATOR = process\.env\["FUNCTIONS_EMULATOR"\] === "true" && \(process\.env\["GCLOUD_PROJECT"\] \?\? ""\)\.startsWith\("demo-"\);/);
    assert.match(keys, /if \(!projectId\.startsWith\("demo-"\)\) throw new EligibilityKeyUnavailableError/);
  });
});

describe('BC-ELIG-01 no key material tracked (NC-220 detector; PL-PP-WP03-74)', () => {
  // Tracked and untracked-but-not-ignored files: a key pasted into a new file is caught before it is committed.
  test('no tracked secret files, and no ELIG_HMAC assignment with a value', () => {
    const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
    assert.deepEqual(files.filter((f) => /(^|\/)\.secret(\.local)?$|\.secret\.|elig.*\.key$/i.test(f)), []);
    const hits = [];
    for (const f of files) {
      if (/\.(png|webp|jpg|ico|jar|zip|aab|apk)$/i.test(f)) continue;
      let text;
      try {
        text = fs.readFileSync(path.join(root, f), 'utf8');
      } catch {
        continue;
      }
      if (/ELIG_HMAC_K\d+\s*[=:]\s*["']?[A-Za-z0-9+/_-]{40,}/.test(text)) hits.push(f);
    }
    assert.deepEqual(hits, []);
  });
});

describe('BC-ELIG-01 app conversion (NC-221, NC-222, NC-235 detectors; PL-PP-WP03-75, -84)', () => {
  const screens = read(`${FAMILY}/FamilyScreens.kt`);
  const vm = read(`${FAMILY}/FamilyViewModel.kt`);
  const noFamily = /\nprivate fun NoFamilyScreen\([\s\S]*?\n\}\n/.exec(screens)?.[0] ?? '';

  test('the no-family screen in conversion mode keeps Join, Sign out and Delete account (F-1 preserved)', () => {
    assert.match(noFamily, /if \(ui\.conversion\) \{/);
    assert.match(noFamily, /Conversion\.TITLE/);
    assert.match(noFamily, /Conversion\.CTA/);
    assert.match(noFamily, /JoinEntry\(vm, busy = ui\.busy\)/);
    assert.match(noFamily, /testTag\("sign_out"\)/);
    assert.match(noFamily, /DeleteAccountEntry\(vm\)/);
  });

  test('SUBSCRIPTION_REQUIRED shows the approved D-Y2 message', () => {
    assert.match(vm, /Conversion\.SUBSCRIPTION_REQUIRED -> Conversion\.PAID_PLANS_NOT_AVAILABLE/);
  });

  test('the conversion choice comes from the server status, and confirmEmail runs before resolving', () => {
    assert.match(vm, /else -> ui = FamilyUi\.NoFamily\(conversion = Conversion\.showConversion\(r\.value\.status\)\)/);
    assert.match(vm, /backend\.confirmEmail\(UUID\.randomUUID\(\)\.toString\(\)\) \{ resolveFamily\(uid\) \}/);
    assert.doesNotMatch(vm, /prefs\.[a-zA-Z]+\([^)]*conversion/i, 'no locally stored conversion state');
  });
});
