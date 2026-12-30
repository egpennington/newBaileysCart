// BC-SEC-NPM-REM02 (PL authorization 2026-12-08): the permanent tar remediation, pinned.
//
// tar 7 is replaced by tar 8 (npm override; 8.1.5, then 8.1.6 under BC-SEC-TAR-01 for GHSA-2h56-6pjq-xv8m, then 8.2.3 under BC-SEC-DEP-01 for GHSA-4fq2-59rh-c7cw, GHSA-q375-c72j-q2hj and GHSA-h4px-73qx-fmc4). tar 8 removed the streaming extract that node-gyp
// 13.1.0 uses (GEP Track 1; REM02 experiment variant A), so node-gyp must leave the tree. Its only
// route was re2, an OPTIONAL dependency of superstatic (the firebase-tools Hosting emulator), which
// catches a failed require('re2') and uses JavaScript RegExp. re2 is therefore replaced by a local,
// development-only stub whose require always fails.
//
// These tests pin every part of that, so none of it can drift silently:
//   - package.json: the exact overrides and the stub dev dependency; nothing in production;
//   - the lockfile: one tar, exactly 8.2.3, dev-only; no node-gyp; re2 is a link to the stub;
//   - the stub: no dependencies, no scripts, no binaries, a unique name, an index that only throws;
//   - production isolation: nothing REM02 touches is reachable from the production dependencies;
//   - the RegExp fallback: superstatic reports re2 unavailable, glob matching works, and no
//     firebase.json Hosting rule uses `regex` (the only feature that would run through RegExp).
// The superstatic checks load backend/functions/node_modules, installed by FORGE before self-tests.
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const fn = path.join(root, 'backend/functions');
const readJson = rel => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
const PKG = readJson('backend/functions/package.json');
const LOCK = readJson('backend/functions/package-lock.json');
const P = LOCK.packages;
const STUB_DIR = 'backend/functions/stubs/re2';
const STUB_NAME = '@penningtonlabs/re2-absent';

describe('REM02: package.json', () => {
  test('overrides pin tar to exactly 8.2.3 and point re2 at the root stub dependency', () => {
    assert.equal(PKG.overrides.tar, '8.2.3', 'exact version, no range');
    assert.equal(PKG.overrides.re2, '$re2');
  });
  test('the stub is a development dependency only', () => {
    assert.equal(PKG.devDependencies.re2, 'file:stubs/re2');
    for (const k of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      assert.ok(!PKG[k] || !('re2' in PKG[k]), `re2 not in ${k}`);
      assert.ok(!PKG[k] || !('tar' in PKG[k]), `tar not in ${k}`);
    }
    assert.ok(!('tar' in PKG.devDependencies), 'tar is never a direct dependency');
  });
});

describe('REM02: lockfile', () => {
  const keys = Object.keys(P);
  test('exactly one tar, version 8.2.3, development-only, from the npm registry', () => {
    const tars = keys.filter(k => k === 'node_modules/tar' || k.endsWith('/node_modules/tar'));
    assert.deepEqual(tars, ['node_modules/tar']);
    assert.equal(P['node_modules/tar'].version, '8.2.3');
    assert.equal(P['node_modules/tar'].dev, true);
    assert.equal(P['node_modules/tar'].resolved, 'https://registry.npmjs.org/tar/-/tar-8.2.3.tgz');
    assert.match(P['node_modules/tar'].integrity, /^sha512-/);
  });
  test('node-gyp, nan and install-artifact-from-github are gone', () => {
    for (const name of ['node-gyp', 'nan', 'install-artifact-from-github']) {
      assert.deepEqual(keys.filter(k => k === `node_modules/${name}` || k.endsWith(`/node_modules/${name}`)), [], name);
    }
  });
  test('re2 is only the link to the stub; the stub entry has its own name, is dev-only and has no dependencies or scripts', () => {
    const re2 = keys.filter(k => k === 'node_modules/re2' || k.endsWith('/node_modules/re2'));
    assert.deepEqual(re2, ['node_modules/re2']);
    assert.deepEqual(P['node_modules/re2'], { resolved: 'stubs/re2', link: true });
    const stub = P['stubs/re2'];
    assert.equal(stub.name, STUB_NAME);
    assert.equal(stub.dev, true);
    for (const k of ['dependencies', 'optionalDependencies', 'peerDependencies', 'hasInstallScript', 'bin', 'resolved', 'integrity']) {
      assert.ok(!(k in stub), `stub lockfile entry has no ${k}`);
    }
    const links = keys.filter(k => P[k].link === true);
    assert.deepEqual(links, ['node_modules/re2'], 'the stub is the only linked package');
  });
});

describe('REM02: the stub itself', () => {
  test('package.json: unique private name, no dependencies, scripts or binaries', () => {
    const s = readJson(`${STUB_DIR}/package.json`);
    assert.deepEqual(Object.keys(s).sort(), ['description', 'license', 'main', 'name', 'private', 'version']);
    assert.equal(s.name, STUB_NAME);
    assert.equal(s.private, true);
    assert.equal(s.main, 'index.js');
  });
  test('the directory holds only package.json and index.js', () => {
    assert.deepEqual(fs.readdirSync(path.join(root, STUB_DIR)).sort(), ['index.js', 'package.json']);
  });
  test('index.js only throws MODULE_NOT_FOUND: it loads nothing and touches nothing', () => {
    const src = fs.readFileSync(path.join(root, STUB_DIR, 'index.js'), 'utf8');
    const code = src.replace(/\/\/[^\n]*/g, '');
    for (const banned of ['require', 'import', 'process', 'module.exports', 'exports.', 'eval', 'Function(', 'globalThis', 'setTimeout']) {
      assert.ok(!code.includes(banned), `stub must not use ${banned}`);
    }
    assert.match(code, /^\s*'use strict';\s*throw Object\.assign\(new Error\('[^']+'\), \{ code: 'MODULE_NOT_FOUND' \}\);\s*$/);
  });
});

/** Every lockfile package reachable from the root's production dependencies (node resolution). */
function productionClosure() {
  const resolve = (from, dep) => {
    let base = from;
    for (;;) {
      const c = (base ? `${base}/` : '') + `node_modules/${dep}`;
      if (P[c]) return c;
      if (!base) return null;
      const i = base.lastIndexOf('/node_modules/');
      base = i < 0 ? '' : base.slice(0, i);
    }
  };
  const seen = new Set();
  const queue = [''];
  while (queue.length) {
    const k = queue.shift();
    const pkg = P[k];
    const deps = Object.assign({}, pkg.dependencies, pkg.optionalDependencies, pkg.peerDependencies);
    for (const d of Object.keys(deps)) {
      const c = resolve(k, d);
      if (c && !seen.has(c)) { seen.add(c); queue.push(c); }
    }
  }
  return seen;
}

describe('REM02: production dependency isolation', () => {
  const prod = productionClosure();
  test('no tar, no re2 (stub or real), no firebase-tools and no superstatic in the production closure', () => {
    for (const k of prod) {
      assert.ok(!/(^|\/)node_modules\/(tar|re2|firebase-tools|superstatic|node-gyp)$/.test(k), k);
    }
  });
  test('the production closure is non-empty and contains no development-only package', () => {
    assert.ok(prod.size > 50, `production closure size ${prod.size}`);
    for (const k of prod) assert.notEqual(P[k].dev, true, `${k} is marked dev but reachable from production`);
  });
});

describe('REM02: the RegExp fallback (superstatic without re2)', () => {
  const req = createRequire(path.join(fn, 'package.json'));
  test('require("re2") from backend/functions fails with MODULE_NOT_FOUND', () => {
    assert.throws(() => req('re2'), e => e.code === 'MODULE_NOT_FOUND');
  });
  test('superstatic loads, reports re2 unavailable, and glob matching still works', () => {
    const patterns = req('superstatic/lib/utils/patterns');
    assert.equal(patterns.re2Available(), false);
    const match = patterns.configMatcher('/join', { source: '/join' });
    assert.ok(match, 'glob rule matches');
    assert.ok(!patterns.configMatcher('/other', { source: '/join' }), 'glob rule does not over-match');
  });
  test('no firebase.json Hosting rule uses `regex`, so the RegExp fallback never evaluates a pattern', () => {
    const fb = readJson('backend/firebase.json');
    const hits = [];
    const walk = (v, at) => {
      if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${at}[${i}]`));
      else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (k === 'regex') hits.push(`${at}.${k}`); walk(x, `${at}.${k}`); }
    };
    walk(fb.hosting ?? {}, 'hosting');
    assert.deepEqual(hits, []);
  });
});
