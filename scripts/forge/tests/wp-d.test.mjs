// WP-D (BC-LEGAL-02; R5 specification as ratified). Static guards that run on every FORGE path:
// - the account-status module graph reaches no Firestore or Auth write API, reads only through
//   read-only transactions, and queries collection groups only for the two invitedBy checks;
// - every verification query names exactly the collection and field the deletion cleanup uses (A-50);
// - the operator-only binding and the WP-D test seams are never set by production wiring;
// - the wrappers take no email on the command line and pass no test seam;
// - runbook section 9 carries the ratified procedure (A-63): final confirmation only after verify
//   COMPLETE, no interim manual final confirmation (Alternative B), attestation invalidation.
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
const FN = 'backend/functions/src';
const strip = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

/** Transitive relative imports inside backend/functions/src, starting from `entry`. */
function graph(entry) {
  const seen = new Set();
  const visit = (rel) => {
    if (seen.has(rel)) return;
    seen.add(rel);
    const src = read(rel);
    // Runtime imports only: `import type` is erased at compile time and brings in no code.
    for (const m of src.matchAll(/^(?:import(?!\s+type\s)|export(?!\s+type\s))\s[^;]*?from\s+"(\.[^"]+)\.js";/gm)) {
      const next = path.posix.normalize(path.posix.join(path.posix.dirname(rel), `${m[1]}.ts`));
      visit(next);
    }
  };
  visit(entry);
  return [...seen];
}

describe('WP-D read-only status tool (PP-D1 structural)', () => {
  const files = [...new Set([...graph(`${FN}/ops/statusCli.ts`), ...graph(`${FN}/ops/accountStatus.ts`)])];

  test('the status graph does not reach the deletion code or the bound delete (NC-D1 detector)', () => {
    for (const forbidden of ['ops/cli.ts', 'ops/boundDeletion.ts', 'ops/operatorAccountDeletion.ts', 'commands/accountDelete.ts', 'persistence/accountDeletion.ts', 'workers/deletionWorkers.ts', 'persistence/lifecycleStore.ts']) {
      assert.ok(!files.includes(`${FN}/${forbidden}`), `status graph must not import ${forbidden} (NC-D1 detector)`);
    }
  });

  test('no Firestore or Auth write API anywhere in the status graph (NC-D1, NC-D20 detector)', () => {
    const writes = /\.(set|update|create|delete)\(|\bbatch\(|bulkWriter\(|recursiveDelete\(|\b(deleteUser|deleteUsers|updateUser|createUser|importUsers|revokeRefreshTokens|setCustomUserClaims)\(/;
    for (const f of files) {
      const code = strip(read(f))
        .replace(/\b(seenRequested|exp|seen|byId|counts|byKey|ownedFacts|out|list|links|existing|allowed)\.(set|delete)\(/g, '') // Map/Set methods, not Firestore
        .replace(/createHash\([^)]*\)\.update\(/g, '') // hashing
        .replace(/\bs\.store\.(create|update)\(/g, ''); // the local correlation file (correlationStore.ts: the only fs write surface)
      assert.doesNotMatch(code, writes, `no write API in ${f} (NC-D1/NC-D20 detector)`);
    }
  });

  test('every transaction in the status graph is read-only, and reads go through it (NC-D21 detector)', () => {
    for (const f of files) {
      const code = strip(read(f));
      for (const m of code.matchAll(/runTransaction\(/g)) {
        const tail = code.slice(m.index, m.index + 400);
        assert.match(tail, /\{\s*readOnly:\s*true\s*\}/, `runTransaction is read-only in ${f} (NC-D21 detector)`);
      }
      if (f.endsWith('accountStatus.ts')) assert.doesNotMatch(code, /\bdb\.|getFirestore\(/, 'accountStatus reads only through the ReadPort (NC-D21 detector)');
    }
    const cli = strip(read(`${FN}/ops/statusCli.ts`));
    assert.doesNotMatch(cli.replace(/tx\.get(All)?\(/g, ''), /\.get\(\)|\.getAll\(/, 'statusCli has no Firestore read outside the transaction port (NC-D21 detector)');
  });

  test('collection-group queries: exactly the two invitedBy checks (memberships and members), one generic builder', () => {
    const status = strip(read(`${FN}/ops/accountStatus.ts`));
    const groups = [...status.matchAll(/kind:\s*"group",\s*collectionId:\s*"([a-z]+)",\s*where:\s*\[\["([A-Za-z]+)",\s*uid\]\]/g)].map((m) => `${m[1]}.${m[2]}`);
    assert.deepEqual(groups.sort(), ['members.invitedBy', 'memberships.invitedBy'], 'V4e and V4g are the only collection-group queries (NC-D26 detector)');
    const cli = strip(read(`${FN}/ops/statusCli.ts`));
    assert.equal((cli.match(/collectionGroup\(/g) ?? []).length, 1, 'one generic collection-group builder');
  });
});

describe('WP-D query literals match the deletion cleanup (A-50, NC-D40 detector)', () => {
  const status = read(`${FN}/ops/accountStatus.ts`);
  const cleanup = read(`${FN}/persistence/accountDeletion.ts`);
  const purge = read(`${FN}/workers/deletionWorkers.ts`);
  const pins = [
    // [status literal, cleanup literal, source]
    ['path: `families/${fid}/items`, where: [[field, uid]]', 'family.collection("items").where("createdBy", "==", uid)', cleanup],
    ['q("createdBy")', 'family.collection("items").where("createdBy", "==", uid)', cleanup],
    ['q("lastActorUid")', 'family.collection("items").where("lastActorUid", "==", uid)', cleanup],
    ['path: `families/${fid}/members`, where: [["invitedBy", uid]]', 'db.collection(paths.familyMembers(familyId)).where("invitedBy", "==", uid)', cleanup],
    ['collectionId: "memberships", where: [["invitedBy", uid]]', 'db.collectionGroup("memberships").where("invitedBy", "==", uid)', cleanup],
    ['anyQ("V5a", "invites", "createdBy")', 'db.collection("invites").where("createdBy", "==", uid)', cleanup],
    ['anyQ("V5b", "invites", "consumedBy")', 'db.collection("invites").where("consumedBy", "==", uid)', cleanup],
    ['anyQ("V5c", "idempotency", "actorUid")', 'db.collection("idempotency").where("actorUid", "==", uid)', cleanup],
    ['anyQ("V5d", "confirmationTokens", "uid")', 'db.collection("confirmationTokens").where("uid", "==", uid)', cleanup],
    ['anyQ("V5e", "families", "ownerUid")', 'db.collection(paths.familiesCollection).where("ownerUid", "==", uid)', cleanup],
    ['anyQ("V5f", "closureCases", "ownerUid")', 'db.collection(paths.closureCasesCollection).where("ownerUid", "==", uid)', cleanup],
    ['anyQ("V5g", "ownershipReleaseAudits", "ownerUid")', 'db.collection("ownershipReleaseAudits").where("ownerUid", "==", uid)', cleanup],
    ['`users/${uid}/memberships`, where: []', 'deleteAll(db, db.collection(paths.userMemberships(uid)))', cleanup],
    // WP-A family participation Slice 1 (spec r3 §3.8).
    ['anyQ("V5k", "consents", "guardianUid")', 'consents.where("guardianUid", "==", uid)', cleanup],
    ['anyQ("V5l", "consents", "childUid")', 'consents.where("childUid", "==", uid)', cleanup],
    ['anyQ("V5m", "childSetupCodes", "guardianUid")', 'codes.where("guardianUid", "==", uid)', cleanup],
    ['anyQ("V5n", "childSetupCodes", "childUid")', 'codes.where("childUid", "==", uid)', cleanup],
    ['anyQ("V5o", "childSetupCodes", "claim.uid")', 'codes.where("claim.uid", "==", uid)', cleanup],
    // WP-A Slice 4 (criterion 41).
    ['anyQ("V5p", "users", "guardianUid")', 'db.collection(paths.usersCollection).where("guardianUid", "==", uid)', cleanup],
    ['["items", "listItems", "listMeta", "members"]', 'for (const sub of ["items", "listItems", "listMeta", "members"])', purge],
    ['path: "invites", where: [["familyId", fid]]', 'db.collection("invites").where("familyId", "==", familyId)', purge],
    ['path: "confirmationTokens", where: [["familyId", fid]]', 'db.collection("confirmationTokens").where("familyId", "==", familyId)', purge],
  ];
  for (const [mine, theirs, src] of pins) {
    test(`pin: ${mine.replace(/["`$]/g, '')}`, () => {
      assert.ok(status.includes(mine), `verify uses ${mine} (NC-D40 detector)`);
      assert.ok(src.includes(theirs), `the cleanup still uses ${theirs} (NC-D40 detector)`);
    });
  }
  test('pin: V5r (WP-A Slice 5, CM-S5-04): verify and the deletion scrub name the same support request field', () => {
    assert.ok(status.includes('anyQ("V5r", "users", "supportExportRequest.childUid")'), 'verify checks the support request (NC-D40 detector)');
    assert.match(read(`${FN}/persistence/paths.ts`), /export const SUPPORT_REQUEST_CHILD_UID = "supportExportRequest\.childUid";/);
    assert.ok(cleanup.includes('where(SUPPORT_REQUEST_CHILD_UID, "==", uid), () => ({ [SUPPORT_REQUEST_FIELD]: FieldValue.delete() })'), 'account deletion removes the request');
  });
  test('pin: V5q (WP-A Slice 5, MR-RT-1): verify and the deletion scrub name the same retention cursor field', () => {
    const cursors = read(`${FN}/persistence/retentionCursors.ts`);
    assert.ok(status.includes('anyQ("V5q", "childRetentionCursors", "afterId")'), 'verify checks the retention cursor (NC-D40 detector)');
    assert.match(cursors, /export const RETENTION_CURSORS_COLLECTION = "childRetentionCursors";/);
    assert.match(cursors, /export const CURSOR_ID_FIELD = "afterId";/);
    assert.ok(cursors.includes('db.collection(RETENTION_CURSORS_COLLECTION).where(CURSOR_ID_FIELD, "==", uid)'), 'the scrub selects cursors by the uid');
    assert.ok(cleanup.includes('await scrubRetentionCursors(db, uid);'), 'account deletion scrubs the cursors');
    const tail = cleanup.slice(cleanup.indexOf('for (const path of [paths.user(uid), paths.trialLedger(uid), paths.invitePreviewThrottle(uid)]) await db.doc(path).delete();'));
    assert.ok(tail.indexOf('await scrubRetentionCursors(db, uid);') > 0, 'the scrub runs after the users document is deleted');
  });
  test('the paths helpers resolve to the literal collections verify names', () => {
    const paths = read(`${FN}/persistence/paths.ts`);
    for (const [k, v] of [['familiesCollection', '"families"'], ['closureCasesCollection', '"closureCases"'], ['consentsCollection', '"consents"'], ['childSetupCodesCollection', '"childSetupCodes"'], ['usersCollection', '"users"']]) assert.match(paths, new RegExp(`${k}:\\s*${v}`));
    assert.match(paths, /familyMembers: \(familyId: string\) => `families\/\$\{familyId\}\/members`/);
    assert.match(paths, /userMemberships: \(uid: string\) => `users\/\$\{uid\}\/memberships`/);
  });
});

describe('WP-D production wiring and wrappers', () => {
  test('the operator-only binding and the test seams are never set by production wiring (NC-D23 detector)', () => {
    const index = read(`${FN}/index.ts`);
    assert.doesNotMatch(index, /operatorBinding|revocationAttemptHook|boundDeletion|statusCli/, 'the callable wiring never sets the WP-D binding or seams (NC-D23 detector)');
    for (const f of fs.readdirSync(path.join(root, FN), { recursive: true }).filter((x) => String(x).endsWith('.ts'))) {
      const rel = `${FN}/${String(f).replace(/\\/g, '/')}`;
      if (rel.endsWith('ops/boundDeletion.ts') || rel.endsWith('commands/accountDelete.ts')) continue;
      assert.doesNotMatch(strip(read(rel)), /operatorBinding\s*:/, `only the bound delete sets operatorBinding: ${rel} (NC-D23 detector)`);
    }
  });

  test('the wrappers pass exactly the arguments and production I/O, no test seam, and print no email', () => {
    const del = read('scripts/ops/delete-account.mjs');
    assert.match(del, /process\.exit\(await run\(process\.argv\.slice\(2\), io\)\);/, 'runBoundDeletion gets no seams');
    assert.doesNotMatch(strip(del), /--email|--confirm/, 'the bound delete wrapper takes no email flag');
    const st = read('scripts/ops/account-status.mjs');
    assert.match(st, /runAccountStatus\(process\.argv\.slice\(2\), systemIo\(repoRoot, googleIdentityPortFor\)\)/);
    for (const [name, w] of [['account-status', st], ['delete-account', del]]) {
      const refuse = w.indexOf('if (process.env.GOOGLE_APPLICATION_CREDENTIALS)');
      assert.ok(refuse > 0 && refuse < w.indexOf('await import('), `${name}: a key file is refused before anything is loaded (NC-D5 detector)`);
    }
    for (const s of [del, st]) assert.doesNotMatch(strip(s), /console\.log\(/, 'wrappers print nothing themselves except a failure code');
  });

  test('verify never resolves the subject by email: no email lookup or prompt in verify (NC-D3 detector)', () => {
    const cli = read(`${FN}/ops/statusCli.ts`);
    const fn = cli.slice(cli.indexOf('async function verifyCommand('), cli.indexOf('/** Production I/O'));
    assert.ok(fn.length > 100, 'verifyCommand found');
    assert.doesNotMatch(fn, /getUserByEmail|promptEmail|io\.ask/, 'verify uses only the correlation uid (NC-D3 detector)');
  });

  test('argv email is refused before anything else (NC-D18 static detector)', () => {
    const cli = read(`${FN}/ops/statusCli.ts`);
    assert.match(cli, /if \(args\.some\(\(a\) => a === "--email" \|\| a === "--confirm"/, 'parseArgs refuses argv email first (NC-D18 detector)');
  });
});

describe('WP-D identity adapter placement (billing B1 invariant, PL-PP-WP03-33)', () => {
  test('the network-calling identity adapter lives outside the deployed source tree', () => {
    assert.ok(fs.existsSync(path.join(root, 'scripts/ops/lib/wpd-google-identity.mjs')));
    assert.doesNotMatch(read(`${FN}/ops/identityCheck.ts`), /fetch\(|readFileSync|application_default_credentials/, 'identityCheck.ts is pure enforcement logic');
    assert.match(read('scripts/ops/scrub-reverse-edges.mjs'), /enforceIdentity\(googleIdentityPortFor\(app\), \{ profile: 'DESTRUCTIVE'/, 'hosted remediation enforces the destructive identity (D-R3-3)');
  });
});

describe('WP-D runbook section 9 (A-63, PP-D5)', () => {
  const rb = read('docs/R4_HOSTED_RUNBOOK.md');
  const s9 = rb.slice(rb.indexOf('## 9. Account deletion requests without the app'), rb.indexOf('## 10. '));
  test('final confirmation only after verify COMPLETE; no interim final confirmation (Alternative B)', () => {
    assert.match(s9, /\*\*only when `account-status verify` returned exit 0 with `classification: COMPLETE`\*\*/);
    assert.match(s9, /there is no interim final confirmation\*\* \(Alternative B\)/);
    assert.match(s9, /A `delete-account` result, a missing Auth account or a missing deletion record is \*\*never\*\* enough/);
    assert.doesNotMatch(s9, /Reply that the deletion is done/, 'the pre-WP-D confirmation step is gone');
  });
  test('prompted email, bound delete within 4 hours, exits, attestation invalidation, readiness before beta', () => {
    assert.match(s9, /the email is prompted and never typed on the command line/);
    assert.match(s9, /within 4 hours of it/);
    assert.match(s9, /\| delete-account \| 10 \| Whether anything was written is \*\*unknown\*\*/);
    assert.match(s9, /\*\*Invalidate it immediately\*\*/);
    assert.match(s9, /It lasts at most 30 days \(2,592,000 seconds\)/);
    assert.match(s9, /\*\*WP-D operational readiness is required before external beta admission\*\*/);
    assert.match(s9, /The deletion log's retention \(D-DEL-4\) is not yet decided/);
    assert.match(rb, /After any deployment, rollback, IAM change or index change: \*\*invalidate the WP-D readiness attestation\*\*/);
  });
});
