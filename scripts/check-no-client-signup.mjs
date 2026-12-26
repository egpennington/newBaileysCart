#!/usr/bin/env node
// WP-A family participation Slice 1 (spec r3 §3.5; PL CM-WPA-FAMILY-IMPL-01): the app must never create a
// Firebase Auth account itself. Every account is created by the server (account.register for adults,
// children.redeem for a consent-bound child), and the hosted project refuses client sign-up ("Enable create
// (sign-up)" OFF; TB-1 PASS on a temporary project 2026-12-21). Modelled on check-no-client-auth-delete.mjs.
//
// Rules, over every Kotlin source under android/app/src (all source sets):
//   1. no `createUserWithEmailAndPassword` (FirebaseAuth client sign-up);
//   2. no `signInAnonymously` (it creates an anonymous Auth account);
//   3. no Identity Toolkit REST sign-up (`accounts:signUp`) anywhere in the app.
// Limit: a text check, not a type check; the hosted setting remains the enforcing control.
//
// usage: node scripts/check-no-client-signup.mjs [repo-root]
// Output: one `FAIL: <file>:<line>: <rule>` line per finding (the FORGE test parses them), then a verdict.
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
  fs.readFileSync(file, 'utf8').split(/\r?\n/).forEach((line, i) => {
    const code = line.replace(/(^|[^:])\/\/.*$/, '$1'); // a comment, not the // of a URL
    const at = `${rel}:${i + 1}`;
    if (/\bcreateUserWithEmailAndPassword\b/.test(code)) failures.push(`${at}: client sign-up (createUserWithEmailAndPassword)`);
    if (/\bsignInAnonymously\b/.test(code)) failures.push(`${at}: anonymous account creation (signInAnonymously)`);
    if (/accounts:signUp/.test(code)) failures.push(`${at}: Identity Toolkit accounts:signUp`);
  });
}
for (const f of failures) console.log(`FAIL: ${f}`);
if (failures.length > 0) {
  console.log('Accounts must be created by the server only (account.register, children.redeem; spec r3 §3.5).');
  process.exit(1);
}
console.log(`PASS: no client account creation (${files.length} Kotlin files under android/app/src).`);
