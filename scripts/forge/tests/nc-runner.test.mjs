// NC-INTEGRITY-01: the negative-control runner records CAUGHT only for a genuine failure of the intended
// test, MISSED for a surviving mutation, and INVALID for setup failures, cancellations, unrelated failures,
// stale results and mutations that did not apply. Restoration is always verified. Node built-ins only.
import { strict as assert } from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { CAUGHT, INVALID, MISSED, decide, parseJUnit } from '../../nc/nc-verdict.mjs';
import { runControl } from '../../nc/nc-runner.mjs';

const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const NODE = JSON.stringify(process.execPath.replace(/\\/g, '/'));
let dir;
let OUT;

const CALC = 'export const add = (a, b) => a + b; // sum\nexport const mul = (a, b) => a * b;\nexport const ready = true;\n';
const TESTS = `import { strict as assert } from 'node:assert';
import { before, describe, test } from 'node:test';
import { add, mul, ready } from './calc.mjs';
describe('calc', () => {
  before(() => { if (!ready) throw new Error('setup failed'); });
  test('adds two numbers', () => { assert.equal(add(2, 3), 5); });
  test('multiplies two numbers', () => { assert.equal(mul(2, 3), 6); });
});
`;
const junitCmd = `${NODE} --test --test-reporter=tap --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=results.xml calc.test.mjs`;
const spec = (id, edits, detector, cmd = junitCmd) => ({ id, label: id, edits: edits.map(([o, n]) => ({ file: path.join(dir, 'calc.mjs'), old: o, new: n })), cmd, cwd: dir, detector, outDir: OUT });
const intended = (extra = {}) => ({ type: 'junit', results: 'results.xml', test: 'adds two numbers', ...extra });

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-runner-'));
  OUT = path.join(dir, 'records');
  fs.writeFileSync(path.join(dir, 'calc.mjs'), CALC);
  fs.writeFileSync(path.join(dir, 'calc.test.mjs'), TESTS);
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('end to end (real node --test runs, JUnit results)', () => {
  test('a genuine assertion failure of the intended test is CAUGHT, and the file is restored', () => {
    const h = sha(path.join(dir, 'calc.mjs'));
    const r = runControl(spec('E-CAUGHT', [['a + b', 'a - b']], intended({ assertion: '5' })));
    assert.equal(r.verdict, CAUGHT, r.reason);
    assert.equal(r.restored, true);
    assert.equal(sha(path.join(dir, 'calc.mjs')), h);
    assert.notEqual(r.files[path.join(dir, 'calc.mjs')].sha256_mutant, h);
    assert.ok(fs.existsSync(r.record) && fs.existsSync(r.full_log) && r.junit.length === 1);
  });
  test('a surviving mutation is MISSED (a passing detector is never CAUGHT)', () => {
    const r = runControl(spec('E-MISSED', [['// sum', '// total']], intended()));
    assert.equal(r.exit, 0);
    assert.equal(r.verdict, MISSED, r.reason);
  });
  test('a cancelled intended test whose name appears in the output is INVALID (the NC-281 false positive)', () => {
    const r = runControl(spec('E-CANCEL', [['ready = true', 'ready = false']], intended()));
    const out = fs.readFileSync(r.full_log, 'utf8');
    assert.notEqual(r.exit, 0);
    assert.match(out, /not ok \d+ - adds two numbers/, 'the legacy name-only pattern would have matched');
    assert.equal(r.verdict, INVALID, r.reason);
    assert.match(r.reason, /cancelled|hook/);
  });
  test('a setup failure before any test runs (module does not load) is INVALID', () => {
    const r = runControl(spec('E-SETUP', [['export const ready = true;', 'export const ready = ;']], intended()));
    assert.notEqual(r.exit, 0);
    assert.equal(r.verdict, INVALID, r.reason);
  });
  test('an unrelated assertion failure is INVALID', () => {
    const r = runControl(spec('E-UNRELATED', [['a * b', 'a * b + 1']], intended()));
    assert.notEqual(r.exit, 0);
    assert.equal(r.verdict, INVALID, r.reason);
    assert.match(r.reason, /unrelated/);
  });
  test('the intended test failing with the wrong assertion is INVALID when an assertion is required', () => {
    const r = runControl(spec('E-WRONG-ASSERT', [['a + b', 'a - b']], intended({ assertion: 'no such text' })));
    assert.equal(r.verdict, INVALID, r.reason);
  });
  test('stale results from an earlier run are ignored: INVALID', () => {
    const r = runControl(spec('E-STALE', [['a + b', 'a - b']], intended(), 'exit 1'));
    assert.equal(r.verdict, INVALID, r.reason);
    assert.match(r.reason, /no JUnit results written during this run/);
  });
  test('a mutation that does not apply writes nothing and is INVALID', () => {
    const h = sha(path.join(dir, 'calc.mjs'));
    const r = runControl(spec('E-NOAPPLY', [['not in the file', 'x']], intended()));
    assert.equal(r.verdict, INVALID);
    assert.equal(r.exit, undefined, 'the detector is not run');
    assert.equal(sha(path.join(dir, 'calc.mjs')), h);
  });
  test('an output detector with a domain marker is CAUGHT; with a cancellation marker it is INVALID', () => {
    const ok = runControl(spec('E-OUT', [['a + b', 'a - b']], { type: 'output', mustMatch: ['VERDICT=FAIL'] }, 'echo VERDICT=FAIL; exit 1'));
    assert.equal(ok.verdict, CAUGHT, ok.reason);
    const bad = runControl(spec('E-OUT-CANCEL', [['a + b', 'a - b']], { type: 'output', mustMatch: ['adds two numbers'] }, "echo \"not ok 1 - adds two numbers\"; echo \"failureType: 'cancelledByParent'\"; exit 1"));
    assert.equal(bad.verdict, INVALID, bad.reason);
  });
  test('every attempt has its own record and log; nothing is overwritten', () => {
    const recs = fs.readdirSync(OUT).filter((f) => f.endsWith('.json'));
    assert.equal(new Set(recs).size, recs.length);
    assert.ok(recs.filter((f) => f.startsWith('E-CAUGHT-')).length >= 1);
  });
});

describe('verdict rules (pure)', () => {
  const xml = (cases) => `<?xml version="1.0"?><testsuites><testsuite name="s">${cases}</testsuite></testsuites>`;
  const pass = (n, c = 'C') => `<testcase name="${n}" classname="${c}"/>`;
  const fail = (n, type, c = 'C', msg = 'boom') => `<testcase name="${n}" classname="${c}"><failure type="${type}" message="${msg}">body</failure></testcase>`;
  const run = (exitCode, cases) => ({ mutationApplied: true, exitCode, output: '', junit: [{ path: 'r.xml', fresh: true, xml: xml(cases) }] });
  const det = (extra = {}) => ({ type: 'junit', results: 'r.xml', test: 'T', ...extra });

  test('exit 0 is never CAUGHT', () => {
    assert.equal(decide(run(0, pass('T')), det()).verdict, MISSED);
    assert.equal(decide(run(0, fail('T', 'testCodeFailure')), det()).verdict, INVALID);
    assert.equal(decide({ mutationApplied: true, exitCode: 0, output: 'VERDICT=FAIL' }, { type: 'output', mustMatch: ['VERDICT=FAIL'] }).verdict, MISSED);
  });
  test('Gradle/JUnit assertion types are genuine; other exceptions are not unless allowed', () => {
    assert.equal(decide(run(1, fail('T', 'java.lang.AssertionError')), det()).verdict, CAUGHT);
    assert.equal(decide(run(1, fail('T', 'org.opentest4j.AssertionFailedError')), det()).verdict, CAUGHT);
    assert.equal(decide(run(1, fail('T', 'java.lang.NullPointerException')), det()).verdict, INVALID);
    assert.equal(decide(run(1, fail('T', 'java.lang.NullPointerException')), det({ assertionTypes: ['NullPointerException$'] })).verdict, CAUGHT);
  });
  test('cancellation anywhere, a missing, skipped or ambiguous intended test, a crash -> INVALID', () => {
    assert.equal(decide(run(1, fail('T', 'testCodeFailure') + fail('U', 'cancelledByParent')), det()).verdict, INVALID);
    assert.equal(decide(run(1, fail('U', 'testCodeFailure')), det()).verdict, INVALID);
    assert.equal(decide(run(1, '<testcase name="T" classname="C"><skipped/></testcase>'), det()).verdict, INVALID);
    assert.equal(decide(run(1, fail('T', 'testCodeFailure', 'A') + fail('T', 'testCodeFailure', 'B')), det()).verdict, INVALID);
    assert.equal(decide(run(1, fail('T', 'testCodeFailure', 'A') + fail('T', 'testCodeFailure', 'B')), det({ classname: 'A' })).verdict, CAUGHT);
    assert.equal(decide({ mutationApplied: true, exitCode: null, output: '', junit: [] }, det()).verdict, INVALID);
    assert.equal(decide({ mutationApplied: true, exitCode: 1, output: '', junit: [{ path: 'r', fresh: true, xml: 'garbage' }] }, det()).verdict, INVALID);
  });
  test('other genuine failures alongside the intended one are recorded, not hidden', () => {
    const d = decide(run(1, fail('T', 'testCodeFailure') + fail('U', 'testCodeFailure')), det());
    assert.equal(d.verdict, CAUGHT);
    assert.deepEqual(d.otherFailures, ['U']);
  });
  test('JUnit parsing decodes entities and reads Node and Gradle reports', () => {
    const c = parseJUnit(xml('<testcase name="a &amp; &lt;b&gt; &#65;" classname="x"/>' + fail('T', 'testCodeFailure')));
    assert.deepEqual(c.map((x) => [x.name, x.status]), [['a & <b> A', 'passed'], ['T', 'failed']]);
    assert.throws(() => parseJUnit('<html/>'), /not a JUnit report/);
  });
});
