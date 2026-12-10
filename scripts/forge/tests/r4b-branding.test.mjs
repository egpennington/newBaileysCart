// BC-PLAY-READY-01 R4b branding (PL approval 2026-12-09; register BC-R4b-BRAND; PL-PP-WP03-68).
// - Android: the adaptive launcher icon (white background, frameless foreground, monochrome layer),
//   every density at its exact size, RGBA, and the artwork inside the 66 dp safe zone.
// - Web: the approved brand files, the manifest and the narrow CSP addition, through
//   scripts/check-hosting.mjs on copies of the site (negative controls NC-176 to NC-183).
// - The master artwork is pinned; the Play icon is 512 x 512 and fully opaque.
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const RES = path.join(root, 'android/app/src/main/res');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const MASTER_SHA256 = '717033eab8cbf861eaf674f7ef36b52aaff1332be235a679aea47e28cc51f506';
const DENSITIES = { mdpi: 108, hdpi: 162, xhdpi: 216, xxhdpi: 324, xxxhdpi: 432 };
const SAFE_ZONE_DP = 33; // 66 dp diameter circle on the 108 dp canvas

/** Decode an 8-bit, non-interlaced RGBA PNG: { width, height, rgba }. */
export function decodePng(buf) {
  assert.ok(buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'PNG signature');
  let i = 8, width, height, depth, type, interlace;
  const idat = [];
  while (i < buf.length) {
    const len = buf.readUInt32BE(i), kind = buf.toString('latin1', i + 4, i + 8), data = buf.subarray(i + 8, i + 8 + len);
    if (kind === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); depth = data[8]; type = data[9]; interlace = data[12]; }
    if (kind === 'IDAT') idat.push(data);
    i += 12 + len;
  }
  assert.equal(depth, 8, 'bit depth 8');
  assert.equal(type, 6, 'RGBA');
  assert.equal(interlace, 0, 'not interlaced');
  const raw = zlib.inflateSync(Buffer.concat(idat)), bpp = 4, stride = width * bpp, rgba = Buffer.alloc(height * stride);
  let prev = Buffer.alloc(stride), p = 0;
  for (let y = 0; y < height; y++) {
    const f = raw[p++], line = Buffer.from(raw.subarray(p, p + stride)); p += stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? line[x - bpp] : 0, b = prev[x], c = x >= bpp ? prev[x - bpp] : 0;
      let pred = 0;
      if (f === 1) pred = a; else if (f === 2) pred = b; else if (f === 3) pred = (a + b) >> 1;
      else if (f === 4) { const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c); pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      line[x] = (line[x] + pred) & 255;
    }
    line.copy(rgba, y * stride); prev = line;
  }
  return { width, height, rgba };
}

/** Largest distance (in dp) from the centre of any visible pixel; `ink` decides what counts. */
function inkRadiusDp(png, ink) {
  const { width, rgba } = png, c = width / 2, perDp = width / 108;
  let worst = 0;
  for (let y = 0; y < width; y++) for (let x = 0; x < width; x++) {
    const o = (y * width + x) * 4;
    if (ink(rgba[o], rgba[o + 1], rgba[o + 2], rgba[o + 3])) worst = Math.max(worst, Math.hypot(x + 0.5 - c, y + 0.5 - c));
  }
  return worst / perDp;
}
const fgInk = (r, g, b, a) => a > 32 && Math.min(r, g, b) < 235; // white on the white background is invisible
const monoInk = (r, g, b, a) => a > 32;

describe('Android launcher icon (PL-PP-WP03-68)', () => {
  test('the manifest uses the adaptive icon; the green placeholder is gone', () => {
    const m = read('android/app/src/main/AndroidManifest.xml');
    assert.match(m, /android:icon="@mipmap\/ic_launcher"/);
    assert.match(m, /android:roundIcon="@mipmap\/ic_launcher_round"/);
    assert.doesNotMatch(m, /ic_launcher_placeholder/);
    assert.equal(fs.existsSync(path.join(RES, 'drawable/ic_launcher_placeholder.xml')), false);
  });
  test('both adaptive icons have exactly the white background, the foreground and the monochrome layer', () => {
    for (const n of ['ic_launcher', 'ic_launcher_round']) {
      const x = fs.readFileSync(path.join(RES, `mipmap-anydpi/${n}.xml`), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
      const layers = [...x.matchAll(/<(background|foreground|monochrome) android:drawable="([^"]+)"/g)].map((m) => `${m[1]}=${m[2]}`);
      assert.deepEqual(layers, ['background=@color/ic_launcher_background', 'foreground=@mipmap/ic_launcher_foreground', 'monochrome=@mipmap/ic_launcher_monochrome'], n);
    }
    assert.match(fs.readFileSync(path.join(RES, 'values/ic_launcher_background.xml'), 'utf8'), /<color name="ic_launcher_background">#FFFFFF<\/color>/);
  });
  for (const [d, size] of Object.entries(DENSITIES)) {
    test(`${d}: foreground and monochrome are ${size} x ${size} RGBA, inside the ${SAFE_ZONE_DP} dp safe zone`, () => {
      const fg = decodePng(fs.readFileSync(path.join(RES, `mipmap-${d}/ic_launcher_foreground.png`)));
      const mono = decodePng(fs.readFileSync(path.join(RES, `mipmap-${d}/ic_launcher_monochrome.png`)));
      for (const png of [fg, mono]) assert.deepEqual([png.width, png.height], [size, size]);
      assert.ok(inkRadiusDp(fg, fgInk) <= SAFE_ZONE_DP, `foreground ink radius ${inkRadiusDp(fg, fgInk).toFixed(1)} dp`);
      assert.ok(inkRadiusDp(mono, monoInk) <= SAFE_ZONE_DP, `monochrome ink radius ${inkRadiusDp(mono, monoInk).toFixed(1)} dp`);
      let transparent = 0;
      for (let o = 3; o < mono.rgba.length; o += 4) if (mono.rgba[o] === 0) transparent++;
      assert.ok(transparent > mono.rgba.length / 8, 'the monochrome layer is a silhouette (mostly transparent)');
    });
  }
  test('no legacy or duplicate launcher bitmaps', () => {
    const all = fs.readdirSync(RES, { recursive: true }).map(String);
    assert.deepEqual(all.filter((f) => /ic_launcher(\.png|\.webp|_round\.png)$/.test(f)), []);
  });
});

describe('master artwork and Play icon', () => {
  test('the master artwork is the approved, unmodified file', () => {
    const b = fs.readFileSync(path.join(root, 'docs/branding/baileyCartIcon-master.png'));
    assert.equal(crypto.createHash('sha256').update(b).digest('hex'), MASTER_SHA256);
  });
  test('the Play icon is 512 x 512 RGBA, fully opaque and under 1 MB', () => {
    const f = path.join(root, 'docs/branding/play-icon-512.png');
    assert.ok(fs.statSync(f).size < 1024 * 1024);
    const png = decodePng(fs.readFileSync(f));
    assert.deepEqual([png.width, png.height], [512, 512]);
    for (let o = 3; o < png.rgba.length; o += 4) if (png.rgba[o] !== 255) assert.fail('Play icon has a transparent pixel');
  });
});

// ---- web branding through check-hosting on copies of the site ----
const HOSTING = path.join(root, 'scripts/check-hosting.mjs');
const PUB = 'backend/hosting/public';
function siteCopy(mutate = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-brand-'));
  fs.cpSync(path.join(root, 'backend/hosting'), path.join(dir, 'backend/hosting'), { recursive: true });
  fs.copyFileSync(path.join(root, 'backend/firebase.json'), path.join(dir, 'backend/firebase.json'));
  fs.mkdirSync(path.join(dir, 'config'));
  for (const f of ['hosted-firebase.json', 'signing-fingerprints.json']) fs.copyFileSync(path.join(root, 'config', f), path.join(dir, 'config', f));
  for (const [rel, fn] of Object.entries(mutate)) {
    const p = path.join(dir, rel);
    const before = fs.existsSync(p) ? fs.readFileSync(p) : Buffer.alloc(0);
    const after = fn(before);
    if (after === null) fs.rmSync(p); else fs.writeFileSync(p, after);
  }
  return dir;
}
const hosting = (dir) => spawnSync(process.execPath, [HOSTING, dir], { encoding: 'utf8' });
const text = (f) => (b) => f(b.toString('utf8'));
const json = (f) => text((s) => JSON.stringify(f(JSON.parse(s)), null, 2));
const cspEdit = (f) => json((fb) => { const h = fb.hosting.headers[0].headers.find((x) => x.key === 'Content-Security-Policy'); h.value = f(h.value); return fb; });

describe('web branding (PL-PP-WP03-68; NC-176 to NC-183 detectors)', () => {
  test('the real branded site passes', () => {
    const r = hosting(root);
    assert.equal(r.status, 0, r.stdout);
  });
  const failing = [
    ['NC-176: an external image', { [`${PUB}/index.html`]: text((s) => s.replace('</body>', '<img src="https://cdn.example.test/logo.png" alt="x"></body>')) }, /image https:\/\/cdn\.example\.test\/logo\.png not allowed/],
    ['NC-177: another local image and an unlisted file', { [`${PUB}/extra.png`]: () => fs.readFileSync(path.join(root, PUB, 'favicon-16x16.png')), [`${PUB}/index.html`]: text((s) => s.replace('</body>', '<img src="/extra.png" alt="x"></body>')) }, /image \/extra\.png not allowed[\s\S]*|unexpected file in hosting\/public: extra\.png/],
    ['NC-178: the manifest presents the site as an installable app', { [`${PUB}/site.webmanifest`]: json((m) => ({ ...m, display: 'standalone' })) }, /display must be "browser"/],
    ['NC-179: the manifest loses the brand name and colour', { [`${PUB}/site.webmanifest`]: json((m) => ({ ...m, name: '', theme_color: '#ffffff' })) }, /name and short_name must be[\s\S]*theme_color must be #218B13|theme_color must be #218B13/],
    ['NC-180: a manifest icon declares the wrong size', { [`${PUB}/site.webmanifest`]: json((m) => ({ ...m, icons: [m.icons[0], { ...m.icons[1], sizes: '256x256' }] })) }, /declares 256x256 but is 512x512/],
    ['NC-181: a favicon at the wrong size', { [`${PUB}/favicon-16x16.png`]: () => fs.readFileSync(path.join(root, PUB, 'favicon-32x32.png')) }, /favicon-16x16\.png: expected an RGBA 8-bit PNG of 16 px, got \[32\]/],
    ['NC-182: the CSP widens manifest-src', { 'backend/firebase.json': cspEdit((v) => v.replace("manifest-src 'self'", 'manifest-src *')) }, /CSP manifest-src must be exactly 'self'/],
    ['NC-182b: the CSP drops manifest-src', { 'backend/firebase.json': cspEdit((v) => v.replace(" manifest-src 'self';", '')) }, /CSP manifest-src must be exactly 'self' \(got nothing\)/],
    ['NC-183: a page without the manifest link', { [`${PUB}/privacy.html`]: text((s) => s.replace('<link rel="manifest" href="/site.webmanifest">\n', '')) }, /privacy\.html: missing <link rel="manifest"/],
    ['NC-183b: the manifest served without its content type', { 'backend/firebase.json': json((fb) => { fb.hosting.headers = fb.hosting.headers.filter((x) => x.source !== '/site.webmanifest'); return fb; }) }, /must be served as application\/manifest\+json/],
  ];
  for (const [label, mutate, expected] of failing) {
    test(`fails: ${label}`, () => {
      const r = hosting(siteCopy(mutate));
      assert.equal(r.status, 1, r.stdout);
      assert.match(r.stdout, expected);
    });
  }
});
