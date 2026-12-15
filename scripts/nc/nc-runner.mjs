#!/usr/bin/env node
// NC-INTEGRITY-01 negative-control runner. Usage: node scripts/nc/nc-runner.mjs SPEC.json
//
// SPEC: { id, label, edits: [{ file, old, new }], cmd, cwd?, detector, outDir }
//   edits   exact replacements; each `old` must occur exactly once (LF-normalised; CRLF files keep CRLF).
//           If any edit does not apply, nothing is written and the verdict is INVALID.
//   cmd     the detector command, run with `bash -c` in `cwd`.
//   detector  see nc-verdict.mjs ('junit' bound to one named test, or 'output' with required markers).
//   outDir  where this attempt's record (<id>-<stamp>.json), full log and JUnit copies are written.
//           Every attempt gets its own files; nothing is overwritten.
// Every edited file is restored from its original bytes whatever happens, and its SHA-256 is checked.
// Exit codes: 0 a verdict was recorded (CAUGHT, MISSED or INVALID); 2 bad spec; 3 restoration failed.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INVALID, decide } from './nc-verdict.mjs';

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\.(\d{3})Z$/, '$1Z');

/** Snapshot of JUnit candidates: file -> { mtimeMs, sha } (a file path or every *.xml under a directory). */
export function snapshotResults(p) {
  const out = new Map();
  if (!p || !fs.existsSync(p)) return out;
  const st = fs.statSync(p);
  const files = st.isDirectory() ? fs.readdirSync(p, { recursive: true }).map((f) => path.join(p, String(f))).filter((f) => f.endsWith('.xml') && fs.statSync(f).isFile()) : [p];
  for (const f of files) out.set(path.resolve(f), { mtimeMs: fs.statSync(f).mtimeMs, sha: sha(fs.readFileSync(f)) });
  return out;
}

/** Files that are new or changed since `before`. */
export function freshResults(before, after) {
  const res = [];
  for (const [f, a] of after) {
    const b = before.get(f);
    res.push({ path: f, fresh: !b || b.sha !== a.sha || b.mtimeMs !== a.mtimeMs });
  }
  return res;
}

export function validateSpec(spec) {
  const errs = [];
  if (!spec || typeof spec !== 'object') return ['spec is not an object'];
  if (typeof spec.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(spec.id)) errs.push('id');
  if (!Array.isArray(spec.edits) || spec.edits.length === 0) errs.push('edits');
  else for (const e of spec.edits) if (!e || typeof e.file !== 'string' || typeof e.old !== 'string' || typeof e.new !== 'string' || e.old === e.new) errs.push('edit');
  if (typeof spec.cmd !== 'string' || spec.cmd === '') errs.push('cmd');
  if (typeof spec.outDir !== 'string' || spec.outDir === '') errs.push('outDir');
  if (!spec.detector || !['junit', 'output'].includes(spec.detector.type)) errs.push('detector.type');
  if (spec.detector?.type === 'junit' && (typeof spec.detector.results !== 'string' || typeof spec.detector.test !== 'string' || !spec.detector.test)) errs.push('detector.results/test');
  if (spec.detector?.type === 'output' && (!Array.isArray(spec.detector.mustMatch) || spec.detector.mustMatch.length === 0)) errs.push('detector.mustMatch');
  return errs;
}

/** Run one control. Returns the record (also written to outDir). */
export function runControl(spec) {
  const errs = validateSpec(spec);
  if (errs.length) throw new Error(`bad spec: ${errs.join(', ')}`);
  const id = `${spec.id}-${stamp()}`;
  fs.mkdirSync(spec.outDir, { recursive: true });
  const files = [...new Set(spec.edits.map((e) => path.resolve(e.file)))].sort();
  const orig = new Map(files.map((f) => [f, fs.readFileSync(f)]));
  const rec = {
    id: spec.id, attempt: id, label: spec.label ?? null, runner: 'scripts/nc/nc-runner.mjs (NC-INTEGRITY-01)',
    detector: spec.detector, cmd: spec.cmd, cwd: spec.cwd ?? null, edits: spec.edits,
    files: Object.fromEntries(files.map((f) => [f, { sha256_before: sha(orig.get(f)) }])),
    started: new Date().toISOString(),
  };
  let run = { mutationApplied: false };
  try {
    const texts = new Map(files.map((f) => {
      const t = orig.get(f).toString('utf8');
      return [f, { s: t.replace(/\r\n/g, '\n'), crlf: t.includes('\r\n') }];
    }));
    let bad = null;
    for (const e of spec.edits) {
      const t = texts.get(path.resolve(e.file));
      const n = t.s.split(e.old).length - 1;
      if (n !== 1) { bad = `edit matched ${n} times in ${e.file}`; break; }
      t.s = t.s.replace(e.old, () => e.new);
    }
    if (bad) {
      rec.mutation = bad;
    } else {
      for (const f of files) {
        const t = texts.get(f);
        const b = Buffer.from(t.crlf ? t.s.replace(/\n/g, '\r\n') : t.s, 'utf8');
        fs.writeFileSync(f, b);
        rec.files[f].sha256_mutant = sha(b);
      }
      const resultsPath = spec.detector.type === 'junit' ? path.resolve(spec.cwd ?? '.', spec.detector.results) : null;
      const before = snapshotResults(resultsPath);
      // A detector inherits nothing from a surrounding Node test run (NODE_TEST_CONTEXT makes a child
      // `node --test` report to its parent and ignore --test-reporter).
      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT;
      const r = spawnSync('bash', ['-c', spec.cmd], { cwd: spec.cwd, env, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024, timeout: spec.timeoutMs ?? 60 * 60 * 1000 });
      const outBuf = Buffer.concat([r.stdout ?? Buffer.alloc(0), r.stderr ?? Buffer.alloc(0)]);
      const log = path.join(spec.outDir, `${id}.log`);
      fs.writeFileSync(log, outBuf);
      rec.exit = r.status; rec.signal = r.signal ?? null; rec.spawnError = r.error ? String(r.error.message) : null;
      rec.full_log = log; rec.full_log_sha256 = sha(outBuf);
      run = { mutationApplied: true, exitCode: r.status, output: outBuf.toString('utf8') };
      if (resultsPath) {
        const fr = freshResults(before, snapshotResults(resultsPath));
        run.junit = fr.map((f) => ({ ...f, xml: f.fresh ? fs.readFileSync(f.path, 'utf8') : '' }));
        rec.junit = fr.filter((f) => f.fresh).map((f, i) => {
          const copy = path.join(spec.outDir, `${id}.junit${i}.xml`);
          fs.copyFileSync(f.path, copy);
          return { source: f.path, copy, sha256: sha(fs.readFileSync(copy)) };
        });
        rec.junit_stale_ignored = fr.filter((f) => !f.fresh).map((f) => f.path);
      }
    }
  } finally {
    for (const f of files) fs.writeFileSync(f, orig.get(f));
  }
  for (const f of files) rec.files[f].sha256_after_restore = sha(fs.readFileSync(f));
  rec.restored = files.every((f) => rec.files[f].sha256_after_restore === rec.files[f].sha256_before);
  const d = decide(run, spec.detector);
  Object.assign(rec, d);
  if (!rec.restored) { rec.verdict = INVALID; rec.reason = `RESTORATION FAILED; ${rec.reason}`; }
  rec.finished = new Date().toISOString();
  rec.record = path.join(spec.outDir, `${id}.json`);
  fs.writeFileSync(rec.record, JSON.stringify(rec, null, 2));
  return rec;
}

function main() {
  const specPath = process.argv[2];
  if (!specPath) { console.error('usage: node scripts/nc/nc-runner.mjs SPEC.json'); process.exit(2); }
  let rec;
  try {
    rec = runControl(JSON.parse(fs.readFileSync(specPath, 'utf8')));
  } catch (e) {
    console.error(`nc-runner: ${e.message}`);
    process.exit(2);
  }
  console.log(`${rec.id} (${rec.label ?? ''}): ${rec.verdict} - ${rec.reason}; restored=${rec.restored}; record ${rec.record}`);
  process.exit(rec.restored ? 0 : 3);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) main();
