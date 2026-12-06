#!/usr/bin/env bash
# PL-PP-WP03-60 (BC-PLAY-READY-01 R3, PL decision D2): fail if signing key material or a written-out
# signing password is anywhere in the working tree. The upload key, its properties file and its
# passwords belong to the Project Lead and stay outside every Git worktree (docs/BUILD.md, "Play
# identity and signing"); android/app/build.gradle.kts also refuses to sign from inside a worktree.
# Exit 0 = clean, 1 = violation.
#
# Scans tracked and untracked files, including gitignored files for the name rules, because an ignored
# keystore inside the worktree is still key material next to the code:
#   names:   *.jks, *.keystore, *.jceks, *.p12, *.pfx, *.pk8, and signing or keystore properties files;
#   content: a JKS or JCEKS keystore (magic FEEDFEED / CECECECE), a PEM private key (header and base64
#            body), a signing password
#            written as a string literal (storePassword / keyPassword), a password value in a .properties
#            file, or a keytool / jarsigner / apksigner password given on the command line.
set -euo pipefail

root="${1:-.}"
cd "$root"
status=0
fail() { echo "FAIL: $*"; status=1; }
self='scripts/check-no-signing-material.sh'

while IFS= read -r f; do
  fail "key or signing-properties file present: $f"
done < <(git ls-files -co -- '*.jks' '*.keystore' '*.jceks' '*.p12' '*.pfx' '*.pk8' \
           '*signing*.properties' '*keystore*.properties' | sort -u)

scanned=0
while IFS= read -r -d '' f; do
  [ -f "$f" ] || continue
  [ "$f" = "$self" ] && continue
  scanned=$((scanned + 1))
  case "$(head -c 4 "$f" | od -An -tx1 | tr -d ' \n')" in
    feedfeed|cececece) fail "keystore content (JKS/JCEKS): $f" ;;
  esac
  # A PEM header followed by a base64 line is a key; the bare header alone is a string constant.
  if LC_ALL=C grep -a -A1 -E -- '-----BEGIN ([A-Z]+ )?PRIVATE KEY-----'$'\r''?$' "$f" | LC_ALL=C grep -a -q -E $'^[A-Za-z0-9+/=]{40,}\r?$'; then
    fail "PEM private key: $f"
  fi
  if LC_ALL=C grep -I -n -E "\b(storePassword|keyPassword)\b[\"']?[[:space:]]*(=|:|\(|[[:space:]])[[:space:]]*[\"'][^\"'\$]+[\"']" "$f" > /dev/null; then
    fail "signing password written as a literal: $f:$(LC_ALL=C grep -I -n -m1 -E "\b(storePassword|keyPassword)\b" "$f" | cut -d: -f1)"
  fi
  case "$f" in
    *.properties)
      if LC_ALL=C grep -I -q -i -E '^[[:space:]]*[a-z.]*(storepassword|keypassword|storepass|keypass|password)[[:space:]]*[=:][[:space:]]*[^[:space:]]' "$f"; then
        fail "password value in a properties file: $f"
      fi ;;
  esac
  if LC_ALL=C grep -I -q -E -- "(^|[[:space:]])-(storepass|keypass|srcstorepass|deststorepass|srckeypass|destkeypass)[[:space:]]+[^\$%<[:space:]-]|--(ks|key)-pass[= ]pass:" "$f"; then
    fail "password given on a command line: $f"
  fi
done < <(git ls-files -co --exclude-standard -z)

if [ "$status" -eq 0 ]; then
  echo "PASS: no signing key material or written-out signing passwords ($scanned files scanned)."
fi
exit "$status"
