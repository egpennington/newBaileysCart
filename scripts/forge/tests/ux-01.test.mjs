// BC-UX-01 (PL authorization 2026-12-11; PL-PP-WP03-88, -91; negative controls NC-256, NC-257).
// - No shopping progress indicator, completion percentage or gamification in the app (PL decision).
// - The approved brand files are unchanged: the launcher icons, the Play icon, the master artwork and
//   the website icons and manifest. The app's header draws the existing launcher foreground; nothing
//   is regenerated. Text files are compared with LF line endings so a Windows checkout gives the same hash.
import { strict as assert } from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const APP_MAIN = path.join(root, 'android/app/src/main');

const BRAND_PINS = [
  ['android/app/src/main/res/mipmap-hdpi/ic_launcher_foreground.png', '442ff91b0bccee721e94ea707bfa98f8a6f2840158d7973d956afdb7b0cd067e'],
  ['android/app/src/main/res/mipmap-hdpi/ic_launcher_monochrome.png', '49262bda8557fdd2296687a292dbfa213438e0874cd50cab2737e0655aaddad8'],
  ['android/app/src/main/res/mipmap-mdpi/ic_launcher_foreground.png', '30470bfba8753581285ebb024b8df21eee8cc4a4e475f32a01ce94c94695b581'],
  ['android/app/src/main/res/mipmap-mdpi/ic_launcher_monochrome.png', '9b4c58f79de19d26963daf345ede24db6057f75e95d85906b34c4fec28c397eb'],
  ['android/app/src/main/res/mipmap-xhdpi/ic_launcher_foreground.png', 'a660c805f524c3aae12a797f0b498daf6004eff4881812d77b68194adc4c8744'],
  ['android/app/src/main/res/mipmap-xhdpi/ic_launcher_monochrome.png', 'a76056522bf50307e388a2565f6fdee8b1f75ce576a8de74cc8341ed43482173'],
  ['android/app/src/main/res/mipmap-xxhdpi/ic_launcher_foreground.png', 'c5e2b98d662e89f6e75acde9107f5dd4247a8572921a1ba778dd732decd55a58'],
  ['android/app/src/main/res/mipmap-xxhdpi/ic_launcher_monochrome.png', 'e3c5a4e13b1d756a18dd907887d0d66f3d63cc23963bc79fedf16f42cec64e9b'],
  ['android/app/src/main/res/mipmap-xxxhdpi/ic_launcher_foreground.png', '64cf04682257732fcbda3bd383837b27ec0909233b26027362c60fbc2d299b9f'],
  ['android/app/src/main/res/mipmap-xxxhdpi/ic_launcher_monochrome.png', '48838624051f5b0a56e38b89ef6e272508d23524f2c3ba17bc212cac754ea8a9'],
  ['backend/hosting/public/android-chrome-192x192.png', '8ed410eb154df5111f15aca632eed17032d3aa736c8973e91b49e337dd62f2bf'],
  ['backend/hosting/public/android-chrome-512x512.png', '42c9f30a513f46032cecc377ccf82f3efb1e48f6eec4187d07a4ce7693cafca3'],
  ['backend/hosting/public/apple-touch-icon.png', 'e787bae2e19f2b3613882caa6a46de56badd317d7a805478411c8fa3cbe2a04c'],
  ['backend/hosting/public/favicon-16x16.png', 'a57b441cdf24074abb5e982eb05ed237f66ae57fcb7f4673949a0c4b16020845'],
  ['backend/hosting/public/favicon-32x32.png', 'b21f8fb026bda94966e35e393c2e673c5856ac5d64be8c1160f3326dea266dea'],
  ['backend/hosting/public/favicon.ico', 'f21b6ccf79b1a6c2587e69549d3fecbdf21116170fc35a03aaf312d5fde4e03f'],
  ['docs/branding/baileyCartIcon-master.png', '717033eab8cbf861eaf674f7ef36b52aaff1332be235a679aea47e28cc51f506'],
  ['docs/branding/play-icon-512.png', 'a582b435c98ed61f16cf9d43182a00f032d242a489be526a0e12630cbf69663c'],
  ['android/app/src/main/res/mipmap-anydpi/ic_launcher.xml', 'b417bcbc173b72afaabf85c7aab3abc2064265ee263ba9ac19c81663deba0d34'],
  ['android/app/src/main/res/mipmap-anydpi/ic_launcher_round.xml', 'b417bcbc173b72afaabf85c7aab3abc2064265ee263ba9ac19c81663deba0d34'],
  ['backend/hosting/public/site.webmanifest', '3c912ab06b3fbbe7605c047e97c42390764962e476c2c5bdb9204b4727a286e0'],
];

function sha256(rel) {
  let bytes = fs.readFileSync(path.join(root, rel));
  if (/\.(xml|webmanifest)$/.test(rel)) bytes = Buffer.from(bytes.toString('utf8').replace(/\r\n/g, '\n'), 'utf8');
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function sources(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? sources(p) : /\.(kt|xml)$/.test(e.name) ? [p] : [];
  });
}

/** Progress bars, completion percentages or score-like UI. */
export const PROGRESS_PATTERNS = [
  /\bLinearProgressIndicator\b/,
  /\bCircularProgressIndicator\b/,
  /<ProgressBar\b/,
  /\b(percent|percentage)\s*(complete|done|bought|purchased)/i,
  /\bshopping\s*progress\b/i,
  /\b(streak|badge|achievement|points earned)\b/i,
];

export function progressFindings(files) {
  const found = [];
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    for (const re of PROGRESS_PATTERNS) if (re.test(text)) found.push(`${path.relative(root, f)}: ${re}`);
  }
  return found;
}

describe('BC-UX-01 guards', () => {
  test('no shopping progress indicator, percentage or gamification in the app (NC-256)', () => {
    assert.deepEqual(progressFindings(sources(APP_MAIN)), []);
  });

  test('the guard itself detects a progress bar (positive control)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ux01-'));
    try {
      const f = path.join(tmp, 'Bad.kt');
      fs.writeFileSync(f, 'LinearProgressIndicator(progress = { bought / total })');
      assert.equal(progressFindings([f]).length, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  for (const [rel, expected] of BRAND_PINS) {
    test(`approved brand file unchanged: ${rel} (NC-257)`, () => assert.equal(sha256(rel), expected));
  }

  test('the header uses the existing launcher foreground, not a new image', () => {
    const screens = fs.readFileSync(path.join(APP_MAIN, 'kotlin/com/penningtonlabs/baileyscart/family/FamilyScreens.kt'), 'utf8');
    assert.match(screens, /painterResource\(R\.mipmap\.ic_launcher_foreground\)/);
  });
});
