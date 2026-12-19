// BC-DEL-02 (reverse-membership attribution cleanup; F-1 corrective specification). Static guards that
// run on every FORGE path, including the fast documentation-only path:
// - the test-only cleanup hooks are never set in production wiring (index.ts, the scheduled tick, the
//   operator CLI);
// - the purge scrubs reverse edges, and attests, before it deletes any content (C-1 ordering);
// - invites.accept writes no `invitedBy` (C-4);
// - the `memberships.invitedBy` and (R2) `members.invitedBy` index overrides each declare the
//   collection-group index and keep every automatic collection-scope index (C-5; R02-D2);
// - the remediation script refuses bad arguments and key files before loading anything (C-6).
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
const FN = 'backend/functions/src';

describe('BC-DEL-02 production wiring', () => {
  test('the test-only cleanup hooks are never set in production wiring (NC-F1n detector)', () => {
    for (const rel of [`${FN}/index.ts`, `${FN}/ops/cli.ts`]) {
      assert.doesNotMatch(read(rel), /cleanupHooks|failBefore|failBeforeRecord/, `test-only hooks are never set in production wiring: ${rel} (NC-F1n detector)`);
    }
    const tick = read(`${FN}/workers/scheduledWork.ts`);
    assert.doesNotMatch(tick, /cleanupHooks/, 'the scheduled tick never sets cleanupHooks (NC-F1n detector)');
    assert.match(tick, /runPurgeWork\(\{ db: deps\.db, clock: deps\.clock, \.\.\.\(deps\.log \? \{ log: deps\.log \} : \{\}\) \}, TICK_LIMIT\)/, 'the purge worker gets only db, clock and log');
  });
});

describe('BC-DEL-02 purge ordering (C-1)', () => {
  test('the reverse-edge scrub and its attestation precede every content deletion', () => {
    const src = read(`${FN}/workers/deletionWorkers.ts`);
    const body = src.slice(src.indexOf('export async function purgeFamily('), src.indexOf('/** D-3:'));
    const scrub = body.indexOf('await scrubReverseEdges(');
    const attest = body.indexOf('await attestScrub(');
    const content = body.indexOf('await deleteQuery(');
    assert.ok(scrub > 0 && attest > scrub && content > attest, 'C-1: scrub, then attestation, then content deletion');
  });
  test('the scrub never creates a document (update only, inside a transaction that re-reads the edge)', () => {
    const src = read(`${FN}/workers/deletionWorkers.ts`);
    const fn = src.slice(src.indexOf('async function scrubReverseEdges('), src.indexOf('async function attestScrub('));
    assert.match(fn, /if \(!edge\.exists\) return false;/);
    assert.match(fn, /tx\.update\(edgeRef, update\)/);
    assert.doesNotMatch(fn, /\.set\(|merge/);
  });
});

describe('BC-DEL-02 data minimization (C-4)', () => {
  test('invites.accept writes no invitedBy', () => {
    const src = read(`${FN}/commands/familySync.ts`);
    const body = src.slice(src.indexOf('export function invitesAcceptHandler('));
    assert.match(body, /const edge = \{ role: "MEMBER", state: "ACTIVE", joinedAt: now \};/);
    assert.doesNotMatch(body.replace(/\/\/[^\n]*/g, ''), /invitedBy/, 'no invitedBy outside comments');
  });
});

describe('BC-DEL-02 index declaration (C-5; R02-D2)', () => {
  const idx = JSON.parse(read('backend/firestore.indexes.json'));
  const key = (i) => `${i.queryScope}:${i.order ?? ''}${i.arrayConfig ?? ''}`;
  for (const group of ['memberships', 'members']) {
    test(`${group}.invitedBy: the collection-group index plus every automatic collection-scope index (NC-321 detector)`, () => {
      const o = idx.fieldOverrides.filter((f) => f.collectionGroup === group && f.fieldPath === 'invitedBy');
      assert.equal(o.length, 1, `${group}.invitedBy override declared (NC-321 detector)`);
      assert.deepEqual(o[0].indexes.map(key).sort(), ['COLLECTION:ASCENDING', 'COLLECTION:CONTAINS', 'COLLECTION:DESCENDING', 'COLLECTION_GROUP:ASCENDING']);
    });
  }
  test('the composite indexes are unchanged and no other field override exists', () => {
    assert.equal(idx.indexes.length, 5);
    assert.deepEqual(idx.fieldOverrides.map((f) => `${f.collectionGroup}.${f.fieldPath}`).sort(), ['members.invitedBy', 'memberships.invitedBy']);
  });
});

describe('BC-DEL-02 remediation script guards (C-6)', () => {
  const script = path.join(root, 'scripts/ops/scrub-reverse-edges.mjs');
  const run = (args, env = {}) => {
    const e = { ...process.env, ...env };
    delete e.FIRESTORE_EMULATOR_HOST;
    delete e.FIREBASE_AUTH_EMULATOR_HOST;
    if (!('GOOGLE_APPLICATION_CREDENTIALS' in env)) delete e.GOOGLE_APPLICATION_CREDENTIALS;
    return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: e });
  };
  test('bad or missing arguments are refused with usage (exit 2)', () => {
    for (const args of [[], ['--project', 'demo-x'], ['--project', 'demo-x', '--mode', 'all'], ['--project', 'demo-x', '--mode', 'apply', '--extra', '1']]) {
      const r = run(args);
      assert.equal(r.status, 2, JSON.stringify(args));
      assert.match(r.stderr, /usage: scrub-reverse-edges\.mjs/);
    }
  });
  test('a key file in GOOGLE_APPLICATION_CREDENTIALS is refused (exit 2)', () => {
    const r = run(['--project', 'demo-x', '--mode', 'dry-run'], { GOOGLE_APPLICATION_CREDENTIALS: 'key.json' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /refused: GOOGLE_APPLICATION_CREDENTIALS/);
  });
  test('the script prints counts only and reuses the deletion tool\'s project guard', () => {
    const s = read('scripts/ops/scrub-reverse-edges.mjs');
    assert.match(s, /console\.log\(JSON\.stringify\(result\)\)/);
    // A result is printed only after a successful run; every failure exits 1 with no result (never a zero).
    assert.match(s, /try \{[\s\S]*const result = await runReverseEdgeRemediation\(project, mode\);\n\s+console\.log\(JSON\.stringify\(result\)\);\n\s+process\.exit\(0\);\n\} catch \(err\) \{\n\s+console\.error\(`FAILED: [^\n]+\n\s+process\.exit\(1\);/);
    const cli = read(`${FN}/ops/cli.ts`);
    const fn = cli.slice(cli.indexOf('export async function runReverseEdgeRemediation('), cli.indexOf('export async function runOperatorDeletion('));
    assert.match(fn, /assertApprovedProject\(projectId\);\n\s+const app = initializeApp/, 'the guard runs before any SDK call');
  });
});
