"""Bailey's Cart branding assets (R4b, PL authorization BC-R4b-BRAND, 2026-12-08).

Reads the approved master artwork (never modified) and writes candidate assets plus preview sheets
for PL approval. Usage (Pillow in an isolated environment):
    python make_brand_assets.py <master.png> <out-dir>

Outputs
  web/         favicon.ico (16/32/48), favicon-16x16.png, favicon-32x32.png, android-chrome-192x192.png,
               android-chrome-512x512.png: the framed artwork with TRANSPARENT corners;
               apple-touch-icon.png (180): frameless on white (iOS shows transparency as black)
  play/        play-icon-512.png: frameless, full-bleed white square, 32-bit RGBA, no alpha holes
  android/     mipmap-<density>/ic_launcher_foreground.png and ic_launcher_monochrome.png
               (108 dp layers: mdpi 108 px ... xxxhdpi 432 px)
  preview/     preview sheets for the PL
"""
import math
import os
import sys

from PIL import Image, ImageDraw, ImageFilter

MASTER, OUT = sys.argv[1], sys.argv[2]
BRAND_GREEN = None  # sampled below


def ensure(d):
    os.makedirs(d, exist_ok=True)
    return d


src = Image.open(MASTER).convert('RGB')
W, H = src.size
assert W == H, 'master must be square'
px = src.load()

# ---- geometry of the frame: outer rounded square (black outside) and inner white panel ----
def is_black(c):
    return max(c) < 60


def is_white(c):
    return min(c) > 225


# corner radius from the black corner area: walk the top rows, find where black stops
def black_run(y):
    x = 0
    while x < W // 2 and is_black(px[x, y]):
        x += 1
    return x


# fit radius r: for rows y < r, black run = r - sqrt(r^2 - (r - y)^2)
samples = [(y, black_run(y)) for y in range(0, 200, 4)]
best = None
for r in range(150, 500):
    err = 0.0
    for y, run in samples:
        if y >= r:
            continue
        expect = r - math.sqrt(max(0.0, r * r - (r - y) ** 2))
        err += (expect - run) ** 2
    if best is None or err < best[1]:
        best = (r, err)
OUTER_R = best[0]

# frame thickness along the middle row: green from the left edge until white
x = 0
while x < W // 2 and not is_white(px[x, H // 2]):
    x += 1
FRAME = x  # first white column
# inner panel radius: outer radius minus frame thickness (concentric)
INNER_R = max(8, OUTER_R - FRAME)

# brand green: the median of frame pixels on the middle row
greens = sorted(px[i, H // 2] for i in range(4, FRAME - 4))
BRAND_GREEN = greens[len(greens) // 2]


def rounded_mask(size, inset, radius, scale=4):
    """Anti-aliased rounded-square mask (L), drawn at `scale`x and downsampled."""
    big = Image.new('L', (size * scale, size * scale), 0)
    ImageDraw.Draw(big).rounded_rectangle(
        [inset * scale, inset * scale, (size - inset) * scale - 1, (size - inset) * scale - 1],
        radius=radius * scale, fill=255)
    return big.resize((size, size), Image.LANCZOS)


# ---- 1. framed artwork with transparent corners (web icons) ----
outer = rounded_mask(W, 2, OUTER_R - 2)  # 2 px inset drops the dark anti-aliased fringe
framed = src.convert('RGBA')
framed.putalpha(outer)

# ---- 2. frameless artwork: inner panel content on white ----
inner = rounded_mask(W, FRAME + 12, INNER_R - 4)  # the frame's soft inner ring is up to ~54 px thick at the top
white = Image.new('RGB', (W, H), (255, 255, 255))
frameless_full = Image.composite(src, white, inner)
# bounding box of the artwork (non-white) inside the panel
fp = frameless_full.load()
xs, ys = [], []
EDGE = FRAME + 26  # measure the artwork away from the frame ring; the artwork itself starts ~100 px in
for y in range(EDGE, H - EDGE, 2):
    for x in range(EDGE, W - EDGE, 2):
        if min(fp[x, y]) < 235:
            xs.append(x)
            ys.append(y)
ART = (min(xs), min(ys), max(xs) + 1, max(ys) + 1)
PAD = 6
ART = (max(0, ART[0] - PAD), max(0, ART[1] - PAD), min(W, ART[2] + PAD), min(H, ART[3] + PAD))
art = frameless_full.crop(ART)
# the master's panel is off-white (~254); snap near-white to pure white so no panel edge shows
art = art.point(lambda v: 255 if v >= 246 else v)


def on_square(img, size, fraction, bg=(255, 255, 255, 255)):
    """Center `img` on a square canvas so its longer side is `fraction` of the canvas."""
    canvas = Image.new('RGBA', (size, size), bg)
    aw, ah = img.size
    s = fraction * size / max(aw, ah)
    r = img.convert('RGBA').resize((max(1, round(aw * s)), max(1, round(ah * s))), Image.LANCZOS)
    canvas.alpha_composite(r, ((size - r.width) // 2, (size - r.height) // 2))
    return canvas


# ---- 3. monochrome silhouette: the dark outline work of the artwork, as alpha ----
gray = art.convert('L')
mono_alpha = gray.point(lambda v: 255 if v < 90 else (0 if v > 150 else int((150 - v) * 255 / 60)))
mono = Image.new('RGBA', art.size, (255, 255, 255, 0))
mono.putalpha(mono_alpha)

# ---- write assets ----
web = ensure(os.path.join(OUT, 'web'))
for s in (16, 32):
    framed.resize((s, s), Image.LANCZOS).save(os.path.join(web, f'favicon-{s}x{s}.png'))
framed.resize((48, 48), Image.LANCZOS).save(os.path.join(web, 'favicon.ico'), sizes=[(16, 16), (32, 32), (48, 48)])
for s in (192, 512):
    framed.resize((s, s), Image.LANCZOS).save(os.path.join(web, f'android-chrome-{s}x{s}.png'))
on_square(art, 180, 0.84).save(os.path.join(web, 'apple-touch-icon.png'))

play = ensure(os.path.join(OUT, 'play'))
on_square(art, 512, 0.84).save(os.path.join(play, 'play-icon-512.png'))

# adaptive layers: 108 dp canvas; FOREGROUND_FRACTION of the canvas for the art's longer side
FOREGROUND_FRACTION = float(os.environ.get('BC_FG_FRACTION', '0.66'))
DENSITIES = {'mdpi': 108, 'hdpi': 162, 'xhdpi': 216, 'xxhdpi': 324, 'xxxhdpi': 432}
android = ensure(os.path.join(OUT, 'android'))
for d, s in DENSITIES.items():
    dd = ensure(os.path.join(android, f'mipmap-{d}'))
    on_square(art, s, FOREGROUND_FRACTION, bg=(255, 255, 255, 0)).save(os.path.join(dd, 'ic_launcher_foreground.png'))
    on_square(mono, s, FOREGROUND_FRACTION, bg=(255, 255, 255, 0)).save(os.path.join(dd, 'ic_launcher_monochrome.png'))

# ---- previews ----
prev = ensure(os.path.join(OUT, 'preview'))
FG = on_square(art, 432, FOREGROUND_FRACTION, bg=(255, 255, 255, 0))
BG = Image.new('RGBA', (432, 432), (255, 255, 255, 255))
layer = Image.alpha_composite(BG, FG)


def shape(kind, size=432):
    m = Image.new('L', (size * 4, size * 4), 0)
    d = ImageDraw.Draw(m)
    # launchers show the central 72 dp of the 108 dp layer (2/3 of the canvas)
    lo, hi = size * 4 // 6, size * 4 * 5 // 6
    if kind == 'circle':
        d.ellipse([lo, lo, hi, hi], fill=255)
    elif kind == 'squircle':
        d.rounded_rectangle([lo, lo, hi, hi], radius=(hi - lo) * 0.38, fill=255)
    elif kind == 'rounded square':
        d.rounded_rectangle([lo, lo, hi, hi], radius=(hi - lo) * 0.16, fill=255)
    elif kind == 'teardrop':
        d.rounded_rectangle([lo, lo, hi, hi], radius=(hi - lo) * 0.5, fill=255)
        d.rectangle([(lo + hi) // 2, (lo + hi) // 2, hi, hi], fill=255)
    return m.resize((size, size), Image.LANCZOS)


def masked(img, kind):
    out = Image.new('RGBA', img.size, (0, 0, 0, 0))
    out.paste(img, (0, 0), shape(kind, img.width))
    return out.crop((img.width // 6, img.width // 6, img.width * 5 // 6, img.width * 5 // 6))


def sheet(tiles, bg, path, label_h=0):
    tw = max(t.width for t in tiles)
    th = max(t.height for t in tiles)
    pad = 24
    S = Image.new('RGBA', (pad + len(tiles) * (tw + pad), th + 2 * pad), bg)
    for i, t in enumerate(tiles):
        S.alpha_composite(t, (pad + i * (tw + pad) + (tw - t.width) // 2, pad + (th - t.height) // 2))
    S.convert('RGB').save(path)


kinds = ['circle', 'squircle', 'rounded square', 'teardrop']
launcher_tiles = [masked(layer, k).resize((216, 216), Image.LANCZOS) for k in kinds]
for name, bg in (('light', (238, 238, 238, 255)), ('dark', (32, 33, 36, 255))):
    sheet(launcher_tiles, bg, os.path.join(prev, f'launcher-masks-{name}.png'))
# real launcher sizes (48 dp at mdpi .. xxxhdpi = 48..192 px)
sizes = [masked(layer, 'squircle').resize((s, s), Image.LANCZOS) for s in (48, 72, 96, 144, 192)]
sheet(sizes, (238, 238, 238, 255), os.path.join(prev, 'launcher-sizes.png'))
# themed (monochrome) preview: tinted silhouette on a themed background
MF = on_square(mono, 432, FOREGROUND_FRACTION, bg=(255, 255, 255, 0))
tint = Image.new('RGBA', MF.size, (255, 255, 255, 0))
tint.paste((40, 70, 40, 255), (0, 0), MF.split()[3])
themed = Image.alpha_composite(Image.new('RGBA', MF.size, (214, 232, 206, 255)), tint)
sheet([masked(themed, k).resize((216, 216), Image.LANCZOS) for k in kinds], (238, 238, 238, 255), os.path.join(prev, 'launcher-themed-monochrome.png'))
# web and Play
webtiles = [Image.open(os.path.join(web, f)).convert('RGBA') for f in ('favicon-16x16.png', 'favicon-32x32.png', 'android-chrome-192x192.png')]
webtiles = [t.resize((max(t.width, 64), max(t.height, 64)), Image.NEAREST) if t.width < 64 else t for t in webtiles]
for name, bg in (('light', (255, 255, 255, 255)), ('dark', (32, 33, 36, 255))):
    sheet(webtiles + [Image.open(os.path.join(web, 'apple-touch-icon.png')).convert('RGBA')], bg, os.path.join(prev, f'web-icons-{name}.png'))
p = Image.open(os.path.join(play, 'play-icon-512.png')).convert('RGBA')
pm = Image.new('RGBA', p.size, (0, 0, 0, 0))
pm.paste(p, (0, 0), rounded_mask(512, 0, 102))  # Play shows the icon with ~20% corner radius
sheet([p, pm], (238, 238, 238, 255), os.path.join(prev, 'play-icon-raw-and-masked.png'))

# ---- option B for tiny favicons (PL choice): the dog's head only, framed like the app icon ----
HEAD = (ART[0] + int(0.22 * (ART[2] - ART[0])), ART[1], ART[0] + int(0.80 * (ART[2] - ART[0])), ART[1] + int(0.50 * (ART[3] - ART[1])))
head = frameless_full.crop(HEAD).point(lambda v: 255 if v >= 246 else v)
optb = ensure(os.path.join(OUT, 'web-option-b-head'))
hb = on_square(head, 256, 0.92)
hbm = Image.new('RGBA', (256, 256), (0, 0, 0, 0))
hbm.paste(hb, (0, 0), rounded_mask(256, 0, 56))
for sz in (16, 32):
    hbm.resize((sz, sz), Image.LANCZOS).save(os.path.join(optb, f'favicon-{sz}x{sz}.png'))
hbm.resize((48, 48), Image.LANCZOS).save(os.path.join(optb, 'favicon.ico'), sizes=[(16, 16), (32, 32), (48, 48)])
cmp = []
for f in (os.path.join(web, 'favicon-16x16.png'), os.path.join(optb, 'favicon-16x16.png'), os.path.join(web, 'favicon-32x32.png'), os.path.join(optb, 'favicon-32x32.png')):
    t = Image.open(f).convert('RGBA')
    cmp.append(t.resize((t.width * 4, t.height * 4), Image.NEAREST))
for name, bg in (('light', (255, 255, 255, 255)), ('dark', (32, 33, 36, 255))):
    sheet(cmp, bg, os.path.join(prev, f'favicon-A-scene-vs-B-head-{name}.png'))

print(f'master {W}x{H}; outer radius {OUTER_R}px; frame {FRAME}px; inner radius {INNER_R}px')
print(f'brand green (frame median) #{BRAND_GREEN[0]:02X}{BRAND_GREEN[1]:02X}{BRAND_GREEN[2]:02X}')
print(f'art bbox {ART} ({ART[2]-ART[0]}x{ART[3]-ART[1]}); foreground fraction {FOREGROUND_FRACTION}')
