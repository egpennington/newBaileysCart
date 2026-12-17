// BC-RET-01 (PL architecture approval and implementation authorization 2026-12-14; PL-PP-WP03-99,
// -102, -104, -105; negative controls NC-274, NC-277, NC-278, NC-279). Static guards that run on every
// FORGE path, including the fast documentation-only path:
// - physical idempotency cleanup is OFF in the implementation configuration (P-6);
// - no retention code selects shopping-list items or uses a collection-group query (Operation Detector);
// - the encrypted store has no destructive migration fallback and registers the v4 -> v5 migration;
// - the debug clock simulation (P-5) exists only in the debug source set.
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(kt|java)$/.test(e.name)) out.push(p);
  }
  return out;
}

const RETENTION = 'backend/functions/src/workers/retentionWorkers.ts';

describe('BC-RET-01 idempotency cleanup gate (P-6)', () => {
  test('IDEMPOTENCY_CLEANUP_ENABLED is exactly true since RET-S7 (NC-288)', () => {
    const src = read(RETENTION);
    const m = src.match(/export const IDEMPOTENCY_CLEANUP_ENABLED = (\w+);/);
    assert.ok(m, 'the gate constant exists');
    assert.equal(m[1], 'true', 'RET-S7 activates idempotency cleanup');
  });
  test('the item commands still enforce the 21-day operation age that makes cleanup safe', () => {
    const sync = read('backend/functions/src/commands/familySync.ts');
    assert.match(sync, /if \(age === "EXPIRED"\) throw new DomainError\("OPERATION_EXPIRED"\);/);
    assert.match(read('backend/functions/src/domain/operationAge.ts'), /OPERATION_MAX_AGE_MS = 1_814_400_000/);
    assert.match(read('backend/functions/src/persistence/idempotency.ts'), /IDEMPOTENCY_RETENTION_MS = 37 \* 86_400_000/);
  });
  test('the hourly tick never passes an override for idempotency', () => {
    const tick = read('backend/functions/src/workers/scheduledWork.ts');
    assert.match(tick, /runRetentionWork\(\{ db: deps\.db, clock: deps\.clock \}\)/);
    assert.doesNotMatch(tick, /activeSweepCategories\(true\)|IDEMPOTENCY_CLEANUP_ENABLED/);
  });
});

describe('BC-RET-01 Operation Detector: retention never targets shopping items (NC-277)', () => {
  test('no collection-group query and no sweep of items, listItems or listMeta', () => {
    const src = read(RETENTION);
    assert.doesNotMatch(src, /collectionGroup\(/);
    const categories = src.slice(src.indexOf('export const SWEEP_CATEGORIES'), src.indexOf('export interface SweepReport'));
    assert.doesNotMatch(categories, /collection: "(items|listItems|listMeta|families)"/);
    // The only mention of item subcollections is the D-L1 check that they are already empty.
    const itemRefs = src.match(/"items"/g) ?? [];
    assert.equal(itemRefs.length, 1);
    assert.match(src, /const CONTENT_SUBCOLLECTIONS = \["items", "listItems", "listMeta", "members"\] as const;/);
  });
});

describe('BC-RET-01 encrypted store migration (P-2)', () => {
  const stores = ['android/core/storage/src/main', 'android/app/src/main', 'android/app/src/release'];
  test('no destructive migration fallback anywhere in shipped code (NC-278)', () => {
    for (const dir of stores) {
      for (const f of walk(path.join(root, dir))) {
        assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /fallbackToDestructiveMigration/, path.relative(root, f));
      }
    }
  });
  test('schema v5 with the additive v4 -> v5 migration registered', () => {
    const db = read('android/core/storage/src/main/kotlin/com/penningtonlabs/baileyscart/core/storage/AccountDatabase.kt');
    assert.match(db, /const val VERSION = 5\n/);
    assert.match(db, /val MIGRATION_4_5: Migration = object : Migration\(4, 5\) \{\n\s+override fun migrate\(db: SupportSQLiteDatabase\) \{\n\s+db\.execSQL\("ALTER TABLE `outbox` ADD COLUMN `createdAtWall` INTEGER"\)\n\s+\}/);
    const store = read('android/core/storage/src/main/kotlin/com/penningtonlabs/baileyscart/core/storage/AccountStore.kt');
    assert.match(store, /\.addMigrations\(AccountDatabase\.MIGRATION_1_2, AccountDatabase\.MIGRATION_2_3, AccountDatabase\.MIGRATION_3_4, AccountDatabase\.MIGRATION_4_5\)/);
    assert.ok(fs.existsSync(path.join(root, 'android/core/storage/schemas/com.penningtonlabs.baileyscart.core.storage.AccountDatabase/5.json')), 'exported schema 5.json');
  });
});

describe('BC-RET-01 debug clock simulation is debug-only (P-5, NC-279)', () => {
  test('DebugClock is declared only in the debug source set', () => {
    const hits = [];
    for (const dir of ['android/app/src/main', 'android/app/src/release', 'android/core/storage/src/main', 'android/core/model/src/main']) {
      for (const f of walk(path.join(root, dir))) if (/object DebugClock|bc_debug_clock_offset_ms/.test(fs.readFileSync(f, 'utf8'))) hits.push(path.relative(root, f));
    }
    assert.deepEqual(hits, []);
    assert.ok(fs.existsSync(path.join(root, 'android/app/src/debug/kotlin/com/penningtonlabs/baileyscart/family/DebugClock.kt')));
  });
  test('the release isolation check forbids the class and its file name', () => {
    const iso = read('scripts/check-release-isolation.sh');
    assert.match(iso, /\(EmulatorEnvironment\|DebugClock\)\[;\$\]/);
    assert.match(iso, /"bc_debug_clock_offset_ms"/);
    assert.match(iso, /object DebugClock\|bc_debug_clock_offset_ms'/);
  });
});
