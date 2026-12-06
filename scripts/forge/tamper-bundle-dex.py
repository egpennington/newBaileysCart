# BC-PLAY-READY-01 R3 positive control for scripts/check-release-bundle.sh (PL-PP-WP03-60).
# usage: python3 scripts/forge/tamper-bundle-dex.py <aab> <out.aab>
# Copies the bundle with the last byte of base/dex/classes.dex flipped. The bundle check must FAIL on
# the copy, because its compiled code no longer matches the scanned release APK.
import sys
import zipfile

src_path, dst_path = sys.argv[1], sys.argv[2]
changed = False
with zipfile.ZipFile(src_path) as src, zipfile.ZipFile(dst_path, "w", zipfile.ZIP_DEFLATED) as dst:
    for info in src.infolist():
        data = src.read(info)
        if info.filename == "base/dex/classes.dex":
            data = data[:-1] + bytes([data[-1] ^ 1])
            changed = True
        dst.writestr(info, data)
if not changed:
    sys.exit("base/dex/classes.dex not found")
print(f"tampered copy written: {dst_path}")
