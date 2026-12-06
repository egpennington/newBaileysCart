#!/usr/bin/env bash
# Release bundle check (BC-PLAY-READY-01 R3, PL-authorized 2026-12-06; PL-PP-WP03-59 and -60).
#
# usage: scripts/check-release-bundle.sh <aab> <release-apk> <universal-apk> <debug-apk> <evidence-dir>
#
#   <aab>           the release Android App Bundle (bundleRelease), the file that is uploaded to Play
#   <release-apk>   the release APK from the same build, which the release isolation check scans
#   <universal-apk> the universal APK that bundletool generates FROM <aab> (packageReleaseUniversalApk)
#   <debug-apk>     the debug APK from the same build
#
# An App Bundle and an APK are different containers (Play and bundletool rewrite resource paths and
# the manifest encoding), so this check does NOT require byte identity between them. It proves that
# they carry the same app: the same identity and the same compiled code. Retains raw evidence in
# <evidence-dir>, then FAILS (exit 1) if any of the following holds:
#   identity (aapt2 badging):
#     - the release APK or the universal APK is not package EXPECTED_APP_ID, or their package,
#       versionCode or versionName differ;
#     - versionCode is not a positive integer, or versionName is not MAJOR.MINOR.PATCH;
#     - the debug APK is not package EXPECTED_APP_ID.debug (debug can never replace the Play copy);
#   the nonproduction placeholder applicationId appears in any entry of the bundle or either APK;
#   compiled code: the bundle's base/dex files, the release APK's dex files and the universal APK's
#     dex files are not the same set (name and SHA-256), or there are none;
#   native code: the bundle's base/lib files and the release APK's lib files differ (name and SHA-256);
#   signing: the bundle carries any signature (META-INF/MANIFEST.MF, *.SF, *.RSA, *.DSA, *.EC), or any
#     artifact contains key material (a JKS/JCEKS keystore, a key file name, or a PEM private key with its
#     base64 body; the bare PEM header alone is a string constant in TLS libraries). FORGE output
#     is unsigned; only the Project Lead signs, outside CI (PL decision D2).
#
# Positive controls (FORGE runs both): passing the debug APK as <release-apk> must FAIL, and so must a
# copy of the bundle with one changed dex byte.
# Needs: unzip, sha256sum, grep, and SDK build-tools (aapt2). Set BUILD_TOOLS, or ANDROID_HOME.
set -uo pipefail

EXPECTED_APP_ID="com.penningtonlabs.baileyscart"
PLACEHOLDER_ID="com.penningtonlabs.baileyscart.wp00placeholder"

AAB=${1:?aab}; REL=${2:?release apk}; UNI=${3:?universal apk}; DBG=${4:?debug apk}; OUT=${5:?evidence dir}

if [ -z "${BUILD_TOOLS:-}" ]; then
  BUILD_TOOLS=$(ls -d "${ANDROID_HOME:?set ANDROID_HOME or BUILD_TOOLS}"/build-tools/*/ | sort -V | tail -1)
fi
BUILD_TOOLS=${BUILD_TOOLS%/}
if [ -x "$BUILD_TOOLS/aapt2.exe" ]; then AAPT2="$BUILD_TOOLS/aapt2.exe"; else AAPT2="$BUILD_TOOLS/aapt2"; fi

mkdir -p "$OUT"
errors=0
fail() { echo "FAIL: $*" | tee -a "$OUT/failures.txt"; errors=$((errors + 1)); }
: > "$OUT/failures.txt"

for f in "$AAB" "$REL" "$UNI" "$DBG"; do
  [ -f "$f" ] || { echo "missing input: $f"; exit 2; }
done
sha256sum "$AAB" "$REL" "$UNI" "$DBG" > "$OUT/inputs.sha256"

# --- identity -------------------------------------------------------------------------------------
badge() { "$AAPT2" dump badging "$1" 2>&1 | tr -d '\r' | grep -m1 '^package:'; }
field() { sed -nE "s/.* $2='([^']*)'.*/\1/p" <<<"$1"; }
rel_pkg=$(badge "$REL"); uni_pkg=$(badge "$UNI"); dbg_pkg=$(badge "$DBG")
printf 'release   %s\nuniversal %s\ndebug     %s\n' "$rel_pkg" "$uni_pkg" "$dbg_pkg" > "$OUT/identity.txt"
for which in release universal; do
  if [ "$which" = release ]; then line=$rel_pkg; else line=$uni_pkg; fi
  name=$(field "$line" name); code=$(field "$line" versionCode); vname=$(field "$line" versionName)
  [ "$name" = "$EXPECTED_APP_ID" ] || fail "$which package is '$name', expected '$EXPECTED_APP_ID'"
  [[ "$code" =~ ^[1-9][0-9]*$ ]] || fail "$which versionCode '$code' is not a positive integer"
  [[ "$vname" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "$which versionName '$vname' is not MAJOR.MINOR.PATCH"
done
for key in name versionCode versionName; do
  [ "$(field "$rel_pkg" "$key")" = "$(field "$uni_pkg" "$key")" ] \
    || fail "release APK and universal APK (from the bundle) differ in $key"
done
dbg_name=$(field "$dbg_pkg" name)
[ "$dbg_name" = "$EXPECTED_APP_ID.debug" ] || fail "debug package is '$dbg_name', expected '$EXPECTED_APP_ID.debug'"

# --- placeholder and key material in any entry ------------------------------------------------------
# One pass per artifact (Python standard library, no extraction): every entry is scanned as UTF-8 and,
# with NUL bytes deleted, as UTF-16LE (binary manifests and resource tables store strings as UTF-16).
PY=python3; "$PY" -c '' > /dev/null 2>&1 || PY=python
"$PY" -I - "$PLACEHOLDER_ID" "$AAB" "$REL" "$UNI" > "$OUT/entry-scan.txt" <<'EOF'
import os, re, sys, zipfile
placeholder = sys.argv[1].encode()
# A header followed by a base64 body is a key; the bare header is a string constant in TLS libraries.
pem = re.compile(rb"-----BEGIN ([A-Z]+ )?PRIVATE KEY-----\r?\n[A-Za-z0-9+/=]{40,}")
for path in sys.argv[2:]:
    name = os.path.basename(path)
    with zipfile.ZipFile(path) as z:
        entries = [i for i in z.infolist() if not i.is_dir()]
        for info in entries:
            data = z.read(info)
            if placeholder in data or placeholder in data.replace(b"\x00", b""):
                print(f"FINDING placeholder applicationId in {name}:{info.filename}")
            if data[:4] in (b"\xfe\xed\xfe\xed", b"\xce\xce\xce\xce"):
                print(f"FINDING keystore (JKS/JCEKS) entry in {name}:{info.filename}")
            if info.filename.lower().endswith((".jks", ".keystore", ".jceks", ".p12", ".pfx", ".pk8")):
                print(f"FINDING key file entry in {name}:{info.filename}")
            if pem.search(data):
                print(f"FINDING PEM private key in {name}:{info.filename}")
        print(f"scanned {name}: {len(entries)} entries")
EOF
[ $? -eq 0 ] || fail "entry scan did not run"
while IFS= read -r finding; do fail "${finding#FINDING }"; done < <(tr -d '\r' < "$OUT/entry-scan.txt" | grep '^FINDING ')

# --- compiled code and native libraries ---------------------------------------------------------------
# hashes <zip> <entry-regex> <prefix-to-strip>: "relative-name sha256" lines, sorted.
hashes() {
  unzip -Z1 "$1" | tr -d '\r' | grep -E "$2" | sort | while IFS= read -r entry; do
    printf '%s %s\n' "${entry#"$3"}" "$(unzip -p "$1" "$entry" | sha256sum | cut -d' ' -f1)"
  done
}
hashes "$AAB" '^base/dex/[^/]+\.dex$' 'base/dex/' > "$OUT/dex-bundle.txt"
hashes "$REL" '^classes[0-9]*\.dex$' '' > "$OUT/dex-release-apk.txt"
hashes "$UNI" '^classes[0-9]*\.dex$' '' > "$OUT/dex-universal-apk.txt"
hashes "$AAB" '^base/lib/.+\.so$' 'base/' > "$OUT/native-bundle.txt"
hashes "$REL" '^lib/.+\.so$' '' > "$OUT/native-release-apk.txt"
[ -s "$OUT/dex-bundle.txt" ] || fail "the bundle has no base/dex files"
cmp -s "$OUT/dex-bundle.txt" "$OUT/dex-release-apk.txt" || fail "bundle dex differs from the release APK (the scanned APK)"
cmp -s "$OUT/dex-bundle.txt" "$OUT/dex-universal-apk.txt" || fail "bundle dex differs from the universal APK generated from it"
cmp -s "$OUT/native-bundle.txt" "$OUT/native-release-apk.txt" || fail "bundle native libraries differ from the release APK"

# --- the bundle is unsigned ----------------------------------------------------------------------------
unzip -Z1 "$AAB" | tr -d '\r' | grep -E '^META-INF/(MANIFEST\.MF|[^/]+\.(SF|RSA|DSA|EC))$' > "$OUT/bundle-signature-entries.txt"
[ -s "$OUT/bundle-signature-entries.txt" ] && fail "the bundle is signed; FORGE output must be unsigned ($(tr '\n' ' ' < "$OUT/bundle-signature-entries.txt"))"

summary="identity: $(field "$rel_pkg" name) versionCode=$(field "$rel_pkg" versionCode) versionName=$(field "$rel_pkg" versionName) debug=$dbg_name | dex=$(wc -l < "$OUT/dex-bundle.txt") native=$(wc -l < "$OUT/native-bundle.txt") | errors=$errors"
if [ "$errors" -eq 0 ]; then
  echo "$summary | VERDICT=PASS" | tee "$OUT/verdict.txt"
  exit 0
fi
echo "$summary | VERDICT=FAIL" | tee "$OUT/verdict.txt"
exit 1
