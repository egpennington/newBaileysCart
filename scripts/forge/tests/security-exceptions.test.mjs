// Security gate boundary tests. BC-SEC-REMEDIATE-01 (no exceptions) plus BC-SEC-NPM-DEC01 (one pinned,
// time-boxed, advisory-scoped tar exception; PL Track 3 authorization 2026-12-02), renewed with its
// scope unchanged by BC-SEC-NPM-DEC02 (PL authorization 2026-12-04) until 2027-01-15T00:00:00Z.
//
// BC-SEC-NPM-DEC03 (PL authorization 2026-12-05) amends DEC02 by exactly one HIGH advisory, GHSA-9239-v992-p74f,
// with the same scope and expiry. Fixture npm-audit-bc-sec-npm-dec03.json is the real full audit after the
// minimatch 11.0.10 lockfile fix (npm 10.9.9 / Node 22, 2026-12-05): tar is the only finding, with the DEC02
// advisories plus GHSA-9239-v992-p74f (20). It is DEC03's POSITIVE control.
// BC-SEC-NPM-DEC04 (PL authorization 2026-12-08) amends DEC03 by exactly two HIGH advisories, GHSA-343g-5v7x-x325
// and GHSA-5qxq-cgm8-6j7r (published 2026-12-07), with the same scope and expiry. Fixture
// npm-audit-bc-sec-npm-dec04.json is the real full audit of the unchanged lockfile (npm 10.9.9 / Node 22,
// 2026-12-08): tar is the only finding, with the DEC03 advisories plus those two (22). It is DEC04's POSITIVE control.
// BC-SEC-NPM-DEC02 fixture (real full npm audit, npm 10.9.9 / Node 22, 2026-12-04):
//   - npm-audit-bc-sec-npm-dec02.json: the same lockfile at renewal. It must name exactly the same 19
//     tar@7.5.24 advisories as the DEC01 fixture (no new advisory at renewal) and pass before the expiry.
// BC-SEC-NPM-DEC01 fixtures (real full npm audits, npm 10.9.9 / Node 22, 2026-12-02):
//   - npm-audit-bc-sec-npm-dec01.json: the remediated lockfile (tar 7.5.24, 18 HIGH + 1 MODERATE
//     advisories, nothing else). It is the exception's POSITIVE control: passes before the expiry.
//   - npm-audit-bc-sec-npm-dec01-before.json: develop c377c64 (cross-spawn, websocket-driver CRITICAL;
//     ws, tar 7.5.22 HIGH incl. GHSA-ph3c-p786-j4rp). NEGATIVE control: every finding must block.
// The exception's clock is injected through evaluate(audit, lock, now) only.
//
// Part 1 exercises scripts/check-npm-audit.mjs:
//   - fixtures/npm-audit-bc-sec-remediate-01.json is the real full npm audit of the remediated
//     backend/functions tree (2026-11-19, npm 10.9.9 / Node 22): zero findings, so it passes;
//   - fixtures/npm-audit-bc-sec-forge-22.json is the real report recorded on 2026-11-17, while the
//     picomatch advisory GHSA-fc5q-39xc-vjpf was still published (10 HIGH findings). It was the
//     exception's positive case and is now the negative control: it must FAIL.
// Part 2 runs scripts/check-osv-exceptions.mjs, unmodified, against a temporary copy of the
// repository files it inspects, mutating one thing per negative test. The allowlist is empty, so
// re-adding any retired exception (or any scanner configuration file) must fail.
// Nothing here depends on the clock: no exception expires because none exists.
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { APPROVED, InspectionError, evaluate } from '../../check-npm-audit.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');
const fixturePath = name => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const CLEAN = JSON.parse(fs.readFileSync(fixturePath('npm-audit-bc-sec-remediate-01.json'), 'utf8'));
const PICOMATCH = JSON.parse(fs.readFileSync(fixturePath('npm-audit-bc-sec-forge-22.json'), 'utf8'));
const DEC01 = JSON.parse(fs.readFileSync(fixturePath('npm-audit-bc-sec-npm-dec01.json'), 'utf8'));
const DEC02 = JSON.parse(fs.readFileSync(fixturePath('npm-audit-bc-sec-npm-dec02.json'), 'utf8'));
const DEC03 = JSON.parse(fs.readFileSync(fixturePath('npm-audit-bc-sec-npm-dec03.json'), 'utf8'));
const DEC03_ADDED = 'GHSA-9239-v992-p74f';
const DEC04 = JSON.parse(fs.readFileSync(fixturePath('npm-audit-bc-sec-npm-dec04.json'), 'utf8'));
const DEC04_ADDED = Object.freeze(['GHSA-343g-5v7x-x325', 'GHSA-5qxq-cgm8-6j7r']);
const PRE_DEC04 = id => !DEC04_ADDED.includes(id);
const BEFORE = JSON.parse(fs.readFileSync(fixturePath('npm-audit-bc-sec-npm-dec01-before.json'), 'utf8'));
const LOCK = JSON.parse(read('backend/functions/package-lock.json'));
const clone = o => JSON.parse(JSON.stringify(o));
const UNTIL = Date.parse(APPROVED.until);
const BEFORE_EXPIRY = UNTIL - 86400000;

/** Recount metadata after a mutation so only the intended change is under test. */
function recount(a) {
  const m = { info: 0, low: 0, moderate: 0, high: 0, critical: 0 };
  for (const v of Object.values(a.vulnerabilities)) m[v.severity]++;
  a.metadata.vulnerabilities = { ...m, total: Object.keys(a.vulnerabilities).length };
  return a;
}
const advisory = (id, name, severity) => ({ source: 1, name, dependency: name, title: 't', url: `https://github.com/advisories/${id}`, severity, cwe: [], range: '*' });
const finding = (name, severity, id) => ({ name, severity, isDirect: true, via: [advisory(id, name, severity)], effects: [], range: '*', nodes: [`node_modules/${name}`], fixAvailable: false });
const withFinding = (name, severity, id) => { const a = clone(CLEAN); a.vulnerabilities[name] = finding(name, severity, id); return recount(a); };
const violationsOf = (audit, lock = LOCK, now = BEFORE_EXPIRY) => evaluate(audit, lock, now).violations;

describe('check-npm-audit: retired exceptions stay retired', () => {
  test('a report with zero findings passes', () => {
    const r = evaluate(CLEAN, LOCK, BEFORE_EXPIRY);
    assert.deepEqual(r.violations, []);
    assert.deepEqual(r.nonBlocking, []);
    assert.match(r.summary, /total=0 \| excepted HIGH=0/);
  });
  test('negative control: the 2026-11-17 picomatch report (formerly excepted) now fails on all 10 HIGH findings', () => {
    const v = violationsOf(PICOMATCH);
    assert.equal(v.length, 10, v.join('\n'));
    for (const n of ['anymatch', 'chokidar', 'fdir', 'firebase-tools', 'node-gyp', 'picomatch', 're2', 'readdirp', 'superstatic', 'tinyglobby']) {
      assert.ok(v.some(x => x.startsWith(`${n}: HIGH finding`)), `${n} must block`);
    }
  });
  test('the formerly approved advisory on a development-only package blocks', () => {
    assert.match(violationsOf(withFinding('picomatch', 'high', 'GHSA-fc5q-39xc-vjpf')).join('\n'), /picomatch: HIGH finding not explained by the BC-SEC-NPM-DEC04 advisories \(via GHSA-fc5q-39xc-vjpf/);
  });
});

describe('check-npm-audit: BC-SEC-NPM-DEC04 pinned exception (DEC03 plus two advisories, same scope and expiry)', () => {
  const lockWith = edit => { const l = clone(LOCK); edit(l.packages); return l; };
  const tarFinding = a => a.vulnerabilities.tar;
  test('the policy is frozen and exact: BC-SEC-NPM-DEC04, 21 HIGH tar advisories, tar@7.5.24, firebase-tools, 2027-01-15', () => {
    assert.ok(Object.isFrozen(APPROVED) && Object.isFrozen(APPROVED.ids) && Object.isFrozen(APPROVED.devRoots));
    assert.equal(APPROVED.ids.length, 21);
    assert.equal(new Set(APPROVED.ids).size, 21);
    assert.ok(APPROVED.ids.includes(DEC03_ADDED));
    for (const id of DEC04_ADDED) assert.ok(APPROVED.ids.includes(id), id);
    assert.equal(APPROVED.package, 'tar');
    assert.equal(APPROVED.version, '7.5.24');
    assert.equal(APPROVED.severity, 'high');
    assert.equal(APPROVED.decision, 'BC-SEC-NPM-DEC04');
    assert.equal(APPROVED.until, '2027-01-15T00:00:00Z', 'DEC03 and DEC04 do not extend the expiry');
    assert.deepEqual([...APPROVED.devRoots], ['firebase-tools']);
    assert.ok(!APPROVED.ids.includes('GHSA-ph3c-p786-j4rp'), 'the advisory fixed by 7.5.24 is not excepted');
    assert.ok(!APPROVED.ids.includes('GHSA-p96f-8xj2-g85p'), 'the MODERATE advisory is non-blocking, not excepted');
  });
  test('POSITIVE: the real remediated audit passes before the expiry, excepting exactly the tar finding', () => {
    const r = evaluate(DEC01, LOCK, BEFORE_EXPIRY);
    assert.deepEqual(r.violations, []);
    assert.deepEqual(r.excepted.map(e => e.name), ['tar']);
    assert.deepEqual(r.excepted[0].nodes, ['node_modules/tar']);
    const blocking = tarFinding(DEC01).via.filter(v => v.severity === 'high').map(v => v.url.split('/').pop()).sort();
    assert.deepEqual(blocking, APPROVED.ids.filter(id => id !== DEC03_ADDED && PRE_DEC04(id)).sort(), 'the DEC01 audit names the 18 DEC02 advisories');
    assert.match(r.summary, /excepted HIGH=1 under BC-SEC-NPM-DEC04 \(tar@7\.5\.24, 21 advisories/);
  });
  test('POSITIVE (DEC02 renewal): the real 2026-12-04 audit names exactly the DEC01 advisories and passes before the expiry', () => {
    const ids = a => tarFinding(a).via.map(v => `${v.severity} ${v.url.split('/').pop()}`).sort();
    assert.deepEqual(Object.keys(DEC02.vulnerabilities), ['tar'], 'tar is the only finding at renewal');
    assert.deepEqual(ids(DEC02), ids(DEC01), 'no advisory was added, removed or re-rated since DEC01');
    assert.equal(ids(DEC02).length, 19);
    const r = evaluate(DEC02, LOCK, BEFORE_EXPIRY);
    assert.deepEqual(r.violations, []);
    assert.deepEqual(r.excepted.map(e => e.name), ['tar']);
  });
  test('POSITIVE (DEC03): the real 2026-12-05 audit has only tar, exactly the DEC02 advisories plus GHSA-9239-v992-p74f, and passes', () => {
    const ids = a => tarFinding(a).via.map(v => `${v.severity} ${v.url.split('/').pop()}`).sort();
    assert.deepEqual(Object.keys(DEC03.vulnerabilities), ['tar'], 'minimatch is fixed, not excepted; tar is the only finding');
    const added = ids(DEC03).filter(x => !ids(DEC02).includes(x));
    assert.deepEqual(added, [`high ${DEC03_ADDED}`], 'exactly one advisory was added since DEC02');
    assert.deepEqual(ids(DEC02).filter(x => !ids(DEC03).includes(x)), [], 'none was removed or re-rated');
    const blocking = tarFinding(DEC03).via.filter(v => v.severity === 'high').map(v => v.url.split('/').pop()).sort();
    assert.deepEqual(blocking, APPROVED.ids.filter(PRE_DEC04).sort(), 'the DEC03 audit names the 19 DEC03 HIGH advisories');
    const r = evaluate(DEC03, LOCK, BEFORE_EXPIRY);
    assert.deepEqual(r.violations, []);
    assert.deepEqual(r.excepted.map(e => e.name), ['tar']);
  });
  test('DEC03 changes the allowlist by exactly one id: the DEC02 18 are all still present', () => {
    const dec02High = tarFinding(DEC02).via.filter(v => v.severity === 'high').map(v => v.url.split('/').pop()).sort();
    assert.deepEqual(APPROVED.ids.filter(id => id !== DEC03_ADDED && PRE_DEC04(id)).sort(), dec02High);
  });
  test('POSITIVE (DEC04): the real 2026-12-08 audit has only tar, exactly the DEC03 advisories plus the two DEC04 ids, and passes', () => {
    const ids = a => tarFinding(a).via.map(v => `${v.severity} ${v.url.split('/').pop()}`).sort();
    assert.deepEqual(Object.keys(DEC04.vulnerabilities), ['tar'], 'tar is the only finding');
    assert.deepEqual(ids(DEC04).filter(x => !ids(DEC03).includes(x)), DEC04_ADDED.map(id => `high ${id}`).sort(), 'exactly two advisories were added since DEC03');
    assert.deepEqual(ids(DEC03).filter(x => !ids(DEC04).includes(x)), [], 'none was removed or re-rated');
    const blocking = tarFinding(DEC04).via.filter(v => v.severity === 'high').map(v => v.url.split('/').pop()).sort();
    assert.deepEqual(blocking, [...APPROVED.ids].sort(), 'the audit and the allowlist name the same 21 HIGH advisories');
    const r = evaluate(DEC04, LOCK, BEFORE_EXPIRY);
    assert.deepEqual(r.violations, []);
    assert.deepEqual(r.excepted.map(e => e.name), ['tar']);
    assert.deepEqual(r.excepted[0].nodes, ['node_modules/tar']);
  });
  test('DEC04 changes the allowlist by exactly two ids: the DEC03 19 are all still present', () => {
    const dec03High = tarFinding(DEC03).via.filter(v => v.severity === 'high').map(v => v.url.split('/').pop()).sort();
    assert.deepEqual(APPROVED.ids.filter(PRE_DEC04).sort(), dec03High);
  });
  for (const id of DEC04_ADDED) {
    test(`NC (DEC04): ${id} re-rated CRITICAL is never excepted`, () => {
      const a = clone(DEC04);
      const v = tarFinding(a).via.find(x => x.url.endsWith(id));
      v.severity = 'critical';
      tarFinding(a).severity = 'critical';
      assert.match(violationsOf(recount(a)).join('\n'), /tar: CRITICAL finding \(never excepted\)/);
    });
  }
  test('NC (DEC04): the pre-DEC04 allowlist would block the real 2026-12-08 audit (the two ids are what the gate excepts)', () => {
    const a = clone(DEC04);
    tarFinding(a).via.push({ ...tarFinding(a).via[0], source: 9999998, url: 'https://github.com/advisories/GHSA-2222-3333-5555' });
    assert.match(violationsOf(a).join('\n'), /tar: HIGH finding not explained by the BC-SEC-NPM-DEC04 advisories/);
  });
  test('NC (DEC03): the new advisory re-rated CRITICAL is never excepted', () => {
    const a = clone(DEC03);
    const v = tarFinding(a).via.find(x => x.url.endsWith(DEC03_ADDED));
    v.severity = 'critical';
    tarFinding(a).severity = 'critical';
    assert.match(violationsOf(recount(a)).join('\n'), /tar: CRITICAL finding \(never excepted\)/);
  });
  test('renewal boundary: at the retired DEC01 expiry instant (2026-12-16) the renewed exception still holds', () => {
    assert.deepEqual(violationsOf(DEC02, LOCK, Date.parse('2026-12-16T00:00:00Z')), []);
  });
  test('NC expiry: one millisecond before the expiry passes; at the expiry instant the gate fails', () => {
    assert.deepEqual(violationsOf(DEC02, LOCK, UNTIL - 1), []);
    assert.deepEqual(violationsOf(DEC03, LOCK, UNTIL - 1), []);
    assert.deepEqual(violationsOf(DEC04, LOCK, UNTIL - 1), []);
    assert.match(violationsOf(DEC04, LOCK, UNTIL).join('\n'), /exception BC-SEC-NPM-DEC04 expired at 2027-01-15T00:00:00Z/);
    assert.match(violationsOf(DEC03, LOCK, UNTIL).join('\n'), /exception BC-SEC-NPM-DEC04 expired at 2027-01-15T00:00:00Z/);
    assert.match(violationsOf(DEC02, LOCK, UNTIL).join('\n'), /exception BC-SEC-NPM-DEC04 expired at 2027-01-15T00:00:00Z/);
    assert.match(violationsOf(DEC01, LOCK, UNTIL).join('\n'), /exception BC-SEC-NPM-DEC04 expired at 2027-01-15T00:00:00Z/);
  });
  test('NC expiry: one day after the expiry the gate fails and excepts nothing', () => {
    const r = evaluate(DEC01, LOCK, UNTIL + 86400000);
    assert.equal(r.violations.length, 1);
    assert.deepEqual(r.excepted, []);
    assert.match(r.summary, /EXPIRED/);
  });
  test('NC new advisory: an unlisted HIGH tar advisory blocks', () => {
    const a = clone(DEC01);
    tarFinding(a).via.push({ ...tarFinding(a).via[0], source: 9999999, url: 'https://github.com/advisories/GHSA-2222-3333-4444' });
    assert.match(violationsOf(a).join('\n'), /tar: HIGH finding not explained by the BC-SEC-NPM-DEC04 advisories/);
  });
  test('NC unpatched tar: the advisory fixed in 7.5.24 (GHSA-ph3c-p786-j4rp) is not excepted', () => {
    const a = clone(DEC01);
    tarFinding(a).via.push({ ...tarFinding(a).via[0], source: 9999998, url: 'https://github.com/advisories/GHSA-ph3c-p786-j4rp' });
    assert.match(violationsOf(a).join('\n'), /tar: HIGH finding not explained/);
  });
  test('NC critical: a listed advisory re-rated CRITICAL blocks (never excepted)', () => {
    const a = clone(DEC01);
    tarFinding(a).severity = 'critical';
    tarFinding(a).via[0].severity = 'critical';
    assert.match(violationsOf(recount(a)).join('\n'), /tar: CRITICAL finding \(never excepted\)/);
  });
  test('NC other package: a listed advisory id on a package other than tar blocks', () => {
    const a = clone(DEC01);
    a.vulnerabilities.ajv = { ...finding('ajv', 'high', APPROVED.ids[0]), isDirect: false };
    assert.match(violationsOf(recount(a)).join('\n'), /ajv: HIGH finding not explained/);
  });
  test('NC production path: a production package carrying a listed tar advisory never qualifies', () => {
    const a = clone(DEC01);
    a.vulnerabilities['websocket-driver'] = { ...finding('websocket-driver', 'high', APPROVED.ids[0]), isDirect: false };
    assert.match(violationsOf(recount(a)).join('\n'), /websocket-driver: HIGH finding not explained/);
  });
  test('NC unexpected tar version: tar@7.5.22 in the lockfile voids the exception', () => {
    const l = lockWith(p => { p['node_modules/tar'].version = '7.5.22'; });
    assert.match(violationsOf(DEC01, l).join('\n'), /node_modules\/tar is tar@7\.5\.22; the exception covers only tar@7\.5\.24/);
  });
  test('NC unexpected tar version: tar@8.0.2 in the lockfile voids the exception', () => {
    const l = lockWith(p => { p['node_modules/tar'].version = '8.0.2'; });
    assert.match(violationsOf(DEC01, l).join('\n'), /is tar@8\.0\.2; the exception covers only tar@7\.5\.24/);
  });
  test('NC production flag: a tar node that is not dev-only blocks', () => {
    const l = lockWith(p => { delete p['node_modules/tar'].dev; });
    assert.match(violationsOf(DEC01, l).join('\n'), /node_modules\/tar is not development-only/);
  });
  test('NC production path: tar reachable through a production dependency (firebase-admin) blocks', () => {
    const l = lockWith(p => { p['node_modules/firebase-admin'].dependencies = { ...p['node_modules/firebase-admin'].dependencies, tar: '^7.5.21' }; });
    assert.match(violationsOf(DEC01, l).join('\n'), /node_modules\/tar is reachable through [^(]*firebase-admin[^(]*\(only firebase-tools is approved\)/);
  });
  test('NC production path: tar as a direct root dependency blocks', () => {
    const l = lockWith(p => { p[''].dependencies = { ...p[''].dependencies, tar: '7.5.24' }; });
    assert.match(violationsOf(DEC01, l).join('\n'), /reachable through tar/);
  });
  test('NC dev root moved: firebase-tools as a production dependency fails closed', () => {
    const l = lockWith(p => { p[''].dependencies = { ...p[''].dependencies, 'firebase-tools': '15.34.1' }; });
    assert.throws(() => evaluate(DEC01, l, BEFORE_EXPIRY), /approved development root firebase-tools is also a production dependency/);
  });
  test('NC dev root missing: firebase-tools not a root devDependency fails closed', () => {
    const l = lockWith(p => { delete p[''].devDependencies['firebase-tools']; });
    assert.throws(() => evaluate(DEC01, l, BEFORE_EXPIRY), /approved development root firebase-tools is not a root devDependency/);
  });
  test('NEGATIVE: the real develop audit (before remediation) fails on all four findings', () => {
    const v = violationsOf(BEFORE);
    assert.equal(v.length, 4, v.join('\n'));
    for (const re of [/cross-spawn: CRITICAL/, /websocket-driver: CRITICAL/, /ws: HIGH finding not explained/, /tar: HIGH finding not explained/]) assert.match(v.join('\n'), re);
  });
  test('boundary: the MODERATE tar advisory (GHSA-p96f-8xj2-g85p) is non-blocking and not on the allowlist', () => {
    const via = tarFinding(DEC01).via.filter(v => v.severity === 'moderate').map(v => v.url.split('/').pop());
    assert.deepEqual(via, ['GHSA-p96f-8xj2-g85p']);
  });
});

describe('check-npm-audit: the blocking threshold is unchanged', () => {
  test('an unknown HIGH advisory blocks', () => assert.match(violationsOf(withFinding('ajv', 'high', 'GHSA-2222-3333-4444')).join('\n'), /ajv: HIGH finding/));
  test('a CRITICAL advisory blocks', () => assert.match(violationsOf(withFinding('typescript', 'critical', 'GHSA-2222-3333-5555')).join('\n'), /typescript: CRITICAL finding/));
  test('a HIGH finding reached only through a chain blocks', () => {
    const a = withFinding('picomatch', 'high', 'GHSA-2222-3333-8888');
    a.vulnerabilities.readdirp = { name: 'readdirp', severity: 'high', isDirect: false, via: ['picomatch'], effects: [], range: '*', nodes: ['node_modules/readdirp'], fixAvailable: false };
    assert.equal(violationsOf(recount(a)).length, 2);
  });
  test('boundary: a MODERATE advisory stays non-blocking (--audit-level=high threshold)', () => {
    const r = evaluate(withFinding('ajv', 'moderate', 'GHSA-2222-3333-7777'), LOCK);
    assert.deepEqual(r.violations, []);
    assert.deepEqual(r.nonBlocking.map(n => n.name), ['ajv']);
  });
  test('boundary: a LOW advisory stays non-blocking', () => assert.deepEqual(violationsOf(withFinding('ajv', 'low', 'GHSA-2222-3333-9999')), []));
});

describe('check-npm-audit: missing or malformed input fails closed', () => {
  const bad = {
    'not an object': null,
    'an npm error object': { error: { code: 'ENOTFOUND', summary: 'request failed' } },
    'report version 1': { ...clone(CLEAN), auditReportVersion: 1 },
    'no vulnerabilities object': (() => { const a = clone(CLEAN); delete a.vulnerabilities; return a; })(),
    'no metadata counts': (() => { const a = clone(CLEAN); delete a.metadata; return a; })(),
    'a count that does not match': (() => { const a = clone(PICOMATCH); a.metadata.vulnerabilities.high = 9; return a; })(),
    'a total that does not match': (() => { const a = clone(CLEAN); a.metadata.vulnerabilities.total = 1; return a; })(),
    'a hidden finding (counts zero, one finding present)': (() => { const a = clone(CLEAN); a.vulnerabilities.ajv = finding('ajv', 'high', 'GHSA-2222-3333-4444'); return a; })(),
    'an unknown via reference': (() => { const a = clone(PICOMATCH); a.vulnerabilities.anymatch.via = ['does-not-exist']; return a; })(),
    'a finding without nodes': (() => { const a = clone(PICOMATCH); delete a.vulnerabilities.picomatch.nodes; return a; })(),
    'an unknown severity': (() => { const a = clone(PICOMATCH); a.vulnerabilities.picomatch.severity = 'severe'; return a; })(),
    'a lower severity than its critical advisory': (() => { const a = clone(PICOMATCH); a.vulnerabilities.picomatch.via[0].severity = 'critical'; return a; })(),
  };
  for (const [name, a] of Object.entries(bad)) test(name, () => assert.throws(() => evaluate(a, LOCK), InspectionError));
  test('an unsupported lockfile', () => assert.throws(() => evaluate(CLEAN, { lockfileVersion: 1 }), InspectionError));
  test('a lockfile without a root entry', () => assert.throws(() => evaluate(CLEAN, { lockfileVersion: 3, packages: {} }), InspectionError));
});

describe('check-npm-audit: command line', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-sec-remediate-cli-'));
  const lock = path.join(root, 'backend/functions/package-lock.json');
  const run = (args, env) => spawnSync(process.execPath, [path.join(root, 'scripts/check-npm-audit.mjs'), ...args], { encoding: 'utf8', env: env || process.env });
  test('the remediated audit passes (exit 0)', () => { const r = run([fixturePath('npm-audit-bc-sec-remediate-01.json'), lock]); assert.equal(r.status, 0, r.stdout + r.stderr); });
  test('the picomatch report fails (exit 1)', () => { const r = run([fixturePath('npm-audit-bc-sec-forge-22.json'), lock]); assert.equal(r.status, 1, r.stdout + r.stderr); });
  for (const fixture of ['npm-audit-bc-sec-npm-dec01.json', 'npm-audit-bc-sec-npm-dec02.json', 'npm-audit-bc-sec-npm-dec03.json', 'npm-audit-bc-sec-npm-dec04.json']) {
    test(`the ${fixture} report passes before the BC-SEC-NPM-DEC04 expiry and fails after it (real clock)`, () => {
      const r = run([fixturePath(fixture), lock]);
      assert.equal(r.status, Date.now() < UNTIL ? 0 : 1, r.stdout + r.stderr);
    });
  }
  test('the develop (before) report fails (exit 1)', () => { const r = run([fixturePath('npm-audit-bc-sec-npm-dec01-before.json'), lock]); assert.equal(r.status, 1, r.stdout + r.stderr); });
  test('an empty report exits 2', () => {
    const f = path.join(tmp, 'empty.json'); fs.writeFileSync(f, '');
    assert.equal(run([f, lock]).status, 2);
  });
  test('a missing report exits 2', () => assert.equal(run([path.join(tmp, 'absent.json'), lock]).status, 2));
  test('a non-JSON report exits 2', () => {
    const f = path.join(tmp, 'text.json'); fs.writeFileSync(f, 'npm ERR! audit endpoint returned an error');
    assert.equal(run([f, lock]).status, 2);
  });
  test('wrong argument count exits 2', () => assert.equal(run([fixturePath('npm-audit-bc-sec-remediate-01.json')]).status, 2));
  test('the result does not depend on clock or environment', () => {
    const env = { ...process.env, TZ: 'Pacific/Kiritimati', FAKETIME: '2026-11-01', NOW: '2026-11-01' };
    assert.equal(run([fixturePath('npm-audit-bc-sec-forge-22.json'), lock], env).status, 1);
    assert.equal(run([fixturePath('npm-audit-bc-sec-remediate-01.json'), lock], env).status, 0);
  });
});

// ---- Part 2: scripts/check-osv-exceptions.mjs on a temporary repository copy ----
const TOML = 'backend/functions/osv-scanner.toml', WF = '.github/workflows/forge-wp00.yml', LOCKF = 'backend/functions/package-lock.json';
const OSV_FILES = ['scripts/check-osv-exceptions.mjs', WF, LOCKF, TOML];
const EVAL_STEP = 'Evaluate npm audit (BC-SEC-NPM-DEC04 pinned exception)';
const EVAL_STEP_RE = EVAL_STEP.replace(/[()/]/g, m => '\\' + m);

/** Copy the inspected files; `add` creates extra files (path -> text); `mutate` edits copied ones. */
function osvCheck({ mutate = {}, add = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-sec-remediate-osv-'));
  const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
  for (const rel of OSV_FILES) {
    let text = read(rel);
    if (mutate[rel]) {
      const next = mutate[rel](text);
      assert.notEqual(next, text, `mutation of ${rel} changed nothing`);
      text = next;
    }
    put(rel, text);
  }
  for (const [rel, text] of Object.entries(add)) put(rel, text);
  const r = spawnSync(process.execPath, [path.join(dir, 'scripts/check-osv-exceptions.mjs')], { encoding: 'utf8' });
  fs.rmSync(dir, { recursive: true, force: true });
  return { status: r.status, out: r.stdout + r.stderr };
}
const entry = (id, until, reason) => `[[IgnoredVulns]]\nid = "${id}"\nignoreUntil = ${until}\nreason = "${reason}"\n`;
const FUTURE = '2026-11-30T23:59:59Z';

describe('check-osv-exceptions: exactly the BC-SEC-NPM-DEC04 tar exception', () => {
  test('the scanner configuration lists exactly the 21 npm-gate ids plus the MODERATE tar advisory', () => {
    const ids = [...read(TOML).matchAll(/^id = "([^"]+)"$/gm)].map(m => m[1]).sort();
    assert.deepEqual(ids, [...APPROVED.ids, 'GHSA-p96f-8xj2-g85p'].sort());
    assert.equal([...read(TOML).matchAll(/^ignoreUntil = 2027-01-15T00:00:00Z\r?$/gm)].length, 22);
    assert.equal([...read(TOML).matchAll(/^reason = "BC-SEC-NPM-DEC04 \(amends DEC03\): tar 7\.5\.24 /gm)].length, 22);
  });
  test('the osv ceiling, the osv reason token and the npm gate name the same decision and instant', () => {
    const policy = read('scripts/check-osv-exceptions.mjs');
    assert.match(policy, /^const MAX_UNTIL = '2027-01-15T00:00:00Z';\r?$/m);
    assert.match(policy, /token: 'BC-SEC-NPM-DEC04'/);
    assert.equal(APPROVED.until, '2027-01-15T00:00:00Z');
    assert.equal(APPROVED.decision, 'BC-SEC-NPM-DEC04');
  });
  test('POSITIVE: the repository as committed passes with 22 scoped exceptions (before the expiry)', () => {
    const r = osvCheck();
    assert.equal(r.status, Date.now() < UNTIL ? 0 : 1, r.out);
    if (Date.now() < UNTIL) assert.match(r.out, /22 exception\(s\)/);
  });
  const negatives = {
    're-adding the retired glob exception': [{ add: { [TOML]: entry('GHSA-3g3m-2fjr-6pw4', FUTURE, 'WP03-S2 PILOT: glob@10.5.0 via rimraf and firebase-tools dev tree') } }, /GHSA-3g3m-2fjr-6pw4 is not on the approved allowlist/],
    're-adding the retired minimatch exception': [{ add: { [TOML]: entry('GHSA-g3hv-75wg-m249', FUTURE, 'WP03-S2 PILOT: minimatch 9.0.9 and the firebase-tools dev tree') } }, /GHSA-g3hv-75wg-m249 is not on the approved allowlist/],
    're-adding the retired picomatch exception': [{ add: { [TOML]: entry('GHSA-fc5q-39xc-vjpf', FUTURE, 'BC-SEC-FORGE-22 (GAI Option E): picomatch dev-only via firebase-tools') } }, /GHSA-fc5q-39xc-vjpf is not on the approved allowlist/],
    'an empty exception file': [{ add: { [TOML]: '# nothing\n' } }, /has no \[\[IgnoredVulns\]\] entries; delete the file instead/],
    'a package-wide override': [{ add: { [TOML]: '[[PackageOverrides]]\nname = "glob"\nignore = true\n' } }, /table not permitted/],
    'a scanner configuration file elsewhere': [{ add: { 'android/osv-scanner.toml': entry('GHSA-2222-3333-4444', FUTURE, 'a rogue configuration file outside backend/functions') } }, /unauthorized scanner configuration file: android\/osv-scanner\.toml/],
    'a dot-named scanner configuration file at the root': [{ add: { '.osv-scanner.toml': entry('GHSA-2222-3333-4444', FUTURE, 'a rogue configuration file at the repository root') } }, /unauthorized scanner configuration file: \.osv-scanner\.toml/],
    'a workflow pointing the scanner at a config file': [{ mutate: { [WF]: t => t.replace(/\.\/osv-scanner scan source(\r?\n)/, './osv-scanner scan source --config=x.toml$1') } }, /forbidden osv-scanner flag|command changed/],
    'the scan step allowed to fail': [{ mutate: { [WF]: t => t.replace(/(      - name: Scan lockfiles\r?\n)/, '$1        continue-on-error: true\n') } }, /has unexpected keys: continue-on-error/],
    'the policy step removed': [{ mutate: { [WF]: t => t.replace(/      - name: Verify security exception policy\r?\n        run: .*\r?\n/, '') } }, /step "Verify security exception policy" missing/],
    'npm audit limited to production dependencies': [{ mutate: { [WF]: t => t.replace('run: npm audit --json >', 'run: npm audit --omit=dev --json >') } }, /npm audit must audit the full tree/],
    'npm audit with a severity threshold': [{ mutate: { [WF]: t => t.replace('run: npm audit --json >', 'run: npm audit --audit-level=critical --json >') } }, /npm audit must audit the full tree/],
    'the evaluation step removed': [{ mutate: { [WF]: t => t.replace(new RegExp(`      - name: ${EVAL_STEP_RE}\\r?\\n        run: .*\\r?\\n`), '') } }, new RegExp(`step "${EVAL_STEP_RE}" missing from backend`)],
    'the evaluation step allowed to fail': [{ mutate: { [WF]: t => t.replace(new RegExp(`(      - name: ${EVAL_STEP_RE}\\r?\\n)`), '$1        continue-on-error: true\n') } }, /has unexpected keys: continue-on-error/],
    'the evaluation command changed': [{ mutate: { [WF]: t => t.replace('node ../../scripts/check-npm-audit.mjs "$RUNNER_TEMP/npm-audit.json" package-lock.json', 'node ../../scripts/check-npm-audit.mjs "$RUNNER_TEMP/npm-audit.json" package-lock.json || true') } }, /command changed/],
    'the old exception step name restored': [{ mutate: { [WF]: t => t.replace(EVAL_STEP, 'Evaluate npm audit (BC-SEC-FORGE-22 pinned exception)') } }, new RegExp(`step "${EVAL_STEP_RE}" missing from backend`)],
    'the no-exception step name restored': [{ mutate: { [WF]: t => t.replace(EVAL_STEP, 'Evaluate npm audit (HIGH/CRITICAL block, no exceptions)') } }, new RegExp(`step "${EVAL_STEP_RE}" missing from backend`)],
    'DEC02: an expiry one second later than the 2027-01-15 ceiling': [{ mutate: { [TOML]: t => t.replace('ignoreUntil = 2027-01-15T00:00:00Z', 'ignoreUntil = 2027-01-15T00:00:01Z') } }, /later than the approved ceiling 2027-01-15T00:00:00Z/],
    'DEC02: an already expired entry': [{ mutate: { [TOML]: t => t.replace('ignoreUntil = 2027-01-15T00:00:00Z', 'ignoreUntil = 2026-12-01T00:00:00Z') } }, /exception expired at 2026-12-01T00:00:00Z/],
    'DEC02: an entry without an expiry': [{ mutate: { [TOML]: t => t.replace(/ignoreUntil = 2027-01-15T00:00:00Z\r?\n/, '') } }, /missing required key ignoreUntil \(no permanent exceptions\)/],
    'DEC02: a reason that does not cite the decision': [{ mutate: { [TOML]: t => t.replace('reason = "BC-SEC-NPM-DEC04 (amends DEC03): tar', 'reason = "BC-SEC-NPM-DEC99: tar') } }, /must cite BC-SEC-NPM-DEC04/],
    'DEC03: a reason citing only the superseded BC-SEC-NPM-DEC02': [{ mutate: { [TOML]: t => t.replace('reason = "BC-SEC-NPM-DEC04 (amends DEC03): tar', 'reason = "BC-SEC-NPM-DEC02 (renews DEC01): tar') } }, /must cite BC-SEC-NPM-DEC04/],
    'DEC03: the superseded DEC02 step name restored': [{ mutate: { [WF]: t => t.replace(EVAL_STEP, 'Evaluate npm audit (BC-SEC-NPM-DEC02 pinned exception)') } }, new RegExp(`step "${EVAL_STEP_RE}" missing from backend`)],
    'DEC03: the new advisory entry dated past the ceiling': [{ mutate: { [TOML]: t => t.replace(/(id = "GHSA-9239-v992-p74f"\r?\nignoreUntil = )2027-01-15T00:00:00Z/, '$12027-01-15T00:00:01Z') } }, /later than the approved ceiling 2027-01-15T00:00:00Z/],
    'DEC04: a reason citing only the superseded BC-SEC-NPM-DEC03': [{ mutate: { [TOML]: t => t.replace('reason = "BC-SEC-NPM-DEC04 (amends DEC03): tar', 'reason = "BC-SEC-NPM-DEC03 (amends DEC02): tar') } }, /must cite BC-SEC-NPM-DEC04/],
    'DEC04: the superseded DEC03 step name restored': [{ mutate: { [WF]: t => t.replace(EVAL_STEP, 'Evaluate npm audit (BC-SEC-NPM-DEC03 pinned exception)') } }, new RegExp(`step "${EVAL_STEP_RE}" missing from backend`)],
    'DEC04: GHSA-343g-5v7x-x325 dated past the ceiling': [{ mutate: { [TOML]: t => t.replace(/(id = "GHSA-343g-5v7x-x325"\r?\nignoreUntil = )2027-01-15T00:00:00Z/, '$12027-01-15T00:00:01Z') } }, /later than the approved ceiling 2027-01-15T00:00:00Z/],
    'DEC04: GHSA-5qxq-cgm8-6j7r dated past the ceiling': [{ mutate: { [TOML]: t => t.replace(/(id = "GHSA-5qxq-cgm8-6j7r"\r?\nignoreUntil = )2027-01-15T00:00:00Z/, '$12027-01-15T00:00:01Z') } }, /later than the approved ceiling 2027-01-15T00:00:00Z/],
    'DEC04: a third, unapproved tar advisory added': [{ mutate: { [TOML]: t => t + entry('GHSA-2222-3333-5555', '2027-01-14T00:00:00Z', 'BC-SEC-NPM-DEC04 (amends DEC03): tar 7.5.24 an advisory nobody approved for the negative control') } }, /GHSA-2222-3333-5555 is not on the approved allowlist/],
    'DEC02: a reason citing only the retired BC-SEC-NPM-DEC01': [{ mutate: { [TOML]: t => t.replace('reason = "BC-SEC-NPM-DEC04 (amends DEC03): tar', 'reason = "BC-SEC-NPM-DEC01: tar') } }, /must cite BC-SEC-NPM-DEC04/],
    'DEC02: the retired DEC01 step name restored': [{ mutate: { [WF]: t => t.replace(EVAL_STEP, 'Evaluate npm audit (BC-SEC-NPM-DEC01 pinned exception)') } }, new RegExp(`step "${EVAL_STEP_RE}" missing from backend`)],
    'DEC02: an unlisted tar advisory (fixed in 7.5.24) added': [{ mutate: { [TOML]: t => t + entry('GHSA-ph3c-p786-j4rp', '2027-01-14T00:00:00Z', 'BC-SEC-NPM-DEC04 (amends DEC03): tar 7.5.24, dev-only via firebase-tools; no fixed release') } }, /GHSA-ph3c-p786-j4rp is not on the approved allowlist/],
    'DEC02: an extra key in an entry': [{ mutate: { [TOML]: t => t.replace('ignoreUntil = 2027-01-15T00:00:00Z', 'ignoreUntil = 2027-01-15T00:00:00Z\nseverity = "low"') } }, /unsupported content/],
    'DEC02: a duplicated entry': [{ mutate: { [TOML]: t => t + entry(APPROVED.ids[0], '2027-01-14T00:00:00Z', 'BC-SEC-NPM-DEC04 (amends DEC03): tar 7.5.24 duplicated entry for the negative control') } }, /duplicate id GHSA-25mm-r35j-6hgm/],
    'DEC02: a different tar version in the lockfile': [{ mutate: { [LOCKF]: t => t.replace('"version": "7.5.24",\n      "resolved": "https://registry.npmjs.org/tar/-/tar-7.5.24.tgz"'.replace(/\n/g, t.includes('\r\n') ? '\r\n' : '\n'), '"version": "7.5.22",\n      "resolved": "https://registry.npmjs.org/tar/-/tar-7.5.24.tgz"'.replace(/\n/g, t.includes('\r\n') ? '\r\n' : '\n')) } }, /is tar@7\.5\.22; the exception covers only tar@7\.5\.24/],
    'DEC02: tar no longer development-only in the lockfile': [{ mutate: { [LOCKF]: t => t.replace(/("resolved": "https:\/\/registry\.npmjs\.org\/tar\/-\/tar-7\.5\.24\.tgz",\r?\n\s+"integrity": "[^"]+",\r?\n\s+)"dev": true,/, '$1"devx": true,') } }, /node_modules\/tar in backend\/functions\/package-lock\.json is not development-only/],
    'the backend job allowed to fail': [{ mutate: { [WF]: t => t.replace(/(  backend:\r?\n    name: Backend typecheck, tests, npm audit\r?\n)/, '$1    continue-on-error: true\n') } }, /backend must not be continue-on-error/],
    'path-verdict no longer waiting for backend': [{ mutate: { [WF]: t => t.replace('needs: [classify, android, repeat-build, backend, backend-emulator]', 'needs: [classify, android, repeat-build, backend-emulator]') } }, /path-verdict must still need backend/],
    'the FORGE gate tolerating failures': [{ mutate: { [WF]: t => t.replace(/              exit 1(\r?\n            fi\r?\n          done\r?\n          echo "FORGE gate passed")/, '              exit 0$1') } }, /forge-gate job body changed/],
  };
  for (const [name, [opts, why]] of Object.entries(negatives)) {
    test(`fails: ${name}`, () => {
      const r = osvCheck(opts);
      assert.equal(r.status, 1, r.out);
      assert.match(r.out, why);
    });
  }
});
