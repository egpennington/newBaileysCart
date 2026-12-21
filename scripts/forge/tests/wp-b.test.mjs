// WP-B, Operation Won In-Jae (BC-LEGAL-02 ADR-01 decisions 01-04, CM-DES-01 to -04; D-BETA-2 Addenda A and B;
// D-LEGAL-1 / R2-N02; PL-PP-WP03-127 to -133). Static guards that run on every FORGE path:
// - the one-time message: one action, Back acknowledges, tapping outside does nothing, no purchase element;
// - it is gated on the server's confirmation only;
// - the acknowledgement survives sign-out and is removed on leave, revocation and account deletion (CM-DES-04);
// - a read-only refusal is never retried, and only already-sent changes are reconciled (CM-DES-02);
// - the legal links are on the signed-out screen and wherever Delete account is offered, and point at the
//   Hosting domain's pages (Option B: the approved pages must be live before the Play upload);
// - WP-B adds no backend, contract, rules or dependency change.
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
const FAMILY = 'android/app/src/main/kotlin/com/penningtonlabs/baileyscart/family/';
const SCREENS = FAMILY + 'FamilyScreens.kt';
const VM = FAMILY + 'FamilyViewModel.kt';
const ENGINE = FAMILY + 'FamilySyncEngine.kt';
const WIJ = FAMILY + 'WonInJae.kt';

/** The source of one Kotlin function: from its declaration to the next top-level or member declaration. */
function fnBody(src, signature) {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `${signature} exists`);
  const rest = src.slice(start + signature.length);
  const next = rest.search(/\n(?:@Composable\n)?(?:private |internal )?(?:fun |class |object |data class )|\n {4}(?:private |internal )?fun /);
  return src.slice(start, start + signature.length + (next < 0 ? rest.length : next));
}

describe('WP-B trial-ended message (PL-PP-WP03-127, -132)', () => {
  test('one action, Back acknowledges, tapping outside does nothing, no purchase element (NC-388 detector)', () => {
    const dialog = fnBody(read(SCREENS), 'private fun TrialEndedDialog(');
    assert.equal((dialog.match(/\bButton\(/g) ?? []).length, 1, 'exactly one action button');
    assert.doesNotMatch(dialog, /dismissButton|TextButton|OutlinedButton/, 'no second action (NC-388 detector)');
    assert.doesNotMatch(dialog, /purchase|upgrade|subscribe|price|buy|billing/i, 'no purchase element (NC-388 detector)');
    assert.match(dialog, /onDismissRequest = vm::acknowledgeTrialEnded/, 'Back acknowledges');
    assert.match(dialog, /DialogProperties\(dismissOnClickOutside = false\)/, 'tapping outside does not dismiss');
    assert.match(dialog, /semantics \{ heading\(\) \}/, 'the title is a heading for TalkBack');
    assert.match(dialog, /verticalScroll\(rememberScrollState\(\)\)/, 'the text scrolls at large font sizes');
    assert.doesNotMatch(dialog, /colorScheme\.error/, 'not error-coloured');
  });

  test('shown only through the server-confirmation gate', () => {
    const host = fnBody(read(SCREENS), 'fun FamilyHost(');
    assert.match(host, /if \(WonInJaeCopy\.showMessage\(view, vm\.trialAcknowledged\)\) TrialEndedDialog\(vm\)/);
    assert.match(read(WIJ), /fun showMessage\(view: FamilyView\?, acknowledged: Boolean\): Boolean = view != null && view\.confirmedReadOnly && !acknowledged/);
  });

  test('the read-only indicators are calm, and the estimate never claims the trial ended', () => {
    const banner = fnBody(read(SCREENS), 'private fun TrialBanner(');
    assert.doesNotMatch(banner, /colorScheme\.error/);
    assert.match(banner, /view\.confirmedReadOnly -> Text\(WonInJaeCopy\.VIEW_ONLY/);
    assert.match(banner, /view\.editingPaused -> Text\(WonInJaeCopy\.PAUSED/);
  });
});

describe('WP-B acknowledgement lifecycle (PL-PP-WP03-128, CM-DES-04)', () => {
  const vm = read(VM);
  test('sign-out keeps the acknowledgement; only account deletion forgets the account (NC-390 detector)', () => {
    assert.doesNotMatch(fnBody(vm, 'private fun finishSignOut('), /acks\./, 'sign-out keeps the acknowledgement (NC-390 detector)');
    assert.doesNotMatch(fnBody(vm, 'private fun forgetAccount('), /acks\./, 'the shared sign-out cleanup keeps it (NC-390 detector)');
    assert.equal((vm.match(/acks\.forgetAccount\(uid\)/g) ?? []).length, 1, 'exactly one account-wide removal');
    assert.match(fnBody(vm, 'fun confirmDeleteAccount('), /acks\.forgetAccount\(uid\)/, 'account deletion removes them');
  });

  test('leave and revocation forget that family', () => {
    assert.match(fnBody(vm, 'fun confirmLeave('), /acks\.forgetFamily\(uid, fid\)/);
    assert.match(fnBody(vm, 'private fun onEngineScreen('), /acks\.forgetFamily\(uid, fid\)/);
  });
});

describe('WP-B sending while read-only (PL-PP-WP03-130, -131)', () => {
  const engine = read(ENGINE);
  test('a READ_ONLY refusal is recorded terminal and never retried', () => {
    const branch = engine.slice(engine.indexOf('result.code == READ_ONLY -> {'), engine.indexOf('result.code in ACCESS_CODES -> {'));
    assert.match(branch, /recordRejected/);
    assert.doesNotMatch(branch, /scheduleRetry|recordAmbiguous|flush\(\)/);
  });

  test('only an already-sent change is dispatched while read-only (CM-DES-02)', () => {
    assert.match(fnBody(engine, 'private fun flush('), /if \(!writableNow\(\) && ob\.operations\.firstOrNull \{ it\.state\.isDispatchable \}\?\.dispatched != true\) return/);
  });
});

describe('WP-B legal links (PL-PP-WP03-133, R2-N02)', () => {
  const screens = read(SCREENS);
  test('on the signed-out screen and wherever Delete account is offered (NC-389 detector)', () => {
    assert.match(fnBody(screens, 'private fun AuthScreen('), /LegalLinksSection\(\)/, 'signed-out screen (NC-389 detector)');
    const entries = screens.match(/\n {4}DeleteAccountEntry\(vm\)\n/g) ?? [];
    const paired = screens.match(/\n {4}DeleteAccountEntry\(vm\)\n {4}LegalLinksSection\(\)\n/g) ?? [];
    assert.ok(entries.length >= 4, 'Delete account is offered on the name, verification, no-family and Settings screens');
    assert.equal(paired.length, entries.length, 'every Delete account entry has the legal links beside it');
  });

  test('the links open the Hosting domain pages in the system browser', () => {
    const cfg = JSON.parse(read('config/hosted-firebase.json'));
    const src = read(WIJ);
    assert.match(src, new RegExp(`const val HOST = "https://${cfg.hostingDomain.replace(/\./g, '\\.')}"`));
    for (const p of ['privacy', 'terms', 'delete-account']) assert.match(src, new RegExp(`"\\$HOST/${p}"`), `${p} link`);
    assert.match(fnBody(screens, 'private fun LegalLinksSection('), /LocalUriHandler\.current/, 'the system browser, no new dependency');
    for (const page of ['privacy.html', 'delete-account.html']) assert.ok(fs.existsSync(path.join(root, 'backend/hosting/public', page)), `${page} is in the site`);
  });
});

describe('WP-B scope', () => {
  test('no new Android dependency', () => {
    const gradle = read('android/app/build.gradle.kts');
    assert.doesNotMatch(gradle, /browser|customtabs/i, 'no Custom Tabs dependency');
  });
});
