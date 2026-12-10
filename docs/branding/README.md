# Bailey's Cart branding (R4b)

PL approval: register v1.26 BC-R4b-BRAND (2026-12-08) and the R4b branding approval (2026-12-09).

## Master artwork

| Item | Value |
|---|---|
| File | `baileyCartIcon-master.png`, an unchanged copy of the PL's `images/baileyCartIcon.png` |
| SHA-256 | `717033eab8cbf861eaf674f7ef36b52aaff1332be235a679aea47e28cc51f506` (pinned by FORGE) |
| Format | 1254 × 1254 RGB PNG; rounded green frame, white panel, black corners outside the frame |
| Provenance | Generated with ChatGPT for Bailey's Cart (PL). OpenAI's Terms of Use permit commercial use, subject to applicable law and third-party rights. |

The favicon.io package the PL supplied on 2026-12-08 was inspected and preserved, but not shipped. Its files are fully opaque with black corners, and its 16/32 px icons are unreadable. SHA-256 of the supplied files, for the record:

| File | SHA-256 |
|---|---|
| `android-chrome-192x192.png` | `ab66723104286579b21d464253069e9e877978d18a4e7fee8ddc2e58ca9ea912` |
| `android-chrome-512x512.png` | `30b5c25e1d55b02511ac1c5a6f034ce565b8717481b8283edd05d4b809e04a18` |
| `apple-touch-icon.png` | `fcd3f402d7ba794b09a3a63e3c21e0227dccb2840900eab1796dcdcd3968e1e4` |
| `favicon-16x16.png` | `9b085a4e5c00bff9863abc351b2d98b43e673adfb08ee1219ac8399acfc07679` |
| `favicon-32x32.png` | `6f35e73f8033c783a7cfe69b7ed62349a65c08ef1870b11f343c77a59d8d1738` |
| `favicon.ico` | `8c6ea01342b3ccad857519dfb751f95a67dffdc5f0b0d4dcbdfbe52d740e6080` |
| `site.webmanifest` | `7a9e07ce1f7386689917602ddc5a75750ad842e605ff764f67173529c181bf04` |

## Derived assets (approved)

| Asset | Where | What |
|---|---|---|
| Android adaptive icon | `android/app/src/main/res/mipmap-anydpi/ic_launcher*.xml`, `mipmap-*/ic_launcher_foreground.png` | The frameless artwork on a white background; foreground at 50% of the 108 dp canvas (ink radius 32.3 dp, inside the 66 dp safe zone) |
| Android monochrome (themed) | `mipmap-*/ic_launcher_monochrome.png` | A single-colour silhouette from the artwork's line work (ink radius 29.5 dp) |
| Play Store icon | `play-icon-512.png` (uploaded by the PL in Play Console) | 512 × 512, 32-bit, fully opaque, frameless on white |
| Favicons 16/32/48 | `backend/hosting/public/favicon*.{png,ico}` | Option B: Bailey's head (PL choice) |
| Web icons 192/512 | `backend/hosting/public/android-chrome-*.png` | The framed artwork with transparent corners |
| Apple touch icon | `backend/hosting/public/apple-touch-icon.png` | Frameless on white, opaque (iOS shows transparency as black) |
| Brand colour | `#218B13` | The frame green; `site.webmanifest` theme, `<meta name="theme-color">`, page headings |

## Regenerating

`make_brand_assets.py` reads the master and writes every derived asset plus preview sheets:

```text
python make_brand_assets.py baileyCartIcon-master.png <out-dir>      (with BC_FG_FRACTION=0.50)
```

It needs Pillow (not a project dependency): install it in an isolated environment. FORGE does not run it. FORGE checks the committed assets: `scripts/forge/tests/r4b-branding.test.mjs` and `scripts/check-hosting.mjs`.
