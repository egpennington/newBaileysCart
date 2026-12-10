#!/usr/bin/env node
// BC-R4b F-1 (register v1.27; PL-PP-WP03-71; BC-R4b-AUTH-DELETE): the app must never delete a Firebase
// Auth user directly. Account deletion goes only through the account.delete callable, which revokes
// memberships, closes an owned family, writes the durable record and runs the cleanup. The hosted
// project also refuses client deletion ("Enable delete" OFF; hosted proof PL-PP-WP03-66). This is the
// source-level regression guard for the app.
//
// Rules, over every Kotlin source under android/app/src (all source sets):
//   1. no `currentUser` followed by `.delete(` (FirebaseAuth.currentUser?.delete(), !!.delete(), ...);
//   2. in a file that uses Firebase Auth (imports com.google.firebase.auth), no zero-argument
//      `.delete()` call and no `::delete` reference (a FirebaseUser is the only such receiver there);
//   3. no Identity Toolkit REST deletion (`accounts:delete`) anywhere in the app.
// Limit: this is a text check, not a type check. A FirebaseUser passed into a file that does not
// import Firebase Auth is not caught by rule 2; rule 1 and the hosted setting remain.
//
// usage: node scripts/check-no-client-auth-delete.mjs [repo-root]
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(process.argv[2] ?? '.');
const appSrc = path.join(root, 'android', 'app', 'src');
const failures = [];

function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (e.name.endsWith('.kt')) out.push(p);
  }
  return out;
}

if (!fs.existsSync(appSrc)) {
  console.log(`FAIL: ${appSrc} not found`);
  process.exit(1);
}
const files = walk(appSrc);
for (const file of files) {
  const rel = path.relative(root, file).split(path.sep).join('/');
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const usesAuth = lines.some((l) => /^\s*import\s+com\.google\.firebase\.auth\b/.test(l));
  lines.forEach((line, i) => {
    const code = line.replace(/(^|[^:])\/\/.*$/, '$1'); // a comment, not the // of a URL
    const at = `${rel}:${i + 1}`;
    if (/\bcurrentUser\b[^;]*?\.\s*delete\s*\(/.test(code)) failures.push(`${at}: direct Firebase Auth deletion (currentUser...delete)`);
    if (usesAuth && /\.\s*delete\s*\(\s*\)/.test(code)) failures.push(`${at}: zero-argument delete() in a file that uses Firebase Auth`);
    if (usesAuth && /::\s*delete\b/.test(code)) failures.push(`${at}: ::delete reference in a file that uses Firebase Auth`);
    if (/accounts:delete/.test(code)) failures.push(`${at}: Identity Toolkit accounts:delete`);
  });
}
for (const f of failures) console.log(`FAIL: ${f}`);
if (failures.length > 0) {
  console.log('Account deletion must go through the account.delete callable only (F-1; BC-R4b-AUTH-DELETE).');
  process.exit(1);
}
console.log(`PASS: no direct client Firebase Auth deletion (${files.length} Kotlin files under android/app/src).`);
