// WP-A family participation Slice 1 (spec r3; PL CM-WPA-FAMILY-IMPL-01). Structural guarantees that hold
// whatever the tests exercise:
//   - scripts/check-no-client-signup.mjs catches every client account-creation call; since Slice 2 the tree
//     has none and the guard is a mandatory FORGE step (forge-wp00.yml, D10);
//   - production wiring enables NO consent method and never sets a test seam;
//   - the date of birth and the password never reach storage, logs or responses (source-level).
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const FN = 'backend/functions/src';
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
const GUARD = path.join(root, 'scripts/check-no-client-signup.mjs');
const guard = (dir) => spawnSync(process.execPath, [GUARD, dir], { encoding: 'utf8' });
const findings = (out) => out.split('\n').filter((l) => l.startsWith('FAIL: ')).map((l) => l.slice(6));

/** A throwaway repo root with one Kotlin file. */
function fixture(kotlin) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wpa-signup-'));
  const pkg = path.join(dir, 'android/app/src/main/kotlin/x');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'A.kt'), kotlin);
  return dir;
}

describe('client sign-up guard (spec r3 §3.5; criterion 1)', () => {
  test('Slice 2: the tree has no client account creation (the known FamilyViewModel.signUp site was replaced by account.register)', () => {
    const r = guard(root);
    assert.equal(r.status, 0, r.stdout);
    assert.deepEqual(findings(r.stdout), []);
    const vm = read('android/app/src/main/kotlin/com/penningtonlabs/baileyscart/family/FamilyViewModel.kt');
    assert.match(vm, /backend\.register\(opId, dob, email, password\)/, 'sign-up goes through account.register');
  });
  test('D10: once the known site is gone, the guard is a mandatory FORGE step (CM-WPA-SLICE1-REVIEW-01)', () => {
    const workflow = read('.github/workflows/forge-wp00.yml');
    const wired = /run: node scripts\/check-no-client-signup\.mjs\s*\n/.test(workflow);
    const f = findings(guard(root).stdout);
    if (f.length === 0) assert.ok(wired, 'the client sign-up call is gone: forge-wp00.yml must run node scripts/check-no-client-signup.mjs (D10)');
    else assert.ok(!wired || f.length === 0, 'the guard cannot be a blocking step while the known site remains');
  });
  test('a clean tree passes', () => {
    const r = guard(fixture('fun ok(auth: FirebaseAuth) = auth.signInWithEmailAndPassword(e, p)\n'));
    assert.equal(r.status, 0, r.stdout);
  });
  for (const [label, kotlin] of [
    ['createUserWithEmailAndPassword', 'fun a(auth: FirebaseAuth) = auth.createUserWithEmailAndPassword(e, p)\n'],
    ['signInAnonymously', 'fun a(auth: FirebaseAuth) = auth.signInAnonymously()\n'],
    ['accounts:signUp', 'val url = "https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=x"\n'],
  ]) {
    test(`an injected ${label} fails`, () => {
      const r = guard(fixture(kotlin));
      assert.equal(r.status, 1, r.stdout);
      assert.equal(findings(r.stdout).length, 1);
    });
  }
  test('a commented-out call is not a finding', () => {
    assert.equal(guard(fixture('// auth.createUserWithEmailAndPassword(e, p)\n')).status, 0);
  });
});

describe('production wiring (PL: unapproved consent methods disabled; synthetic fixtures only in tests)', () => {
  const index = read(`${FN}/index.ts`);
  const records = read(`${FN}/persistence/childRecords.ts`);
  test('index.ts passes NO_CONSENT_METHODS everywhere except the demo emulator (Slice 2 journeys)', () => {
    assert.match(index, /consent: DEMO_EMULATOR \? DEMO_EMULATOR_SYNTHETIC_CONSENT : NO_CONSENT_METHODS,/);
    assert.equal((index.match(/consent:/g) ?? []).length, 1);
    // DEMO_EMULATOR requires the Functions emulator AND a demo- project id: never true in a deployed project.
    assert.match(index, /const DEMO_EMULATOR = process\.env\["FUNCTIONS_EMULATOR"\] === "true" && \(process\.env\["GCLOUD_PROJECT"\] \?\? ""\)\.startsWith\("demo-"\);/);
    const code = index.replace(/\/\/[^\n]*/g, '');
    assert.equal((code.match(/DEMO_EMULATOR_SYNTHETIC_CONSENT/g) ?? []).length, 2, 'imported once and used once');
  });
  test('NO_CONSENT_METHODS enables nothing', () => {
    assert.match(records, /export const NO_CONSENT_METHODS: ConsentPolicy = Object\.freeze\(\{\n\s*enabled: new Set<ConsentMethod>\(\),/);
  });
  test('index.ts never sets a children test seam', () => {
    for (const seam of ['codeSource', 'afterClaim', 'afterCreate', 'deletionFailBefore', 'afterWriteAhead']) assert.ok(!index.includes(seam), `${seam} in production wiring`);
  });
  test('D1: the dedicated CHILD_EMAIL_HMAC_K1 key is bound to exactly account.register, children.invite and children.redeem', () => {
    const keys = read(`${FN}/eligibility/childEmailKeys.ts`);
    assert.match(keys, /keys: \[\{ id: "k1", secret: "CHILD_EMAIL_HMAC_K1" \}\]/);
    assert.match(index, /export const CHILD_EMAIL_SECRETS = CHILD_EMAIL_KEYRING_CONFIG\.keys\.map\(\(k\) => defineSecret\(k\.secret\)\);/);
    assert.match(index, /const CHILD_CALLABLE = DEMO_EMULATOR \? CALLABLE : \{ \.\.\.CALLABLE, secrets: CHILD_EMAIL_SECRETS \};/);
    const bound = [...index.matchAll(/export const (\w+) = onCall\(CHILD_CALLABLE,/g)].map((m) => m[1]).sort();
    assert.deepEqual(bound, ['accountRegister', 'childrenInvite', 'childrenRedeem'], 'child-email key bound to exactly three functions');
    assert.ok(!/ELIG_HMAC|ELIGIBILITY_SECRETS/.test(keys), 'never the eligibility key');
    assert.doesNotMatch(index, /accountRegisterHandler\(\{[^}]*eligibility/, 'account.register does not take the eligibility keyring');
  });
  test('the unauthenticated callables are exactly account.register and children.redeem', () => {
    const pub = [...index.matchAll(/runPublicCallable\("([a-zA-Z.]+)"/g)].map((m) => m[1]).sort();
    assert.deepEqual(pub, ['account.register', 'children.redeem']);
  });
});

describe('no date of birth, password or credential at rest (spec r3 §3.2, §3.5; criteria 2, 4)', () => {
  const files = fs.readdirSync(path.join(root, FN), { recursive: true }).filter((f) => String(f).endsWith('.ts')).map((f) => String(f).split(path.sep).join('/'));
  test('dateOfBirth appears only in validation, the age screen, account.register and the Slice 4 release paths', () => {
    const users = files.filter((f) => read(`${FN}/${f}`).includes('dateOfBirth'));
    assert.deepEqual(users.sort(), ['commands/accountRegister.ts', 'commands/childLifecycle.ts', 'contract/validate.ts', 'domain/ageScreen.ts']);
    // Slice 4 (criterion 33): the release paths use the date only for the verdict.
    const life = read(`${FN}/commands/childLifecycle.ts`).replace(/\/\*\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    assert.deepEqual([...life.matchAll(/[^\n]*dateOfBirth[^\n]*/g)].map((m) => m[0].trim()), [
      'if (ageVerdict(request.dateOfBirth, deps.clock.nowMillis()) !== "ADULT") throw new DomainError("RELEASE_REFUSED");',
      'if (ageVerdict(request.dateOfBirth, deps.clock.nowMillis()) !== "ADULT") throw new DomainError("RELEASE_REFUSED");',
    ]);
    const reg = read(`${FN}/commands/accountRegister.ts`).replace(/\/\*\*[\s\S]*?\*\//g, '');
    assert.deepEqual([...reg.matchAll(/[^\n]*dateOfBirth[^\n]*/g)].map((m) => m[0].trim()), [
      'const verdict = ageVerdict(request.dateOfBirth, nowMillis);',
      'if (verdict === "INVALID") throw new DomainError("VALIDATION_FAILED", { field: "dateOfBirth", reason: "NOT_PLAUSIBLE" });',
    ]);
  });
  test('the password is passed only to createUser', () => {
    for (const f of ['commands/accountRegister.ts', 'commands/children.ts']) {
      const src = read(`${FN}/${f}`).replace(/\/\*\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
      const uses = [...src.matchAll(/[^\n]*request\.password[^\n]*/g)].map((m) => m[0].trim());
      assert.equal(uses.length, 1, `${f}: ${uses.join(' | ')}`);
      assert.match(uses[0], /auth\.create\(\{ uid(: [a-zA-Z.]+)?, email: request\.email, password: request\.password \}\)/);
    }
  });
  test('the server never sets emailVerified true', () => {
    for (const f of files) assert.ok(!/emailVerified:\s*true/.test(read(`${FN}/${f}`)), f);
  });
});

// WP-A Slice 4 (spec r7 §11; CM-WPA-SLICE4-IMPL-01, criteria 31, 35, 37, 42): every legally dependent feature is
// built but OFF in production, and the production wiring never overrides it.
describe('Slice 4: legally dependent features disabled in production (criteria 31, 35, 37, 42)', () => {
  const index = read(`${FN}/index.ts`);
  const records = read(`${FN}/persistence/childRecords.ts`);
  const access = read(`${FN}/commands/childAccess.ts`);
  const life = read(`${FN}/commands/childLifecycle.ts`);
  const retention = read(`${FN}/workers/childRetention.ts`);
  const tick = read(`${FN}/workers/scheduledWork.ts`);
  test('the five feature flags are false and PRODUCTION_CHILD_FEATURES uses them', () => {
    for (const flag of ['PARENTAL_ACCESS_ENABLED', 'ADULTHOOD_RELEASE_ENABLED', 'ADULTHOOD_SELF_RELEASE_ENABLED', 'AGE_GROUP_CHANGE_ENABLED', 'PARENTAL_EXPORT_SUPPORT_ENABLED']) {
      assert.match(records, new RegExp(`export const ${flag} = false;`), `${flag} is false`);
    }
    assert.match(records, /export const PRODUCTION_CHILD_FEATURES: ChildFeatures = Object\.freeze\(\{\n\s*parentalAccess: PARENTAL_ACCESS_ENABLED,\n\s*adulthoodRelease: ADULTHOOD_RELEASE_ENABLED,\n\s*adulthoodSelfRelease: ADULTHOOD_SELF_RELEASE_ENABLED,\n\s*ageGroupChange: AGE_GROUP_CHANGE_ENABLED,\n\s*parentalExportSupport: PARENTAL_EXPORT_SUPPORT_ENABLED,\n\s*\}\);/);
    assert.match(life, /return deps\.features \?\? PRODUCTION_CHILD_FEATURES;/, 'an omitted features object means production');
  });
  test('index.ts never passes features, a retention policy or a Slice 4 test seam', () => {
    const code = index.replace(/\/\/[^\n]*/g, '');
    for (const word of ['features:', 'policy:', 'ALL_ON', 'afterQuery', 'afterJudge', 'childOps']) assert.ok(!code.includes(word), `${word} in production wiring`);
  });
  test('each gated command checks its flag before anything else', () => {
    assert.match(access, /function gate\(deps: ChildrenDeps, actor: Actor, data: unknown\) \{\n\s*\/\/[^\n]*\n\s*if \(!featuresOf\(deps\)\.parentalAccess\) throw new DomainError\("PARENTAL_ACCESS_UNAVAILABLE"\);/);
    assert.equal((access.match(/const request = gate\(deps, actor, data\);/g) ?? []).length, 2, 'children.get and children.export both use the gate first');
    for (const [handler, flag] of [['childrenReleaseHandler', 'adulthoodRelease'], ['accountConfirmAdultHandler', 'adulthoodRelease'], ['accountRequestAdulthoodHandler', 'adulthoodSelfRelease'], ['childrenObjectAdulthoodHandler', 'adulthoodSelfRelease']]) {
      const body = life.slice(life.indexOf(`export function ${handler}(`));
      const first = body.slice(body.indexOf('=> {') + 4).trim().split('\n')[0];
      assert.equal(first, `if (!featuresOf(deps).${flag}) throw new DomainError("ADULTHOOD_RELEASE_UNAVAILABLE");`, handler);
    }
    {
      const body = life.slice(life.indexOf('export function childrenSetAgeGroupHandler('));
      const first = body.slice(body.indexOf('=> {') + 4).trim().split('\n')[0];
      assert.equal(first, 'if (!featuresOf(deps).ageGroupChange) throw new DomainError("AGE_GROUP_CHANGE_UNAVAILABLE");', 'childrenSetAgeGroupHandler (CM-S4-01)');
    }
    for (const fn of ['completeAdulthoodRequests', 'resolveAdulthoodSupport']) {
      const body = life.slice(life.indexOf(`export async function ${fn}(`));
      const start = body.indexOf('Promise<');
      assert.match(body.slice(start, start + 300), /if \(!featuresOf\(deps\)\.adulthoodSelfRelease\) return/, fn);
    }
  });
  test('every child retention category is off and the hourly tick passes no override (criterion 37)', () => {
    const policy = retention.slice(retention.indexOf('export const CHILD_RETENTION_POLICY'), retention.indexOf('export const CHILD_RETENTION_CATEGORIES'));
    const entries = [...policy.matchAll(/^\s*(\w+): \{ enabled: (\w+), afterMs: [^}]+\},/gm)].map((m) => [m[1], m[2]]);
    assert.deepEqual(entries.map((e) => e[0]).sort(), ['consentSkeletons', 'deadSetupCodes', 'expiredPendingConsents', 'inertRegistrations', 'teensWithoutFamily', 'unactivatedChildAccounts', 'under13Cascade']);
    assert.ok(entries.every((e) => e[1] === 'false'), JSON.stringify(entries));
    assert.match(retention, /const policy = deps\.policy \?\? CHILD_RETENTION_POLICY;/);
    assert.match(retention, /if \(!p\.enabled\) continue;/);
    assert.match(tick, /const childRetention = await runChildRetention\(\{ db: deps\.db, clock: deps\.clock \}\);/);
    assert.equal((tick.match(/runChildRetention\(/g) ?? []).length, 1);
  });
  test('child retention never deletes an Auth account directly or touches list items (criteria 38, 39)', () => {
    const code = retention.replace(/\/\*\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    assert.doesNotMatch(code, /\.remove\(|deleteUser|collectionGroup\(|"items"|"listItems"|"listMeta"/);
    assert.match(code, /tx\.create\(deletionRecordRef\(db, uid\), pendingRecordDoc\(/, 'account deletions start the durable record');
  });
  test('re-invitation and rejoin never create, delete or change an Auth account (criterion 24)', () => {
    const code = life.replace(/\/\*\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    assert.doesNotMatch(code, /deps\.auth\.|createUser|deleteUser|updateUser|\.remove\(/);
  });
  test('only account.register, children.redeem, children.setAgeGroup and the release write ageBand (criterion 32)', () => {
    const src = fs.readdirSync(path.join(root, FN), { recursive: true }).filter((f) => String(f).endsWith('.ts')).map((f) => String(f).split(path.sep).join('/'));
    const writers = src.filter((f) => /ageBand: (band|"ADULT"|"TEEN_13_17")/.test(read(`${FN}/${f}`).replace(/\/\/[^\n]*/g, ''))).sort();
    assert.deepEqual(writers, ['commands/accountRegister.ts', 'commands/childLifecycle.ts', 'commands/children.ts']);
    // In childLifecycle, a stored ADULT value is written only by writeRelease (the response type and value aside).
    const stored = [...life.matchAll(/^\s*ageBand: "ADULT",$/gm)].length;
    assert.equal(stored, 1, 'one stored ADULT write in childLifecycle (writeRelease)');
    assert.match(life.slice(life.indexOf('function writeRelease('), life.indexOf('export interface ReleaseData')), /^\s*ageBand: "ADULT",$/m);
    assert.equal([...life.matchAll(/^\s*ageBand: "TEEN_13_17",$/gm)].length, 1, 'one stored TEEN write (children.setAgeGroup)');
  });
});

// WP-A Slice 5 (CM-WPA-SLICE5-IMPL-01; spec r10 §14): the operator tools and MR-RT-1.
describe('Slice 5: operator tools and starvation-free retention', () => {
  const ops = read(`${FN}/ops/childOps.ts`);
  const access = read(`${FN}/commands/childAccess.ts`);
  const index = read(`${FN}/index.ts`);
  const cursors = read(`${FN}/persistence/retentionCursors.ts`);
  const retention = read(`${FN}/workers/childRetention.ts`);
  const tick = read(`${FN}/workers/scheduledWork.ts`);
  const strip = (t) => t.replace(/\/\*\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const wrappers = [['record-consent.mjs', 'runRecordConsent'], ['child-export.mjs', 'runChildExport'], ['adulthood-support.mjs', 'runAdulthoodSupport']];
  test('each wrapper refuses a key file before loading anything, passes no seam and takes no email flag', () => {
    for (const [name, fn] of wrappers) {
      const w = read(`scripts/ops/${name}`);
      const refuse = w.indexOf('if (process.env.GOOGLE_APPLICATION_CREDENTIALS)');
      assert.ok(refuse > 0 && refuse < w.indexOf('await import('), `${name}: key file refused first`);
      assert.match(w, new RegExp(`run = ${fn};`), `${name}: runs ${fn}`);
      assert.match(w, /process\.exit\(await run\(process\.argv\.slice\(2\), io\)\);/, `${name}: no seams`);
      assert.match(w, /io = systemIo\(repoRoot, googleIdentityPortFor\);/, `${name}: production I/O and identity`);
      assert.doesNotMatch(strip(w), /--email|--confirm|console\.log\(/, `${name}: no email flag, no own output`);
    }
  });
  test('the tools default to production: no consent method, every feature off; never the demo policy', () => {
    const code = strip(ops);
    assert.match(code, /const policy = seams\.consent \?\? NO_CONSENT_METHODS;/);
    assert.doesNotMatch(code, /DEMO_EMULATOR_SYNTHETIC_CONSENT|SYNTHETIC|ALL_ON/);
    assert.equal((code.match(/featuresOf\(seams\)\.parentalExportSupport/g) ?? []).length, 1, 'T-2 gated');
    assert.equal((code.match(/featuresOf\(seams\)\.adulthoodSelfRelease/g) ?? []).length, 2, 'T-3 list and resolve gated');
  });
  test('refusals before any SDK call: the gate precedes openSession in each tool', () => {
    for (const [fn, gate] of [['runRecordConsent', 'METHOD_NOT_ENABLED'], ['runChildExport', 'FEATURE_DISABLED']]) {
      const body = ops.slice(ops.indexOf(`export async function ${fn}(`));
      assert.ok(body.indexOf(gate) > 0 && body.indexOf(gate) < body.indexOf('openSession('), `${fn}: ${gate} before the session`);
    }
    const t3 = ops.slice(ops.indexOf('export async function runAdulthoodSupport('));
    const resolve = t3.slice(t3.indexOf('parseArgs(args, "resolve"'));
    assert.ok(resolve.indexOf('FEATURE_DISABLED') < resolve.indexOf('openSession('), 'resolve: gate before the session');
  });
  test('identities: T-2 and the T-3 list read-only; writes use the Firestore-only destructive set', () => {
    assert.match(ops, /runChildExport[\s\S]*?openSession\(a\["--project"\] \?\? "", "READ_ONLY", io\)/);
    assert.equal((ops.match(/openSession\(a\["--project"\] \?\? "", "DESTRUCTIVE", io, \{ required: REMEDIATION_REQUIRED \}\)/g) ?? []).length, 2);
    assert.doesNotMatch(strip(ops), /DESTRUCTIVE_REQUIRED|deleteUser|updateUser|createUser/);
  });
  test('the support export is the in-app export; support decisions need the operator evidence file', () => {
    assert.match(ops, /buildChildExport\(/);
    assert.equal((ops.match(/requireEvidence\(s, io, /g) ?? []).length, 3, 'every tool checks its evidence file');
    assert.match(read(`${FN}/commands/childLifecycle.ts`), /if \(!EVIDENCE_REF\.test\(evidenceRef\)\) throw new Error/);
  });
  test('MR-RT-1: every category reads the next page after its cursor and moves it only after the page', () => {
    assert.match(retention, /const cursor = await readCursor\(db, category\);\n\s*const candidates = \(await pageQuery\(db, category, cutoff, cursor, limit\)\.get\(\)\)\.docs;/);
    const loop = retention.slice(retention.indexOf('const cursor = await readCursor('), retention.indexOf('async function judge('));
    assert.ok(loop.indexOf('await advanceCursor(db, category, candidates, limit, nowMillis);') > loop.indexOf('for (const d of candidates)'), 'the cursor moves after the page');
    assert.doesNotMatch(strip(retention), /\.limit\(limit\)\.get\(\)/, 'no first-page-only selection remains');
    assert.match(tick, /const childRetention = await runChildRetention\(\{ db: deps\.db, clock: deps\.clock \}\);/, 'the tick passes no limit, policy or seam');
  });
  test('CM-S5-01: the intent and lock precede the remote write; OCCURRED only on readback; the lock goes only after the resolution', () => {
    const j = ops.slice(ops.indexOf('async function journaled('), ops.indexOf('async function reconcile('));
    const at = (t) => { const i = j.indexOf(t); assert.ok(i > 0, t); return i; };
    assert.ok(at('const op = beginOperation(s, io, clock, fields);') < at('const call = () => write(op.operationId, () => {'), 'intent before the write');
    assert.ok(at('outcome = await (seams.remoteOutcome ? seams.remoteOutcome(call) : call());') < at('rb = await readBack(s, op);'), 'readback after the write call returned');
    assert.ok(at('await withJournal(s, io, seams, op.operationId,') < at('releaseLock(s, op);'), 'lock released after the journal change');
    assert.equal((strip(j).match(/remoteWrites: "OCCURRED"/g) ?? []).length, 1, 'OCCURRED only from a confirmed readback');
    assert.match(j, /rb\?\.readback === "CONFIRMED"\n\s*\? \{[^\n]*remoteWrites: "OCCURRED", readback: "CONFIRMED", basis: "READBACK" \}/);
    assert.match(j, /: !queued\n\s*\? \{[^\n]*remoteWrites: "NONE"[^\n]*basis: "NO_WRITE_QUEUED" \}\n\s*: null;/, 'a run reaches NONE only when no attempt queued a write (CM-WPA-OPS-01)');
    const begin = ops.slice(ops.indexOf('function beginOperation('), ops.indexOf('function readOperation('));
    assert.ok(begin.indexOf('nodeFs.openSync(lock, "wx")') < begin.indexOf('writeProtected(s, io, `${operationId}${OPERATION_SUFFIX}`'), 'exclusive subject lock first');
    assert.match(begin, /if \(\(err as \{ code\?: string \}\)\.code === "EEXIST"\) throw new CliExit\(2, "SUBJECT_BUSY"/);
  });
  test('CM-S5-03: an inconclusive run or reconcile keeps the journal unresolved and the lock held; reconcile reads Firestore only', () => {
    const j = ops.slice(ops.indexOf('async function journaled('), ops.indexOf('async function reconcile('));
    const at = (t) => { const i = j.indexOf(t); assert.ok(i > 0, t); return i; };
    assert.match(j, /current\.resolution === null && resolution !== null \? \{ \.\.\.current, resolution \} : \{ \.\.\.current, observations: \[\.\.\.current\.observations, seen\] \},/, 'an unconfirmed write is an observation, not a resolution; a resolved journal only gains it');
    assert.ok(at('if (resolved === null) {') < at('return 3;') && at('return 3;') < at('releaseLock(s, op);'), 'the inconclusive branch returns before the lock release');
    assert.equal((j.match(/releaseLock\(/g) ?? []).length, 1);
    const r = ops.slice(ops.indexOf('async function reconcile('), ops.indexOf('// T-1 record-consent'));
    assert.equal((strip(r).match(/remoteWrites: "NONE"/g) ?? []).length, 1, 'reconcile has one NONE');
    assert.match(r, /else if \(!rb\.pristine\) reason = "SUBJECT_CHANGED";\n\s*else if \(anchorMillis === null \|\| rb\.serverTimeMillis - anchorMillis < settleMs\) reason = "NOT_SETTLED";\n\s*else return \{[^\n]*remoteWrites: "NONE", readback: "NOT_OBSERVED", basis: "SETTLED_ABSENCE" \} \};/, 'NONE only from settled absence after the conclusion record');
    assert.match(r, /if \(before\.resolution === null\) releaseLock\(s, after\);/, 'the lock goes only with a resolution made now');
    assert.ok(r.indexOf('if (after.resolution === null) {') < r.indexOf('releaseLock('), 'an unresolved reconcile returns before any lock release');
    assert.match(r, /openSession\(a\["--project"\] \?\? "", "READ_ONLY", io\)/, 'reconcile is read-only in Firestore');
    assert.match(ops, /export const SETTLE_MS = 3_600_000;/);
    const rb = ops.slice(ops.indexOf('async function readBack('), ops.indexOf('/** Shared outer shape'));
    assert.equal((rb.match(/\{ readOnly: true \}/g) ?? []).length, 2, 'readbacks are read-only transactions');
  });
  test('CM-S5-04: the request names the child account; deletion removes it; remainingReferences and V5r look for it', () => {
    assert.match(read(`${FN}/persistence/paths.ts`), /export const SUPPORT_REQUEST_CHILD_UID = "supportExportRequest\.childUid";/);
    assert.match(access, /const \{ childUid \} = await authorize\(tx, deps, actor\.uid, request\.childRef\);/);
    const del = read(`${FN}/persistence/accountDeletion.ts`);
    assert.ok(del.includes('await scrub(db.collection(paths.usersCollection).where(SUPPORT_REQUEST_CHILD_UID, "==", uid), () => ({ [SUPPORT_REQUEST_FIELD]: FieldValue.delete() }));'), 'deletion removes the request');
    assert.ok(del.includes('await add(db.collection(paths.usersCollection).where(SUPPORT_REQUEST_CHILD_UID, "==", uid));'), 'remainingReferences finds it');
    assert.ok(read(`${FN}/ops/accountStatus.ts`).includes('anyQ("V5r", "users", "supportExportRequest.childUid")'), 'verify V5r checks it');
    assert.match(ops, /req\.childUid !== child\.uid\) throw new CliExit\(3, "REQUEST_MISMATCH"\);/);
  });
  test('CM-S5-01: T-1 and T-3 write only through the journal, with the operation id', () => {
    assert.equal((ops.match(/return journaled\(s, io, seams, head, /g) ?? []).length, 2);
    assert.match(ops, /recordConsentGrant\(\{ db: s\.db, clock, consent: policy \}, consentRef, method, evidenceRef, operationId, onWriteQueued\)/);
    assert.match(ops, /resolveAdulthoodSupport\(\{ db: s\.db, clock, [^\n]*\}, uid, decision, evidenceRef, operationId, onWriteQueued\)/);
    assert.equal((strip(ops).match(/recordConsentGrant\(|resolveAdulthoodSupport\(/g) ?? []).length, 2, 'no unjournaled call');
    assert.match(read(`${FN}/ops/recordConsent.ts`), /tx\.update\(ref, \{ state: "GRANTED", [^\n]*\.\.\.\(operationId !== null \? \{ operationId \} : \{\}\) \}\);/);
    const replace = ops.slice(ops.indexOf('function replaceOperation('), ops.indexOf('function releaseLock('));
    assert.match(replace, /throw new Error\("operation journal is append-only"\)/);
  });
  test('CM-WPA-OPS-01: settlement uses server read times only; NONE needs the run\'s conclusion record; journal changes are mutex-guarded', () => {
    const rec = ops.slice(ops.indexOf('async function reconcile('), ops.indexOf('// T-1 record-consent'));
    assert.match(rec, /rb\.serverTimeMillis - anchorMillis < settleMs/, 'settlement compares Firestore read times');
    assert.doesNotMatch(ops, /Date\.parse\(op\.intentAt\)|intentAt\) >= SETTLE_MS/, 'never the operator clock against the intent');
    assert.doesNotMatch(rec, /clock\.nowMillis\(\)\s*-/, 'no wall-clock subtraction in reconcile');
    assert.match(rec, /if \(!concluded\) reason = "NO_CONCLUSION_EVIDENCE";/, 'no NONE without the run\'s conclusion record');
    const anchor = ops.slice(ops.indexOf('function settlementAnchor('), ops.indexOf('async function reconcile('));
    assert.match(anchor, /o\.by === "RUN" && o\.concluded === true/);
    const rb = ops.slice(ops.indexOf('async function readBack('), ops.indexOf('/** Shared outer shape'));
    assert.equal((rb.match(/serverTimeMillis = d\.readTime\.toMillis\(\);/g) ?? []).length, 2, 'server time from the snapshot read time');
    assert.equal((strip(ops).match(/replaceOperation\(/g) ?? []).length, 2, 'one definition and one call, inside withJournal');
    const wj = ops.slice(ops.indexOf('async function withJournal('), ops.indexOf('/** Shared outer shape'));
    assert.match(wj, /nodeFs\.openSync\(mutex, "wx"\)/, 'exclusive mutex');
    assert.match(wj, /const current = readOperation\(s, io, operationPath\(s, operationId\)\);\n\s*const next = await change\(current\);\n\s*if \(next !== null\) replaceOperation\(s, io, current, next\);/, 'the change is derived from, and checked against, the copy re-read inside the mutex');
    assert.doesNotMatch(ops, /forceNone|manualUnlock|--force/, 'Alternative A: no override');
  });
  test('GAI-WPA-01: only the journaled writers set an operation marker, each calls onWriteQueued before queuing, and no user or consent document is fully overwritten without its data', () => {
    const files = fs.readdirSync(path.join(root, FN), { recursive: true }).map(String).filter((f) => f.endsWith('.ts'));
    const writers = files.filter((f) => /\b(adulthoodOperationId|operationId)\s*[:}]/.test(strip(read(`${FN}/${f}`))) && !/^ops[\\/](childOps|boundDeletion|accountStatus|statusCli)\.ts$/.test(f));
    assert.deepEqual(writers.map((f) => f.replace(/\\/g, '/')).sort(), ['commands/childLifecycle.ts', 'ops/recordConsent.ts'], 'marker writers');
    for (const f of files) assert.doesNotMatch(read(`${FN}/${f}`), /(adulthoodOperationId|[^.]operationId)\s*:\s*(FieldValue\.delete\(\)|null)/, `${f}: never clears a marker`);
    const consent = read(`${FN}/ops/recordConsent.ts`);
    assert.equal((consent.match(/onWriteQueued\?\.\(\);\n\s*tx\.update\(/g) ?? []).length, 2, 'T-1: before both writes');
    const life = read(`${FN}/commands/childLifecycle.ts`);
    const sup = life.slice(life.indexOf('export async function resolveAdulthoodSupport('));
    assert.ok(sup.indexOf('onWriteQueued?.();') > 0 && sup.indexOf('onWriteQueued?.();') < sup.indexOf('tx.update(') && sup.indexOf('onWriteQueued?.();') < sup.indexOf('writeRelease('), 'T-3: before any write');
    const fullSets = [];
    for (const f of files) {
      const src = read(`${FN}/${f}`);
      for (const m of src.matchAll(/tx\.set\(\s*db\.doc\(paths\.(user|consent)\([^)]*\)\),([^;]*);/g)) if (!/\{ merge: true \}/.test(m[2])) fullSets.push(`${f.replace(/\\/g, '/')}:${m[2].trim().slice(0, 40)}`);
    }
    assert.deepEqual(fullSets.sort(), ['commands/accountDelete.ts:userData)', 'commands/children.ts:{ ...(userSnap?.exists ? userSnap.data()', 'persistence/lifecycleStore.ts:{\n    ...w.userData,\n    ownedFamilyId: '], 'the only full user-document writes keep the existing data');
    assert.match(read(`${FN}/commands/accountDelete.ts`), /const userData = \{ \.\.\.\(user\?\.exists \? user\.data\(\) : \{\}\), accountDeletionRequestedAt: now \};/);
  });
  test('CM-S5-02: the request callable checks its flag first, then verified email, recent sign-in and guardian authority', () => {
    const h = access.slice(access.indexOf('export function childrenRequestSupportExportHandler('));
    const first = h.slice(h.indexOf('=> {') + 4).trim().split('\n')[0];
    assert.equal(first, 'if (!featuresOf(deps).parentalExportSupport) throw new DomainError("SUPPORT_EXPORT_UNAVAILABLE");');
    const at = (t) => { const i = h.indexOf(t); assert.ok(i > 0, t); return i; };
    assert.ok(at('requireVerifiedEmail(actor);') < at('if (authTime === undefined || !isRecentAuth(authTime, nowMillis)) throw new DomainError("RECENT_SIGN_IN_REQUIRED");'));
    assert.ok(at('RECENT_SIGN_IN_REQUIRED') < at('await authorize(tx, deps, actor.uid, request.childRef);'));
    assert.ok(at('await authorize(tx, deps, actor.uid, request.childRef);') < at('tx.set('), 'authority before the request is stored');
    assert.match(index, /export const childrenRequestSupportExport = onCall\(CALLABLE, \(request\) => runCallable\("children\.requestSupportExport", request, childrenRequestSupportExportHandler\(childrenDeps\)\)\);/);
  });
  test('CM-S5-02: the tool checks the request, then guardian authority, then spends the request once before the file', () => {
    const t2 = ops.slice(ops.indexOf('export async function runChildExport('), ops.indexOf('export async function runAdulthoodSupport('));
    const at = (t) => { const i = t2.indexOf(t); assert.ok(i > 0, t); return i; };
    assert.ok(at('if (!req || req.requestRef !== requestRef) throw new CliExit(3, "REQUEST_NOT_FOUND");') < at('exported = await buildChildExport('));
    assert.ok(at('throw new CliExit(3, "REQUEST_EXPIRED");') < at('exported = await buildChildExport('));
    assert.ok(at('throw new CliExit(3, "REQUEST_MISMATCH");') < at('exported = await buildChildExport('));
    assert.ok(at('exported = await buildChildExport(') < at('writeProtected(s, io, `${requestRef}${FULFILLED_SUFFIX}`'));
    assert.ok(at('writeProtected(s, io, `${requestRef}${FULFILLED_SUFFIX}`') < at('file = writeProtected(s, io, `${exportId}${EXPORT_SUFFIX}`'));
    assert.match(t2, /requireEvidence\(s, io, evidenceRef\);/);
  });
  test('MR-RT-1: the scans are single-field (no composite index) and cover all seven categories', () => {
    const scans = cursors.slice(cursors.indexOf('export const SCANS'), cursors.indexOf('export interface CursorKey'));
    const names = [...scans.matchAll(/^\s*(\w+): \{ collection:/gm)].map((m) => m[1]).sort();
    assert.deepEqual(names, ['consentSkeletons', 'deadSetupCodes', 'expiredPendingConsents', 'inertRegistrations', 'teensWithoutFamily', 'unactivatedChildAccounts', 'under13Cascade']);
    for (const m of scans.matchAll(/collection: paths\.usersCollection, [^\n]*userKeyed: (\w+)/g)) assert.equal(m[1], 'true', 'users scans are user-keyed (cursor privacy)');
  });
});
