// BC-R4b F-1 (PL authorization 2026-12-09; register v1.27; PL-PP-WP03-71).
// Personal account deletion is reachable by every signed-in user; the confirmation explains it from a
// fresh session; the app never deletes a Firebase Auth user directly.
//   - Delete account is on the name, verification and no-family screens and in Settings (NC-209);
//   - the dialog's explanation comes from DeleteConsequences (fresh account.getSession), not the screen;
//   - scripts/check-no-client-auth-delete.mjs passes on the tree and fails on injected direct deletion
//     (NC-210 detectors).
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const FAMILY = 'android/app/src/main/kotlin/com/penningtonlabs/baileyscart/family';
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
const GUARD = path.join(root, 'scripts/check-no-client-auth-delete.mjs');
const guard = (dir) => spawnSync(process.execPath, [GUARD, dir], { encoding: 'utf8' });

/** The body of a top-level Kotlin function, from its declaration to the next top-level declaration. */
function body(src, name) {
  const start = src.search(new RegExp(`\\nprivate fun ${name}\\(|\\nfun ${name}\\(`));
  assert.ok(start >= 0, `${name} not found`);
  const rest = src.slice(start + 1);
  const next = rest.slice(1).search(/\n(@Composable|private fun |fun |internal fun |\/\*\*)/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

describe('F-1: Delete account for every signed-in user (PL-PP-WP03-71; NC-209 detectors)', () => {
  const screens = read(`${FAMILY}/FamilyScreens.kt`);

  for (const screen of ['NameScreen', 'UnverifiedScreen', 'NoFamilyScreen', 'SettingsPage']) {
    test(`${screen} offers Delete account`, () => {
      assert.match(body(screens, screen), /DeleteAccountEntry\(vm\)/, `${screen} must call DeleteAccountEntry(vm)`);
    });
  }

  test('the entry opens the shared confirmation, tagged delete_account', () => {
    const entry = body(screens, 'DeleteAccountEntry');
    assert.match(entry, /onClick = vm::requestDeleteAccount/);
    assert.match(entry, /testTag\("delete_account"\)/);
    assert.match(screens, /vm\.deletePrompt\?\.let \{ DeleteAccountDialog\(it, vm\) \}/, 'the dialog is shown over every screen');
  });

  test('the dialog explains from DeleteConsequences and cannot be confirmed while checking', () => {
    const dialog = body(screens, 'DeleteAccountDialog');
    assert.match(dialog, /DeleteConsequences\.text\(prompt\.consequence\)/);
    assert.match(dialog, /enabled = ready && !prompt\.busy/);
    assert.doesNotMatch(dialog, /isOwner|prompt\.owner/, 'no explanation from screen state');
  });

  test('requestDeleteAccount takes the explanation from a fresh account.getSession', () => {
    const vm = read(`${FAMILY}/FamilyViewModel.kt`);
    const fn = /fun requestDeleteAccount\(\) \{[\s\S]*?\n {4}\}\n/.exec(vm)?.[0] ?? '';
    assert.match(fn, /DeleteScope\.CHECKING/);
    assert.match(fn, /backend\.getSession/);
    assert.match(fn, /DeleteConsequences\.from\(r\)/);
    assert.match(fn, /prompt\.check != check/, 'a late answer must not update a newer prompt');
    assert.doesNotMatch(fn, /ui as\? FamilyUi\.InFamily/, 'not from the current screen');
    const confirm = /fun confirmDeleteAccount\([\s\S]*?\n {4}\}\n/.exec(vm)?.[0] ?? '';
    assert.match(confirm, /DeleteConsequences\.canConfirm\(prompt\.consequence\)/);
    assert.match(confirm, /user\.reauthenticate\(EmailAuthProvider\.getCredential\(email, password\)\)/, 'password reauthentication is kept');
    assert.match(confirm, /exit\.deleteAccount\(/, 'deletion goes through account.delete (FamilyExit)');
  });
});

describe('F-1: no direct client Firebase Auth deletion (BC-R4b-AUTH-DELETE; NC-210 detectors)', () => {
  test('the app sources pass', () => {
    const r = guard(root);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /^PASS: no direct client Firebase Auth deletion/m);
  });

  const appCopy = (mutate) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-f1-'));
    fs.cpSync(path.join(root, 'android/app/src'), path.join(dir, 'android/app/src'), { recursive: true });
    for (const [rel, fn] of Object.entries(mutate)) {
      const p = path.join(dir, rel);
      fs.writeFileSync(p, fn(fs.readFileSync(p, 'utf8')));
    }
    return dir;
  };
  const VM = `${FAMILY}/FamilyViewModel.kt`;
  const ADAPTERS = `${FAMILY}/FirebaseAdapters.kt`;
  const failing = [
    ['NC-210: currentUser?.delete() in the ViewModel', { [VM]: (s) => s.replace('fun cancelDeleteAccount() {', 'fun cancelDeleteAccount() {\n        auth.currentUser?.delete()') }, /direct Firebase Auth deletion/],
    ['NC-210: user.delete() after reauthentication', { [VM]: (s) => s.replace('val uid = user.uid', 'val uid = user.uid\n                user.delete()') }, /zero-argument delete\(\) in a file that uses Firebase Auth/],
    ['NC-210: a FirebaseUser::delete reference', { [ADAPTERS]: (s) => s.replace('private val auth = FirebaseAuth.getInstance(app)', 'private val auth = FirebaseAuth.getInstance(app)\n    private val drop = auth.currentUser!!::delete') }, /::delete reference|direct Firebase Auth deletion/],
    ['NC-210: an Identity Toolkit accounts:delete request', { [ADAPTERS]: (s) => s.replace('private val auth = FirebaseAuth.getInstance(app)', 'private val auth = FirebaseAuth.getInstance(app)\n    private val endpoint = "https://identitytoolkit.googleapis.com/v1/accounts:delete"') }, /accounts:delete/],
  ];
  for (const [label, mutate, expected] of failing) {
    test(`fails: ${label}`, () => {
      const r = guard(appCopy(mutate));
      assert.equal(r.status, 1, r.stdout);
      assert.match(r.stdout, expected);
    });
  }
});
