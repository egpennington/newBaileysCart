// NC-INTEGRITY-01: negative-control verdicts bound to the intended test. Pure functions, Node built-ins only.
//
// Verdicts:
//   CAUGHT   the intended detector ran and failed for the mutation (structured evidence)
//   MISSED   the detector ran and passed: the mutation survived
//   INVALID  anything else: setup or hook failure, cancellation, the intended test absent, ambiguous or
//            skipped, an unrelated failure, a non-assertion error, stale or missing results, a mutation
//            that did not apply. INVALID is never counted as a detection.
// A process that exits 0 can never be CAUGHT.
//
// Detector types (spec.detector):
//   { type: 'junit', results, test, classname?, assertion?, assertionTypes? }
//      `results` is a JUnit XML file or a directory of them (Node --test-reporter=junit, Gradle test results).
//      Only files written during this run count. The intended test is matched by its exact name (and
//      classname when given); it must have a <failure> whose type is an assertion type, and `assertion`
//      (a regex), when given, must match its message or body. Any cancelled or hook-failed test anywhere in
//      the results makes the run INVALID.
//   { type: 'output', mustMatch: [regex...], mustNotMatch?: [regex...] }
//      For detectors without structured results (shell guards that print a verdict, `am instrument`).
//      Every mustMatch must match, none of mustNotMatch (default: the Node cancellation and hook markers).

export const CAUGHT = 'CAUGHT';
export const MISSED = 'MISSED';
export const INVALID = 'INVALID';

/** Node test-runner markers of setup failure or cancellation (never genuine detection). */
export const SETUP_MARKERS = [/cancelledByParent/, /hookFailed/, /did not finish before its parent/];

/** Failure types accepted as genuine assertions unless a spec overrides them. */
export const DEFAULT_ASSERTION_TYPES = [
  /^testCodeFailure$/, // Node test runner: the test body threw (assertion or other error inside the test)
  /(^|\.)AssertionError$/, // java.lang.AssertionError, kotlin AssertionError
  /(^|\.)AssertionFailedError$/, // org.opentest4j, junit.framework
  /(^|\.)ComparisonFailure$/, // org.junit
];

const ENTITY = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
export function decodeXml(s) {
  return String(s).replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (m, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return ENTITY[e];
  });
}

function attrs(s) {
  const out = {};
  for (const m of String(s).matchAll(/([A-Za-z_][\w:.-]*)\s*=\s*"([^"]*)"/g)) out[m[1]] = decodeXml(m[2]);
  return out;
}

/**
 * Parse <testcase> elements of a JUnit XML document. Returns [{ name, classname, status, failures }]
 * where status is 'passed' | 'failed' | 'skipped' and failures is [{ kind: 'failure'|'error', type, message, body }].
 * Throws if the text is not a JUnit report.
 */
export function parseJUnit(xml) {
  const text = String(xml);
  if (!/<testsuites?\b/.test(text)) throw new Error('not a JUnit report (no <testsuite> or <testsuites>)');
  const cases = [];
  const re = /<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
  for (const m of text.matchAll(re)) {
    const a = attrs(m[1]);
    const inner = m[3] || '';
    const failures = [];
    for (const f of inner.matchAll(/<(failure|error)\b([^>]*?)(\/>|>([\s\S]*?)<\/\1>)/g)) {
      const fa = attrs(f[2]);
      failures.push({ kind: f[1], type: fa.type || '', message: fa.message || '', body: decodeXml(f[4] || '') });
    }
    const skipped = /<skipped\b/.test(inner);
    cases.push({ name: a.name ?? '', classname: a.classname ?? '', status: failures.length ? 'failed' : skipped ? 'skipped' : 'passed', failures });
  }
  return cases;
}

const asRegexes = (list) => (list || []).map((r) => (r instanceof RegExp ? r : new RegExp(r)));
const isSetup = (f) => SETUP_MARKERS.some((r) => r.test(f.type) || r.test(f.message) || r.test(f.body));

/**
 * Decide a verdict.
 * run: { exitCode, output, junit: [{ path, fresh, xml }] | undefined, mutationApplied }
 * detector: as in the header. Returns { verdict, reason, intended?, otherFailures? }.
 */
export function decide(run, detector) {
  if (!run || run.mutationApplied === false) return { verdict: INVALID, reason: 'the mutation was not applied' };
  if (!detector || (detector.type !== 'junit' && detector.type !== 'output')) return { verdict: INVALID, reason: 'unknown detector type' };
  const exit = run.exitCode;
  if (!Number.isInteger(exit)) return { verdict: INVALID, reason: 'the detector did not exit normally' };

  if (detector.type === 'output') {
    const out = String(run.output ?? '');
    if (exit === 0) return { verdict: MISSED, reason: 'detector exited 0' };
    const must = asRegexes(detector.mustMatch);
    if (must.length === 0) return { verdict: INVALID, reason: 'output detector has no mustMatch' };
    const not = detector.mustNotMatch ? asRegexes(detector.mustNotMatch) : SETUP_MARKERS;
    const bad = not.find((r) => r.test(out));
    if (bad) return { verdict: INVALID, reason: `setup or excluded marker present: ${bad}` };
    const miss = must.find((r) => !r.test(out));
    if (miss) return { verdict: INVALID, reason: `required detector evidence absent: ${miss}` };
    return { verdict: CAUGHT, reason: 'detector failed with every required marker and no excluded marker' };
  }

  // junit
  if (typeof detector.test !== 'string' || detector.test === '') return { verdict: INVALID, reason: 'junit detector names no test' };
  const files = (run.junit || []).filter((f) => f.fresh);
  if (files.length === 0) return { verdict: INVALID, reason: 'no JUnit results written during this run' };
  let cases = [];
  try {
    for (const f of files) cases = cases.concat(parseJUnit(f.xml));
  } catch (e) {
    return { verdict: INVALID, reason: `unreadable JUnit results: ${e.message}` };
  }
  const intended = cases.filter((c) => c.name === detector.test && (detector.classname === undefined || c.classname === detector.classname));
  const others = cases.filter((c) => !intended.includes(c));
  const otherFailures = others.filter((c) => c.status === 'failed').map((c) => c.name);
  if (intended.length === 0) return { verdict: INVALID, reason: 'the intended test did not run', otherFailures };
  if (intended.length > 1) return { verdict: INVALID, reason: `the intended test name is ambiguous (${intended.length} matches); give a classname`, otherFailures };
  const t = intended[0];
  if (cases.some((c) => c.failures.some(isSetup))) return { verdict: INVALID, reason: 'a test was cancelled or a hook failed (setup failure)', intended: t.status, otherFailures };
  if (exit === 0) {
    if (t.status === 'passed') return { verdict: MISSED, reason: 'the intended test ran and passed', intended: t.status, otherFailures };
    return { verdict: INVALID, reason: `detector exited 0 with the intended test ${t.status}`, intended: t.status, otherFailures };
  }
  if (t.status === 'skipped') return { verdict: INVALID, reason: 'the intended test was skipped', intended: t.status, otherFailures };
  if (t.status === 'passed') return { verdict: INVALID, reason: 'the intended test passed; the failure is elsewhere (unrelated failure)', intended: t.status, otherFailures };
  const types = detector.assertionTypes ? asRegexes(detector.assertionTypes) : DEFAULT_ASSERTION_TYPES;
  const genuine = t.failures.filter((f) => types.some((r) => r.test(f.type)));
  if (genuine.length === 0) return { verdict: INVALID, reason: `the intended test failed with a non-assertion type (${t.failures.map((f) => f.type || f.kind).join(', ')})`, intended: t.status, otherFailures };
  if (detector.assertion) {
    const r = new RegExp(detector.assertion);
    if (!genuine.some((f) => r.test(f.message) || r.test(f.body))) return { verdict: INVALID, reason: `the intended test failed, but not with the expected assertion ${r}`, intended: t.status, otherFailures };
  }
  return { verdict: CAUGHT, reason: 'the intended test failed with a genuine assertion', intended: t.status, otherFailures };
}
