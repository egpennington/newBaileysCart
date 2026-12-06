#!/usr/bin/env bash
# Signed upload bundle verification (BC-PLAY-READY-01 R3, PL decision D2; PL-PP-WP03-60 and -61).
# Run by the Project Lead on the bundle they signed, before uploading it to Play.
#
# usage: scripts/verify-signed-bundle.sh <signed.aab> <reference-unsigned.aab> <evidence-dir>
#
#   <signed.aab>             the bundle signed with the Project Lead's UPLOAD key
#   <reference-unsigned.aab> the unsigned bundle from the same commit, which scripts/check-release-bundle.sh
#                            passed (build it first without BC_UPLOAD_SIGNING)
#
# Reads only the public certificate in the bundle; it never needs, asks for or prints a password.
# FAILS (exit 1) unless all of these hold:
#   - jarsigner verifies the signature ("jar verified.") and every entry is signed. Its warnings about a
#     self-signed certificate, an unknown certification path and a missing timestamp are expected:
#     every Play upload key is a self-signed certificate, and Play does not need a timestamp;
#   - exactly one signer certificate; its SHA-256 fingerprint is recorded as the UPLOAD key certificate;
#   - apart from the signature files (META-INF/MANIFEST.MF, *.SF, *.RSA, *.DSA, *.EC) the signed bundle
#     has exactly the reference bundle's entries, byte for byte (name and SHA-256);
#   - the reference bundle is unsigned.
#
# The upload-key fingerprint is NOT the fingerprint Firebase App Check and assetlinks.json need. Play App
# Signing (PL decision D3) re-signs the app with Google's APP-SIGNING key; that fingerprint comes from
# Play Console (App integrity) and from the Play-generated APK (PL-PP-WP03-61, docs/BUILD.md).
# Needs: unzip, sha256sum, and a JDK's jarsigner and keytool (JAVA_HOME/bin, or on PATH).
set -uo pipefail

SIGNED=${1:?signed aab}; REF=${2:?reference unsigned aab}; OUT=${3:?evidence dir}
for f in "$SIGNED" "$REF"; do [ -f "$f" ] || { echo "missing input: $f"; exit 2; }; done
jdk_tool() {
  if [ -n "${JAVA_HOME:-}" ] && [ -x "$JAVA_HOME/bin/$1.exe" ]; then echo "$JAVA_HOME/bin/$1.exe"
  elif [ -n "${JAVA_HOME:-}" ] && [ -x "$JAVA_HOME/bin/$1" ]; then echo "$JAVA_HOME/bin/$1"
  else command -v "$1" || { echo "no $1 (set JAVA_HOME)" >&2; exit 2; }; fi
}
JARSIGNER=$(jdk_tool jarsigner) || exit 2; KEYTOOL=$(jdk_tool keytool) || exit 2

mkdir -p "$OUT"
errors=0
fail() { echo "FAIL: $*" | tee -a "$OUT/failures.txt"; errors=$((errors + 1)); }
: > "$OUT/failures.txt"
sha256sum "$SIGNED" "$REF" > "$OUT/inputs.sha256"

"$JARSIGNER" -verify -verbose "$SIGNED" > "$OUT/jarsigner-verify.txt" 2>&1
rc=$?
tr -d '\r' < "$OUT/jarsigner-verify.txt" | grep -q '^jar verified\.' && [ "$rc" -eq 0 ] \
  || fail "jarsigner did not verify the bundle (exit $rc; see jarsigner-verify.txt)"
# jarsigner -verbose marks every signed entry with "s"; any data entry without it is unsigned.
unsigned_entries=$(tr -d '\r' < "$OUT/jarsigner-verify.txt" | grep -E '^ +[0-9]+ ' | grep -v -E '^s' \
  | grep -v -E ' META-INF/(MANIFEST\.MF|[^/]+\.(SF|RSA|DSA|EC))$' | grep -v -E '/$' || true)
[ -z "$unsigned_entries" ] || fail "entries not covered by the signature: $(head -3 <<<"$unsigned_entries" | tr '\n' ' ')"

"$KEYTOOL" -printcert -jarfile "$SIGNED" > "$OUT/upload-certificate.txt" 2>&1
signers=$(tr -d '\r' < "$OUT/upload-certificate.txt" | grep -c -E '^Signer #' || true)
[ "$signers" -eq 1 ] || fail "expected exactly one signer, found $signers"
upload_sha256=$(tr -d '\r' < "$OUT/upload-certificate.txt" | sed -nE 's/^[[:space:]]*SHA256: ([0-9A-F:]+)$/\1/p' | head -1)
[ -n "$upload_sha256" ] || fail "no SHA-256 certificate fingerprint found"

SIG_RE='^META-INF/(MANIFEST\.MF|[^/]+\.(SF|RSA|DSA|EC))$'
entries() {
  unzip -Z1 "$1" | tr -d '\r' | grep -v '/$' | grep -v -E "$SIG_RE" | sort | while IFS= read -r e; do
    printf '%s %s\n' "$e" "$(unzip -p "$1" "$e" | sha256sum | cut -d' ' -f1)"
  done
}
entries "$SIGNED" > "$OUT/entries-signed.txt"
entries "$REF" > "$OUT/entries-reference.txt"
[ -s "$OUT/entries-reference.txt" ] || fail "the reference bundle has no entries"
if ! cmp -s "$OUT/entries-signed.txt" "$OUT/entries-reference.txt"; then
  diff "$OUT/entries-reference.txt" "$OUT/entries-signed.txt" > "$OUT/entries.diff"
  fail "the signed bundle's content differs from the reference bundle ($(grep -c '^[<>]' "$OUT/entries.diff") lines; see entries.diff)"
fi
if unzip -Z1 "$REF" | tr -d '\r' | grep -q -E "$SIG_RE"; then fail "the reference bundle is signed"; fi

{
  echo "UPLOAD key certificate SHA-256: ${upload_sha256:-none}"
  echo "(This is the Project Lead's upload key. Firebase App Check and assetlinks.json need Google's"
  echo " APP-SIGNING certificate from Play Console > Test and release > Setup > App integrity.)"
  echo "content entries compared: $(wc -l < "$OUT/entries-reference.txt") | errors=$errors"
} | tee "$OUT/summary.txt"
if [ "$errors" -eq 0 ]; then echo "VERDICT=PASS" | tee -a "$OUT/summary.txt"; exit 0; fi
echo "VERDICT=FAIL" | tee -a "$OUT/summary.txt"; exit 1
