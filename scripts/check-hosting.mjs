#!/usr/bin/env node
// BC-PLAY-READY-01 R4a (PL-PP-WP03-65): static checks of the Firebase Hosting site in
// backend/hosting/public and its configuration in backend/firebase.json.
//
//   node scripts/check-hosting.mjs [--deploy] [repo-root]
//
// Default (template) mode, run by FORGE: the site is safe to serve and complete, and the only
// unresolved value is the PL-approval placeholder {{EFFECTIVE_DATE}}.
// WP-A (CM-WPA-LEGAL-01): the public contact address is the PL-approved support@baileyscart.com (no
// longer a placeholder); it is the only email address a page may link to. The terms page is required,
// and the three legal pages link to each other and carry the pinned disclosures below.
// --deploy (run before `firebase deploy --only hosting`): additionally no placeholder may remain,
// config/hosted-firebase.json must name the hosting domain, and .well-known/assetlinks.json must
// exist and name exactly the Play app-signing certificate (scripts/make-assetlinks.mjs).
//
// What "safe" means here (invite-code confidentiality, PL decision B1): every page loads only
// same-origin resources under a strict CSP, sends no referrer, has no inline script or style, no
// forms, frames or external resources; join.js makes no network request and strips the fragment.
//
// R4b branding (PL approval 2026-12-09, register BC-R4b-BRAND): exactly the approved brand files are
// allowed, with checked dimensions; the only <img> allowed is the same-origin logo; every page links
// the favicons, the Apple touch icon, the web manifest and the brand theme colour; the manifest is
// pinned (name, display "browser", colours, icons that exist at their declared sizes); the CSP gains
// exactly manifest-src 'self'.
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

const PLACEHOLDERS = new Set(['{{EFFECTIVE_DATE}}']);
/** PL-approved public contact address (WP-A, CM-WPA-LEGAL-01). */
export const CONTACT_EMAIL = 'support@baileyscart.com';
const LEGAL_PAGES = ['privacy.html', 'terms.html', 'delete-account.html'];
const PLAY_URL = 'https://play.google.com/store/apps/details?id=com.penningtonlabs.baileyscart';
const REQUIRED_PAGES = ['index.html', 'privacy.html', 'terms.html', 'delete-account.html', 'join.html', '404.html'];
const BRAND_GREEN = '#218B13';
// Approved brand files and their exact pixel sizes (PNG) or contained sizes (ICO).
const BRAND_FILES = {
  'favicon.ico': [16, 32, 48],
  'favicon-16x16.png': [16],
  'favicon-32x32.png': [32],
  'apple-touch-icon.png': [180],
  'android-chrome-192x192.png': [192],
  'android-chrome-512x512.png': [512],
};
const BRAND_IMG_SRCS = new Set(['/android-chrome-192x192.png']);
const REQUIRED_HEAD = [
  '<link rel="icon" href="/favicon.ico" sizes="48x48">',
  '<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32x32.png">',
  '<link rel="icon" type="image/png" sizes="16x16" href="/favicon-16x16.png">',
  '<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">',
  '<link rel="manifest" href="/site.webmanifest">',
  `<meta name="theme-color" content="${BRAND_GREEN}">`,
];

/** Pixel sizes in a PNG (from IHDR, must be RGBA 8-bit) or an ICO directory; null if neither. */
export function imageSizes(buf) {
  if (buf.length > 33 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    const w = buf.readUInt32BE(16), hh = buf.readUInt32BE(20), depth = buf[24], type = buf[25];
    return w === hh && depth === 8 && type === 6 ? [w] : [`${w}x${hh} depth ${depth} type ${type}`];
  }
  if (buf.length > 6 && buf.readUInt16LE(0) === 0 && buf.readUInt16LE(2) === 1) {
    const n = buf.readUInt16LE(4);
    return Array.from({ length: n }, (_, i) => buf[6 + 16 * i] || 256).sort((a, b) => a - b);
  }
  return null;
}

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
  const want = { 'default-src': "'none'", 'script-src': "'self'", 'style-src': "'self'", 'img-src': "'self'", 'manifest-src': "'self'", 'base-uri': "'none'", 'form-action': "'none'", 'frame-ancestors': "'none'" };
  for (const [k, v] of Object.entries(want)) if (directives[k] !== v) fail(`CSP ${k} must be exactly ${v} (got ${directives[k] ?? 'nothing'})`);
  for (const k of Object.keys(directives)) if (!(k in want)) fail(`CSP has an unexpected directive ${k}`);
  if (header('Referrer-Policy') !== 'no-referrer') fail('Referrer-Policy must be no-referrer');
  if (header('X-Content-Type-Options') !== 'nosniff') fail('X-Content-Type-Options must be nosniff');
  const mf = (h.headers ?? []).find((x) => x.source === '/site.webmanifest');
  if (mf?.headers?.find((x) => x.key.toLowerCase() === 'content-type')?.value !== 'application/manifest+json') fail('/site.webmanifest must be served as application/manifest+json');
}

// ---- pages ----
const files = fs.existsSync(pub) ? fs.readdirSync(pub, { recursive: true }).map((f) => String(f).replaceAll('\\', '/')) : [];
for (const p of REQUIRED_PAGES) if (!files.includes(p)) fail(`missing page ${p}`);
const allowedFiles = new Set([...REQUIRED_PAGES, 'join.js', 'styles.css', 'site.webmanifest', ...Object.keys(BRAND_FILES), '.well-known', '.well-known/assetlinks.json']);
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
  if (/<(form|iframe|object|embed|video|audio|source|base|picture|svg)\b/i.test(html)) fail(`${f}: forbidden element`);
  for (const m of html.matchAll(/<img\b[^>]*>/gi)) {
    const src = /\bsrc="([^"]*)"/i.exec(m[0])?.[1];
    if (!BRAND_IMG_SRCS.has(src)) fail(`${f}: image ${src ?? '(no src)'} not allowed (only the brand logo)`);
    if (!/\balt="[^"]+"/i.test(m[0])) fail(`${f}: the logo image needs alt text`);
    if (/\bsrcset=/i.test(m[0])) fail(`${f}: srcset not allowed`);
  }
  for (const tag of REQUIRED_HEAD) if (!html.includes(tag)) fail(`${f}: missing ${tag}`);
  for (const m of html.matchAll(/<script\b[^>]*\bsrc="([^"]*)"/gi)) {
    if (!(f === 'join.html' && m[1] === '/join.js')) fail(`${f}: script ${m[1]} not allowed`);
  }
  for (const m of html.matchAll(/\b(?:href|src)="([^"]*)"/gi)) {
    const u = m[1];
    const ok = (u.startsWith('/') && !u.startsWith('//')) || u === PLAY_URL || new RegExp(`^mailto:${CONTACT_EMAIL.replace(/\./g, '\\.')}(\\?subject=[A-Za-z0-9%._-]+)?$`).test(u);
    if (!ok) fail(`${f}: link or resource not allowed: ${u}`);
  }
  if (!/Pennington Labs/.test(html) && f !== '404.html') fail(`${f}: must name the publisher, Pennington Labs`);
}

// ---- brand files and the web manifest ----
for (const [name, sizes] of Object.entries(BRAND_FILES)) {
  if (!files.includes(name)) { fail(`missing brand file ${name}`); continue; }
  const got = imageSizes(fs.readFileSync(path.join(pub, name)));
  if (JSON.stringify(got) !== JSON.stringify(sizes)) fail(`${name}: expected ${name.endsWith('.ico') ? 'ICO sizes' : 'an RGBA 8-bit PNG of'} ${sizes.join('/')} px, got ${JSON.stringify(got)}`);
}
if (files.includes('site.webmanifest')) {
  let m = null;
  try { m = JSON.parse(read(path.join(pub, 'site.webmanifest'))); } catch { fail('site.webmanifest is not valid JSON'); }
  if (m) {
    const keys = Object.keys(m).sort().join(',');
    if (keys !== 'background_color,display,icons,name,short_name,theme_color') fail(`site.webmanifest: unexpected keys ${keys}`);
    if (m.name !== "Bailey's Cart" || m.short_name !== "Bailey's Cart") fail('site.webmanifest: name and short_name must be "Bailey\'s Cart"');
    if (m.display !== 'browser') fail('site.webmanifest: display must be "browser" (a website, not an installable app)');
    if (m.theme_color !== BRAND_GREEN) fail(`site.webmanifest: theme_color must be ${BRAND_GREEN}`);
    if (m.background_color !== '#FFFFFF') fail('site.webmanifest: background_color must be #FFFFFF');
    for (const icon of Array.isArray(m.icons) ? m.icons : []) {
      const name = String(icon.src ?? '').replace(/^\//, '');
      if (!/^\/[a-z0-9-]+\.png$/.test(String(icon.src)) || !files.includes(name)) { fail(`site.webmanifest: icon ${icon.src} is not a same-origin brand PNG`); continue; }
      const px = imageSizes(fs.readFileSync(path.join(pub, name)))?.[0];
      if (icon.sizes !== `${px}x${px}` || icon.type !== 'image/png') fail(`site.webmanifest: icon ${icon.src} declares ${icon.sizes} but is ${px}x${px}`);
    }
    if (!Array.isArray(m.icons) || m.icons.length !== 2) fail('site.webmanifest: exactly the 192 and 512 icons');
  }
} else fail('missing site.webmanifest');

const del = files.includes('delete-account.html') ? read(path.join(pub, 'delete-account.html')) : '';
for (const needle of ['id="in-app"', 'id="without-app"', 'You do not need the app installed', 'from the email address you use to sign in', 'id="what-is-deleted"', 'id="what-is-kept"', "Bailey's Cart", 'mailto:']) {
  if (!del.includes(needle)) fail(`delete-account.html: missing "${needle}" (the no-app deletion request path)`);
}
// BC-R4b F-1 (PL rules 1-6, register v1.27; PL-PP-WP03-71): personal account deletion is described apart
// from owner-authorized family deletion, and every signed-in user is told where Delete account is.
for (const needle of ['your personal account', "Only a family's owner", 'whether or not they belong to a family', 'id="if-member"', 'The families themselves are not affected', 'A member cannot delete a family or another member', 'id="if-owner"', 'Your family is also closed and deleted', 'Your members keep their own accounts', 'Ownership cannot be passed']) {
  if (!del.includes(needle)) fail(`delete-account.html: missing "${needle}" (F-1: personal vs owner-authorized family deletion)`);
}
// BC-ELIG-01 (register v1.29; PL-PP-WP03-78): the pages describe the implemented trial-eligibility rules.
for (const needle of ['during the beta they cannot start their own family', 'A protected code made from your email address']) {
  if (!del.includes(needle)) fail(`delete-account.html: missing "${needle}" (BC-ELIG-01 trial eligibility)`);
}
if (del.includes('which includes a free trial only if')) fail('delete-account.html: describes the superseded R-3 trial rule');
const priv = files.includes('privacy.html') ? read(path.join(pub, 'privacy.html')) : '';
for (const needle of ['What we collect', 'How long we keep it', 'href="/delete-account"', 'mailto:', 'personal account deletion', 'family deletion):</strong> only the owner', 'Trial eligibility', 'for 400 days after the last such account is deleted', '<h2>Free trial</h2>']) {
  if (!priv.includes(needle)) fail(`privacy.html: missing "${needle}"`);
}
// WP-A (CM-WPA-LEGAL-01; PL-PP-WP03-134): the terms page exists; every legal page names the approved contact
// address and links to the other two; the privacy policy and the terms state the implemented trial rules:
// view-only at the end of the trial with nothing deleted (D-BETA-2), no late joining (D-ELIG-3, BC-ELIG-03),
// no charge (D-BETA-1) and the beta audience.
const terms = files.includes('terms.html') ? read(path.join(pub, 'terms.html')) : '';
const legal = { 'privacy.html': priv, 'terms.html': terms, 'delete-account.html': del };
for (const [f, html] of Object.entries(legal)) {
  if (!html.includes(`mailto:${CONTACT_EMAIL}`)) fail(`${f}: must give the contact address ${CONTACT_EMAIL}`);
  for (const other of LEGAL_PAGES.filter((x) => x !== f)) if (!html.includes(`href="/${other.replace('.html', '')}"`)) fail(`${f}: must link to /${other.replace('.html', '')}`);
}
for (const [f, html] of [['privacy.html', priv], ['terms.html', terms]]) {
  if (!html.includes('Effective {{EFFECTIVE_DATE}}') && !deploy) fail(`${f}: must show the effective date`);
  for (const needle of ['21-day free trial', 'becomes view-only for everyone', 'Your list is not deleted', 'new members cannot join it', 'you will never be charged', '18 or older']) {
    if (!html.includes(needle)) fail(`${f}: missing "${needle}" (WP-A trial and audience disclosure)`);
  }
}
for (const needle of ['id="trial"', 'id="content"', 'id="sync"', 'expires and is not sent']) {
  if (!terms.includes(needle)) fail(`terms.html: missing "${needle}"`);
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
