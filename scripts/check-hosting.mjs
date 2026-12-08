#!/usr/bin/env node
// BC-PLAY-READY-01 R4a (PL-PP-WP03-65): static checks of the Firebase Hosting site in
// backend/hosting/public and its configuration in backend/firebase.json.
//
//   node scripts/check-hosting.mjs [--deploy] [repo-root]
//
// Default (template) mode, run by FORGE: the site is safe to serve and complete, and the only
// unresolved values are the PL-approval placeholders {{CONTACT_EMAIL}} and {{EFFECTIVE_DATE}}.
// --deploy (run before `firebase deploy --only hosting`): additionally no placeholder may remain,
// config/hosted-firebase.json must name the hosting domain, and .well-known/assetlinks.json must
// exist and name exactly the Play app-signing certificate (scripts/make-assetlinks.mjs).
//
// What "safe" means here (invite-code confidentiality, PL decision B1): every page loads only
// same-origin resources under a strict CSP, sends no referrer, has no inline script or style, no
// forms, frames or external resources; join.js makes no network request and strips the fragment.
import fs from 'node:fs';
import path from 'node:path';
import { validateAssetLinks } from './make-assetlinks.mjs';

const args = process.argv.slice(2);
const deploy = args.includes('--deploy');
const root = path.resolve(args.find((a) => !a.startsWith('--')) ?? '.');
const pub = path.join(root, 'backend/hosting/public');
const failures = [];
const fail = (m) => failures.push(m);
const read = (p) => fs.readFileSync(p, 'utf8');

const PLACEHOLDERS = new Set(['{{CONTACT_EMAIL}}', '{{EFFECTIVE_DATE}}']);
const PLAY_URL = 'https://play.google.com/store/apps/details?id=com.penningtonlabs.baileyscart';
const REQUIRED_PAGES = ['index.html', 'privacy.html', 'delete-account.html', 'join.html', '404.html'];

// ---- firebase.json hosting block ----
const fb = JSON.parse(read(path.join(root, 'backend/firebase.json')));
const h = fb.hosting;
if (!h || typeof h !== 'object' || Array.isArray(h)) {
  fail('backend/firebase.json: exactly one hosting site is required');
} else {
  if (h.public !== 'hosting/public') fail('hosting.public must be hosting/public');
  if (h.cleanUrls !== true) fail('hosting.cleanUrls must be true (/join, /privacy, /delete-account)');
  if (!Array.isArray(h.ignore) || h.ignore.some((g) => g === '**/.*')) fail('hosting.ignore must not drop dotfiles (.well-known/assetlinks.json)');
  if (h.rewrites || h.redirects) fail('hosting rewrites/redirects are not expected');
  const all = (h.headers ?? []).find((x) => x.source === '**');
  const header = (k) => all?.headers?.find((x) => x.key.toLowerCase() === k.toLowerCase())?.value;
  const csp = header('Content-Security-Policy') ?? '';
  const directives = Object.fromEntries(csp.split(';').map((d) => d.trim()).filter(Boolean).map((d) => { const [k, ...v] = d.split(/\s+/); return [k, v.join(' ')]; }));
  const want = { 'default-src': "'none'", 'script-src': "'self'", 'style-src': "'self'", 'img-src': "'self'", 'base-uri': "'none'", 'form-action': "'none'", 'frame-ancestors': "'none'" };
  for (const [k, v] of Object.entries(want)) if (directives[k] !== v) fail(`CSP ${k} must be exactly ${v} (got ${directives[k] ?? 'nothing'})`);
  for (const k of Object.keys(directives)) if (!(k in want)) fail(`CSP has an unexpected directive ${k}`);
  if (header('Referrer-Policy') !== 'no-referrer') fail('Referrer-Policy must be no-referrer');
  if (header('X-Content-Type-Options') !== 'nosniff') fail('X-Content-Type-Options must be nosniff');
}

// ---- pages ----
const files = fs.existsSync(pub) ? fs.readdirSync(pub, { recursive: true }).map((f) => String(f).replaceAll('\\', '/')) : [];
for (const p of REQUIRED_PAGES) if (!files.includes(p)) fail(`missing page ${p}`);
const allowedFiles = new Set([...REQUIRED_PAGES, 'join.js', 'styles.css', '.well-known', '.well-known/assetlinks.json']);
for (const f of files) if (!allowedFiles.has(f)) fail(`unexpected file in hosting/public: ${f}`);

const placeholdersSeen = new Set();
for (const f of files.filter((x) => x.endsWith('.html'))) {
  const html = read(path.join(pub, f));
  for (const m of html.matchAll(/\{\{[A-Z_]+\}\}/g)) {
    placeholdersSeen.add(m[0]);
    if (!PLACEHOLDERS.has(m[0])) fail(`${f}: unknown placeholder ${m[0]}`);
  }
  if (/<script(?![^>]*\bsrc=)[^>]*>/i.test(html)) fail(`${f}: inline <script>`);
  if (/<style\b/i.test(html) || /\sstyle\s*=/i.test(html)) fail(`${f}: inline style`);
  if (/\son[a-z]+\s*=/i.test(html)) fail(`${f}: inline event handler`);
  if (/<(form|iframe|object|embed|img|video|audio|source|base)\b/i.test(html)) fail(`${f}: forbidden element`);
  for (const m of html.matchAll(/<script\b[^>]*\bsrc="([^"]*)"/gi)) {
    if (!(f === 'join.html' && m[1] === '/join.js')) fail(`${f}: script ${m[1]} not allowed`);
  }
  for (const m of html.matchAll(/\b(?:href|src)="([^"]*)"/gi)) {
    const u = m[1];
    const ok = (u.startsWith('/') && !u.startsWith('//')) || u.startsWith('mailto:{{CONTACT_EMAIL}}') || u === PLAY_URL || (deploy && /^mailto:[^\s"@]+@[^\s"@]+(\?subject=[A-Za-z0-9%._-]+)?$/.test(u));
    if (!ok) fail(`${f}: link or resource not allowed: ${u}`);
  }
  if (!/Pennington Labs/.test(html) && f !== '404.html') fail(`${f}: must name the publisher, Pennington Labs`);
}

const del = files.includes('delete-account.html') ? read(path.join(pub, 'delete-account.html')) : '';
for (const needle of ['id="in-app"', 'id="without-app"', 'You do not need the app installed', 'from the email address you use to sign in', 'id="what-is-deleted"', 'id="what-is-kept"', "Bailey's Cart", 'mailto:']) {
  if (!del.includes(needle)) fail(`delete-account.html: missing "${needle}" (the no-app deletion request path)`);
}
const priv = files.includes('privacy.html') ? read(path.join(pub, 'privacy.html')) : '';
for (const needle of ['What we collect', 'How long we keep it', 'href="/delete-account"', 'mailto:']) {
  if (!priv.includes(needle)) fail(`privacy.html: missing "${needle}"`);
}

const js = files.includes('join.js') ? read(path.join(pub, 'join.js')) : '';
const code = js.replace(/\/\/[^\n]*/g, '');
for (const banned of ['fetch', 'XMLHttpRequest', 'sendBeacon', 'WebSocket', 'EventSource', 'import', 'eval', 'Function(', 'localStorage', 'sessionStorage', 'indexedDB', 'cookie', 'postMessage', 'Worker', '.src', 'location.href', 'location.assign', 'location.replace', 'window.open', 'Image(', 'innerHTML', 'createElement']) {
  if (code.includes(banned)) fail(`join.js: "${banned}" is not allowed (no network, storage or markup injection)`);
}
if (!code.includes('history.replaceState')) fail('join.js: must strip the fragment from the address bar and history');
if (!code.includes('textContent')) fail('join.js: must show the code with textContent');

// ---- deploy readiness ----
if (deploy) {
  for (const p of placeholdersSeen) fail(`deploy: placeholder ${p} is still present (PL must approve the value)`);
  const cfg = JSON.parse(read(path.join(root, 'config/hosted-firebase.json')));
  if (!cfg.hostingDomain) fail('deploy: config/hosted-firebase.json hostingDomain is not set (PL decision P7)');
}
const al = path.join(pub, '.well-known/assetlinks.json');
if (fs.existsSync(al) || deploy) {
  const fp = JSON.parse(read(path.join(root, 'config/signing-fingerprints.json')));
  const problems = fs.existsSync(al) ? validateAssetLinks(JSON.parse(read(al)), fp) : ['missing .well-known/assetlinks.json'];
  for (const p of problems) fail(`assetlinks: ${p}`);
}

if (failures.length) {
  for (const f of failures) console.log(`FAIL: ${f}`);
  process.exit(1);
}
console.log(`PASS: hosting site (${deploy ? 'deploy-ready' : 'template'}; ${files.length} files; placeholders: ${[...placeholdersSeen].sort().join(', ') || 'none'}).`);
