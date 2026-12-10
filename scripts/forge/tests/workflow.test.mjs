// FORGE-FP-01 workflow structure test. Parses .github/workflows/forge-wp00.yml (yaml package from
// backend/functions, installed by npm ci) and asserts the fast-path wiring cannot silently skip
// required work: the gate identity, its needs, the conditional FULL-only jobs, the always-run path
// verification, unchanged triggers, and no path filters.
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FULL_ONLY_JOBS } from '../path-verdict.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const require = createRequire(`${root}backend/functions/package.json`);
const YAML = require('yaml');
const text = fs.readFileSync(`${root}.github/workflows/forge-wp00.yml`, 'utf8');
const doc = YAML.parseDocument(text, { uniqueKeys: true, strict: true });
const wf = doc.toJS();
const jobs = wf.jobs;
const asList = (n) => (n === undefined ? [] : Array.isArray(n) ? n : [n]);
const FULL_IF = "needs.classify.outputs.path == 'FULL'";
const ALWAYS_JOBS = ['classify', 'docs-validate', 'wrapper-validation', 'dependency-audit', 'secrets', 'firebase-guard'];

describe('FORGE workflow wiring (FORGE-FP-01)', () => {
  test('parses strictly', () => {
    assert.deepEqual(doc.errors, []);
    assert.deepEqual(doc.warnings, []);
  });

  test('triggers: integration-branch pushes, PRs into main/develop, manual; no path filters anywhere', () => {
    // BC-FORGE-R1: feature/** and fix/** pushes removed; PR runs supply the required check.
    assert.deepEqual(wf.on.push.branches, ['develop', 'main']);
    assert.deepEqual(Object.keys(wf.on).sort(), ['pull_request', 'push', 'workflow_dispatch']);
    assert.equal(wf.on.push.tags, undefined);
    assert.equal(wf.on.pull_request.types, undefined);
    assert.deepEqual(wf.on.pull_request.branches, ['main', 'develop']);
    assert.ok('workflow_dispatch' in wf.on);
    assert.doesNotMatch(text, /paths-ignore|^\s+paths:/m);
    assert.doesNotMatch(text, /skip[- ]ci|\[skip/i);
  });

  test('FORGE gate keeps its identity and needs every always-run job plus path verification', () => {
    const g = jobs['forge-gate'];
    assert.equal(g.name, 'FORGE gate');
    assert.equal(g.if, 'always()');
    assert.deepEqual([...asList(g.needs)].sort(), [...ALWAYS_JOBS, 'path-verdict'].sort());
    assert.equal(g['continue-on-error'], undefined);
  });

  test('FULL-only jobs run exactly when classify says FULL, and path verification covers all of them', () => {
    const conditional = Object.entries(jobs).filter(([, j]) => j.if === FULL_IF).map(([k]) => k).sort();
    assert.deepEqual(conditional, [...FULL_ONLY_JOBS].sort());
    for (const k of FULL_ONLY_JOBS) assert.ok(asList(jobs[k].needs).includes('classify'), `${k} needs classify`);
    const pv = jobs['path-verdict'];
    assert.equal(pv.name, 'Path verification');
    assert.equal(pv.if, 'always()');
    assert.deepEqual([...asList(pv.needs)].sort(), ['classify', ...FULL_ONLY_JOBS].sort());
    assert.match(JSON.stringify(pv.steps), /toJSON\(needs\)/);
  });

  test('every job is checked by the gate directly or through path verification; always-run jobs are unconditional', () => {
    const covered = new Set(['forge-gate', ...asList(jobs['forge-gate'].needs), ...asList(jobs['path-verdict'].needs)]);
    for (const k of Object.keys(jobs)) assert.ok(covered.has(k), `job ${k} is not checked by the gate`);
    for (const k of ALWAYS_JOBS) {
      assert.equal(jobs[k].if, undefined, `${k} must not be conditional`);
      assert.equal(jobs[k]['continue-on-error'], undefined, `${k} must not continue on error`);
    }
    for (const [k, j] of Object.entries(jobs)) {
      assert.equal(j['continue-on-error'], undefined, `${k}`);
      for (const s of j.steps ?? []) assert.equal(s['continue-on-error'], undefined, `${k} step ${s.name ?? s.uses}`);
    }
  });

  test('classify reads only event context, with full history, and runs the in-repo classifier', () => {
    const c = jobs.classify;
    const steps = c.steps;
    assert.equal(steps[0].with['fetch-depth'], 0);
    assert.equal(steps[0].with['persist-credentials'], false);
    const step = steps.find((s) => s.id === 'classify');
    assert.ok(step && /node scripts\/forge\/classify\.mjs/.test(step.run));
    assert.equal(c.outputs.path, '${{ steps.classify.outputs.path }}');
    assert.doesNotMatch(JSON.stringify(step.env), /label|head_commit|title|body/i, 'no user-controlled hints');
  });

  test('docs-validate runs the self-tests, Markdown check and Verity check on every path', () => {
    const runs = jobs['docs-validate'].steps.map((s) => s.run ?? '').join('\n');
    assert.match(runs, /node --test "scripts\/forge\/tests\/\*\.test\.mjs"/);
    assert.match(runs, /node scripts\/forge\/docs-check\.mjs/);
    assert.match(runs, /node scripts\/verity-check\.cjs/);
  });

  test('third-party actions remain pinned by commit SHA', () => {
    for (const m of text.matchAll(/uses:\s*([^\s#]+)/g)) assert.match(m[1], /@[0-9a-f]{40}$/, m[1]);
  });

  // BC-GRADLE-DIAG-01 (temporary diagnostic): the probe cannot gate or skip the build, the Gradle
  // commands keep their task lists and exit codes, and diagnostics upload even when the build fails.
  test('Gradle diagnostics are nonblocking and leave the Android builds intact (BC-GRADLE-DIAG-01)', () => {
    const PROBE = 'Probe Maven Central (Kotlin JVM marker, diagnostic)';
    const builds = {
      // BC-GRADLE-429-R1: Gradle now runs through gradle-retry-429.sh, which writes the same "$log".
      android: { step: 'Build, lint, unit tests', cmds: [/bash \.\.\/scripts\/forge\/gradle-retry-429\.sh "\$log" -- \.\/gradlew assembleDebug assembleRelease bundleRelease :app:packageReleaseUniversalApk test lint --no-daemon --stacktrace --info \|\| rc=\$\?/, /exit "\$rc"/] },
      'repeat-build': { step: 'Two independent clean builds', cmds: [/set -euo pipefail/, /gw "run\$run-clean\.info\.log" clean --no-daemon/, /gw "run\$run-build\.info\.log" :app:assembleRelease :app:bundleRelease :core:model:jar --no-daemon --no-build-cache --rerun-tasks/, /bash \.\.\/scripts\/forge\/gradle-retry-429\.sh "\$log" -- \.\/gradlew "\$@" --info \|\| rc=\$\?/, /return "\$rc"/] },
    };
    for (const [k, { step, cmds }] of Object.entries(builds)) {
      const steps = jobs[k].steps;
      const p = steps.findIndex((s) => s.name === PROBE);
      const b = steps.findIndex((s) => s.name === step);
      assert.ok(p >= 0 && b === p + 1, `${k}: probe runs immediately before "${step}"`);
      assert.deepEqual(Object.keys(steps[p]).sort(), ['name', 'run'], `${k}: probe has only name and run`);
      assert.match(steps[p].run, /^PROBE_LABEL=[a-z-]+ bash \.\.\/scripts\/forge\/diag\/probe-kotlin-marker\.sh "\$RUNNER_TEMP\/gradle-diag"$/);
      assert.equal(steps[b].if, undefined, `${k}: build step is unconditional`);
      for (const re of cmds) assert.match(steps[b].run, re, `${k}: ${re}`);
      const up = steps.find((s) => s.with?.name === `gradle-diagnostics-${k}`);
      assert.ok(up, `${k}: diagnostics upload step`);
      assert.equal(up.if, 'always()');
      assert.equal(up.with['if-no-files-found'], 'ignore');
    }
    const script = fs.readFileSync(`${root}scripts/forge/diag/probe-kotlin-marker.sh`, 'utf8');
    assert.match(script, /\} \|\| true\r?\nexit 0\r?\n$/, 'probe always exits 0');
    assert.doesNotMatch(script, /--user\b|--netrc|--header\b|\s-H\s|Authorization|GITHUB_TOKEN|secrets\./i, 'probe sends no credentials');
  });

  // BC-GRADLE-429-R1 (PL-PP-WP00-07): every Gradle build invocation in the two Gradle jobs goes through
  // the bounded-retry wrapper exactly once; caching stays disabled; nothing can skip or soften a failure.
  test('Gradle builds use the bounded 429 retry wrapper; caching stays disabled (BC-GRADLE-429-R1)', () => {
    const WRAP = 'bash ../scripts/forge/gradle-retry-429.sh "$log" -- ./gradlew ';
    const builds = { android: 'Build, lint, unit tests', 'repeat-build': 'Two independent clean builds' };
    for (const [k, name] of Object.entries(builds)) {
      const steps = jobs[k].steps;
      const sg = steps.filter((s) => typeof s.uses === 'string' && s.uses.startsWith('gradle/actions/setup-gradle@'));
      assert.equal(sg.length, 1, `${k}: one setup-gradle`);
      assert.deepEqual(sg[0].with, { 'cache-disabled': true }, `${k}: caching disabled`);
      for (const s of steps) {
        assert.equal(s['continue-on-error'], undefined, `${k}: no continue-on-error`);
        assert.ok(!s.uses?.startsWith('actions/cache'), `${k}: no actions/cache`);
      }
      assert.equal(jobs[k]['continue-on-error'], undefined, `${k}: job has no continue-on-error`);
      const run = steps.find((s) => s.name === name).run;
      assert.equal(run.split(WRAP).length - 1, 1, `${k}: exactly one wrapped Gradle invocation`);
      const direct = run.split('\n').filter((l) => /\.\/gradlew\b/.test(l) && !l.includes(WRAP));
      assert.deepEqual(direct, [], `${k}: no unwrapped Gradle build invocation`);
    }
    assert.doesNotMatch(text, /FORGE_RETRY_SLEEP/, 'the workflow never overrides the retry sleep');
    assert.doesNotMatch(text, /gradle-retry-429\.sh[^\n]*\|\| true/, 'the wrapper exit code is never discarded');
  });

  // BC-CI-429-REL-01 (PL-PP-WP00-08): both Gradle jobs install the Maven Central mirror init script
  // after setup-gradle and before any Gradle invocation, and summarize routing after the build.
  test('Gradle jobs route Maven Central to the mirror before any Gradle invocation (BC-CI-429-REL-01)', () => {
    const INSTALL = "Route Maven Central to Google's mirror (BC-CI-429-REL-01)";
    const SUMMARY = 'Gradle repository routing summary (BC-CI-429-REL-01)';
    const INSTALL_RUN = [
      'set -euo pipefail',
      'initd="${GRADLE_USER_HOME:-$HOME/.gradle}/init.d"',
      'mkdir -p "$initd"',
      'install -m 0644 ../scripts/forge/gradle/central-mirror.init.gradle "$initd/bc-central-mirror.init.gradle"',
      'sha256sum "$initd/bc-central-mirror.init.gradle"',
      '',
    ].join('\n');
    const builds = { android: 'Build, lint, unit tests', 'repeat-build': 'Two independent clean builds' };
    for (const [k, build] of Object.entries(builds)) {
      const steps = jobs[k].steps;
      const sg = steps.findIndex((s) => typeof s.uses === 'string' && s.uses.startsWith('gradle/actions/setup-gradle@'));
      const ins = steps.findIndex((s) => s.name === INSTALL);
      assert.equal(steps.filter((s) => s.name === INSTALL).length, 1, `${k}: one install step`);
      assert.equal(ins, sg + 1, `${k}: install runs immediately after setup-gradle`);
      assert.deepEqual(Object.keys(steps[ins]).sort(), ['name', 'run'], `${k}: install is unconditional`);
      assert.equal(steps[ins].run, INSTALL_RUN, `${k}: install command`);
      const firstGradle = steps.findIndex((s) => /\.\/gradlew\b/.test(s.run ?? ''));
      assert.ok(firstGradle > ins, `${k}: no Gradle invocation before the install step`);
      const b = steps.findIndex((s) => s.name === build);
      const sum = steps.findIndex((s) => s.name === SUMMARY);
      assert.equal(sum, b + 1, `${k}: routing summary runs right after "${build}"`);
      assert.equal(steps[sum].if, 'always()');
      assert.equal(steps[sum].run, `bash ../scripts/forge/gradle/routing-summary.sh "$RUNNER_TEMP/gradle-diag" ${k}`);
    }
    // Only the two Gradle jobs install it; nothing passes another init script or names a repository URL.
    assert.equal(text.split('../scripts/forge/gradle/central-mirror.init.gradle').length - 1, 2, 'installed exactly twice');
    assert.doesNotMatch(text, /(^|\s)(-I|--init-script)\s/m, 'no init script on the command line');
    assert.doesNotMatch(text, /repo\.maven\.apache\.org|storage-download\.googleapis\.com/, 'repository URLs live only in the init script');
  });

  test('release isolation contract v2 runs in the android job on both APKs (BC-PLAY-READY-01 R1a, PL-PP-WP03-47)', () => {
    const steps = jobs.android.steps;
    const b = steps.findIndex((s) => s.name === 'Build, lint, unit tests');
    const i = steps.findIndex((s) => s.name === 'Release isolation contract v2 (PL-PP-WP03-47)');
    assert.ok(i > b && b >= 0, 'runs after the build');
    assert.equal(steps[i].if, undefined, 'unconditional: a failure fails the job');
    assert.match(steps[i].run, /check-release-isolation\.sh app\/build\/outputs\/apk\/release\/app-release-unsigned\.apk "\$out\/release"/);
    assert.match(steps[i].run, /if bash \.\.\/scripts\/check-release-isolation\.sh app\/build\/outputs\/apk\/debug\/app-debug\.apk "\$out\/debug-positive-control"; then[\s\S]*exit 1/);
    assert.ok(steps.some((s) => s.with?.name === 'release-isolation-evidence' && s.if === 'always()'), 'evidence upload');
  });

  // BC-PLAY-READY-01 R3 (PL-authorized 2026-12-06; PL-PP-WP03-59, -60).
  test('R3: the bundle is built, its universal APK is isolation-checked, the bundle check and its two positive controls run (PL-PP-WP03-59, -60)', () => {
    const steps = jobs.android.steps;
    const b = steps.findIndex((s) => s.name === 'Build, lint, unit tests');
    assert.match(steps[b].run, / bundleRelease :app:packageReleaseUniversalApk /, 'the build makes the bundle and its universal APK');
    const iso = steps.find((s) => s.name === 'Release isolation contract v2 (PL-PP-WP03-47)');
    assert.match(iso.run, /check-release-isolation\.sh app\/build\/outputs\/apk_from_bundle\/release\/app-release-universal-unsigned\.apk "\$out\/universal-from-bundle"\n/);
    const i = steps.findIndex((s) => s.name === 'Release bundle check (PL-PP-WP03-59, PL-PP-WP03-60)');
    assert.ok(i > b && b >= 0, 'runs after the build');
    const step = steps[i];
    assert.equal(step.if, undefined, 'unconditional');
    assert.equal(step['continue-on-error'], undefined, 'a failure fails the job');
    assert.match(step.run, /^set -euo pipefail\n/);
    assert.match(step.run, /\nbash \.\.\/scripts\/check-release-bundle\.sh "\$aab" "\$rel" "\$uni" "\$dbg" "\$out\/release"\n/, 'the real check is a plain command');
    assert.match(step.run, /if bash \.\.\/scripts\/check-release-bundle\.sh "\$aab" "\$dbg" "\$uni" "\$dbg" "\$out\/positive-control-debug-as-release"; then[\s\S]*?exit 1/);
    assert.match(step.run, /python3 \.\.\/scripts\/forge\/tamper-bundle-dex\.py "\$aab" "\$tampered"/);
    assert.match(step.run, /if bash \.\.\/scripts\/check-release-bundle\.sh "\$tampered" "\$rel" "\$uni" "\$dbg" "\$out\/positive-control-tampered-dex"; then[\s\S]*?exit 1/);
    assert.doesNotMatch(step.run, /BC_UPLOAD_|storePassword|keyPassword|secrets\./, 'CI never signs');
    assert.ok(!JSON.stringify(wf).includes('BC_UPLOAD_SIGNING'), 'no job sets the signing variable');
  });

  test('R3: the unsigned bundle is a repeat-build hard gate; the signing-material scan runs in the secrets job (PL-PP-WP03-60)', () => {
    const rb = jobs['repeat-build'].steps;
    const build = rb.find((s) => s.name === 'Two independent clean builds');
    assert.match(build.run, /compgen -G "app\/build\/outputs\/bundle\/release\/\*\.aab"/, 'independence check covers the bundle');
    assert.match(build.run, /app\/build\/outputs\/bundle\/release\/app-release\.aab "\$evidence\/run\$run\/"/);
    const cmp = rb.find((s) => s.name === 'Compare hashes (JAR and unsigned bundle hard gates, APK informational)');
    assert.ok(cmp, 'compare step');
    assert.match(cmp.run, /if \[ "\$aab1" != "\$aab2" \]; then[\s\S]*?exit 1/, 'bundle mismatch fails');
    assert.match(cmp.run, /if \[ "\$jar1" != "\$jar2" \]; then[\s\S]*?exit 1/, 'JAR gate unchanged');
    const sec = jobs.secrets.steps;
    const g = sec.findIndex((s) => s.name === 'Signing key material (PL-PP-WP03-60)');
    const dl = sec.findIndex((s) => s.name === 'Install gitleaks (checksum pinned)');
    assert.ok(g >= 0 && g < dl, 'runs before gitleaks is downloaded');
    assert.equal(sec[g].run, 'bash scripts/check-no-signing-material.sh');
    assert.equal(sec[g].if, undefined);
    assert.equal(sec[g]['continue-on-error'], undefined);
  });

  test('R4b: the secret-scan job tests the allowlist behaviour with the pinned binary before both scans (PL-PP-WP03-69)', () => {
    const sec = jobs.secrets.steps;
    const install = sec.findIndex((s) => s.name === 'Install gitleaks (checksum pinned)');
    const behaviour = sec.findIndex((s) => s.name === 'Secret-scan allowlist behaviour (PL-PP-WP03-69)');
    const history = sec.findIndex((s) => s.name === 'Scan full git history');
    const tree = sec.findIndex((s) => s.name === 'Scan working tree');
    assert.ok(install >= 0 && install < behaviour && behaviour < history && history < tree, 'install, behaviour, history, tree');
    assert.equal(sec[behaviour].run, 'GITLEAKS=./gitleaks bash scripts/check-gitleaks-allowlist.sh');
    assert.equal(sec[behaviour].if, undefined);
    assert.equal(sec[behaviour]['continue-on-error'], undefined);
    assert.equal(sec[history].run, './gitleaks git --config .gitleaks.toml --redact --verbose .');
    assert.equal(sec[tree].run, './gitleaks dir --config .gitleaks.toml --redact --verbose .');
  });

  test('R4a: the always-run Firebase guard job runs the guard and the hosting check, unconditionally (PL-PP-WP03-62, -65)', () => {
    const steps = jobs['firebase-guard'].steps;
    const guard = steps.find((s) => s.name === 'Firebase configuration guard (PL-PP-WP00-05, PL-PP-WP03-62)');
    const hosting = steps.find((s) => s.name === 'Hosting site (PL-PP-WP03-65)');
    assert.equal(guard?.run, 'bash scripts/check-no-real-firebase.sh');
    assert.equal(hosting?.run, 'node scripts/check-hosting.mjs', 'template mode in CI; --deploy only before a deployment');
    for (const s of [guard, hosting]) {
      assert.equal(s.if, undefined);
      assert.equal(s['continue-on-error'], undefined);
    }
    assert.equal(jobs['firebase-guard'].if, undefined);
  });
});
