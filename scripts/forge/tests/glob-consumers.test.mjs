// BC-SEC-DEP-02 (PL authorization BC-SEC-DEP-02-EXT-01, 2026-12-30): the npm override forces one
// glob, across a major version (14 -> 15), onto every consumer in backend/functions. These tests
// check, on whichever platform FORGE runs them (Linux in CI, Windows locally), that each real
// consumer still matches, traverses, excludes and cleans up as before:
//   - glob itself (sync and async; dot, nodir, ignore, braces, escaping, spaces);
//   - firebase-tools listFiles (the deploy file list, with ignore patterns);
//   - archiver-utils file.expand (negated patterns);
//   - exegesis loadControllersSync (controller discovery);
//   - rimraf in glob mode (sync and async cleanup).
// Expected values are fixed and platform-neutral (separators normalized), so a behavior change in
// any consumer fails here.
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const fn = path.join(root, 'backend/functions');
const readJson = rel => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
const PKG = readJson('backend/functions/package.json');
const P = readJson('backend/functions/package-lock.json').packages;
const req = createRequire(path.join(fn, 'package.json'));
const ftReq = createRequire(req.resolve('firebase-tools/package.json'));
const posix = list => list.map(f => f.split(path.sep).join('/')).sort();

const FILES = ['a.js', 'b.ts', '.hidden.js', 'sub/c.js', 'sub/deep/d.js', 'node_modules/x/e.js', 'sp ace/f.js', '[br]/g.js'];
let tmp;
const fixture = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-glob-'));
  for (const f of FILES) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), 'x');
  }
  return dir;
};
before(() => { tmp = fixture(); });
after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

describe('glob override: one copy, the overridden version', () => {
  test('exactly one glob in the lockfile, at the override version, development-only', () => {
    const globs = Object.keys(P).filter(k => k === 'node_modules/glob' || k.endsWith('/node_modules/glob'));
    assert.deepEqual(globs, ['node_modules/glob']);
    assert.equal(P['node_modules/glob'].version, PKG.overrides.glob);
    assert.equal(P['node_modules/glob'].dev, true);
    assert.equal(req('glob/package.json').version, PKG.overrides.glob, 'installed version');
  });
  test('the CommonJS API the consumers call is present', () => {
    const glob = req('glob');
    for (const k of ['glob', 'sync', 'globSync', 'Glob', 'hasMagic', 'escape']) assert.equal(typeof glob[k], 'function', k);
  });
});

describe('glob: matching, traversal and exclusion', () => {
  const glob = () => req('glob');
  test('recursive match skips dotfiles by default and includes node_modules', () => {
    assert.deepEqual(glob().sync('**/*.js', { cwd: tmp, posix: true }).sort(),
      ['[br]/g.js', 'a.js', 'node_modules/x/e.js', 'sp ace/f.js', 'sub/c.js', 'sub/deep/d.js']);
  });
  test('dot and nodir', () => {
    assert.deepEqual(glob().sync('**/*', { cwd: tmp, posix: true, dot: true, nodir: true }).sort(),
      ['.hidden.js', '[br]/g.js', 'a.js', 'b.ts', 'node_modules/x/e.js', 'sp ace/f.js', 'sub/c.js', 'sub/deep/d.js']);
  });
  test('ignore excludes whole subtrees', () => {
    assert.deepEqual(glob().sync('**/*.js', { cwd: tmp, posix: true, ignore: ['node_modules/**', 'sub/deep/**'] }).sort(),
      ['[br]/g.js', 'a.js', 'sp ace/f.js', 'sub/c.js']);
  });
  test('braces, extglob, spaces and escaped magic characters', () => {
    assert.deepEqual(glob().sync('*.{js,ts}', { cwd: tmp, posix: true }).sort(), ['a.js', 'b.ts']);
    assert.deepEqual(glob().sync('**/+(c|d).js', { cwd: tmp, posix: true }).sort(), ['sub/c.js', 'sub/deep/d.js']);
    assert.deepEqual(glob().sync('sp ace/*.js', { cwd: tmp, posix: true }), ['sp ace/f.js']);
    assert.deepEqual(glob().sync(glob().escape('[br]') + '/*.js', { cwd: tmp, posix: true }), ['[br]/g.js']);
  });
  test('async glob gives the same result as sync', async () => {
    const opts = { cwd: tmp, posix: true, ignore: ['node_modules/**'] };
    assert.deepEqual((await glob().glob('**/*.js', opts)).sort(), glob().sync('**/*.js', opts).sort());
  });
  test('absolute results stay under the root', () => {
    for (const f of glob().sync('**/*.js', { cwd: tmp, absolute: true })) assert.ok(path.resolve(f).startsWith(path.resolve(tmp)), f);
  });
});

describe('glob consumers', () => {
  test('firebase-tools listFiles honours its ignore patterns', () => {
    const lf = ftReq('firebase-tools/lib/listFiles.js');
    assert.deepEqual(posix(lf.listFiles(tmp, ['node_modules/**', 'sub/deep/**'])),
      ['.hidden.js', '[br]/g.js', 'a.js', 'b.ts', 'sp ace/f.js', 'sub/c.js']);
  });
  test('archiver-utils file.expand applies negated patterns', () => {
    const au = createRequire(req.resolve('archiver/package.json'))('archiver-utils');
    assert.deepEqual(posix(au.file.expand({ cwd: tmp, dot: true }, ['**/*', '!node_modules/**'])),
      ['.hidden.js', '[br]', '[br]/g.js', 'a.js', 'b.ts', 'sp ace', 'sp ace/f.js', 'sub', 'sub/c.js', 'sub/deep', 'sub/deep/d.js']);
  });
  test('exegesis loadControllersSync discovers controllers recursively', () => {
    const lc = createRequire(ftReq.resolve('exegesis/package.json'))('./lib/controllers/loadControllers.js');
    const ctl = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-exctl-'));
    try {
      fs.writeFileSync(path.join(ctl, 'pets.js'), 'module.exports = { list() { return 1; } };');
      fs.mkdirSync(path.join(ctl, 'v2'));
      fs.writeFileSync(path.join(ctl, 'v2', 'owners.js'), 'module.exports = { get() { return 2; } };');
      const out = lc.loadControllersSync(ctl, '**/*.js');
      // exegesis registers each controller under its path with and without the .js extension.
      assert.deepEqual(Object.keys(out).map(k => k.split(path.sep).join('/')).sort(), ['pets', 'pets.js', 'v2/owners', 'v2/owners.js']);
      assert.equal(out.pets.list(), 1);
    } finally { fs.rmSync(ctl, { recursive: true, force: true }); }
  });
  for (const at of Object.keys(P).filter(k => k === 'node_modules/rimraf' || k.endsWith('/node_modules/rimraf'))) {
    const rimrafReq = createRequire(path.join(fn, at, 'package.json'));
    const usesGlob = P[at].dependencies && 'glob' in P[at].dependencies;
    test(`rimraf (${at}, ${P[at].version}) glob-mode cleanup removes exactly the matches`, { skip: !usesGlob && 'does not depend on glob' }, async () => {
      const rimraf = rimrafReq(path.join(fn, at));
      const dir = fixture();
      try {
        const g = req('glob');
        rimraf.rimrafSync(path.join(dir, 'sub', '**', '*.js').split(path.sep).join('/'), { glob: true });
        assert.deepEqual(g.sync('**/*.js', { cwd: dir, posix: true }).sort(), ['[br]/g.js', 'a.js', 'node_modules/x/e.js', 'sp ace/f.js']);
        // Async, file-only pattern: a pattern matching a directory and its children races on Windows.
        await rimraf.rimraf(path.join(dir, 'node_modules').split(path.sep).join('/') + '/**/*.js', { glob: true });
        assert.ok(!fs.existsSync(path.join(dir, 'node_modules', 'x', 'e.js')));
        assert.ok(fs.existsSync(path.join(dir, 'node_modules', 'x')), 'directories are not matched by a file pattern');
        assert.ok(fs.existsSync(path.join(dir, 'a.js')) && fs.existsSync(path.join(dir, 'b.ts')), 'non-matching files kept');
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
  }
});
