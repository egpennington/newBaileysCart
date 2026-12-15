#!/usr/bin/env bash
# Release isolation check, CONTRACT v2 (BC-PLAY-READY-01 R1a, PL-authorized 2026-12-01; GAI-reviewed
# design in Product Addendum and Sequence v4.0 section 4). Supersedes contract v1 (LP-2 NC-98 and
# BC-FAMILY-SYNC-01 Step 2), which required release to contain no storage and no Firebase at all.
#
# usage: scripts/check-release-isolation.sh <apk> <evidence-dir> [expected-apk-sha256]
#
# A release build now ships the family app: :core:storage with Room, androidx.sqlite and SQLCipher,
# the Firebase Auth and Firestore SDKs, App Check with the Play Integrity provider, and the INTERNET
# and ACCESS_NETWORK_STATE permissions. What it must NEVER contain is emulator configuration, test
# identities, test hooks, the LOCAL DEMO or unapproved Firebase modules. Retains raw evidence
# (dexdump class list, aapt2 badging/permissions/resources/manifest/network config, APK entries)
# in <evidence-dir>, then FAILS (exit 1) if any of the following holds:
#   classes (dexdump):
#     - the LOCAL DEMO (com.penningtonlabs.baileyscart.demo) or the fictional test identity
#       (core.storage.FakeVerifiedSession), or the settable write-path hook (core.storage.TxnHook);
#     - the debug emulator environment (family.EmulatorEnvironment) or the BC-RET-01 debug clock
#       simulation (family.DebugClock, PL P-5);
#     - a denied Firebase or Google module: firebase iid, installations, analytics, crashlytics,
#       messaging, functions, remoteconfig, perf, inappmessaging, dynamiclinks, the App Check DEBUG
#       provider (appcheck/debug), or gms measurement;
#     - a test framework (org.junit, androidx.test);
#     - a REQUIRED class is missing: the hosted environment, the Play Integrity App Check provider
#       factory, the derived store identity and the family sync engine (fails closed if the
#       production path was swapped out);
#   native libraries: anything other than the allowlisted Compose, DataStore and SQLCipher libraries;
#   manifest:
#     - a permission outside the allowlist (INTERNET, ACCESS_NETWORK_STATE, Play services'
#       READ_GSERVICES, and the package's own DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION);
#     - android:debuggable=true, android:allowBackup not false, usesCleartextTraffic=true, no
#       networkSecurityConfig, the Firebase default-app auto-initializer (FirebaseInitProvider), or
#       (R1b, PL decision B2) a launcher other than exactly one, the family activity
#       (family.FamilySyncActivity), or the LOCAL DEMO host (.MainActivity) declared at all;
#   network security config: any cleartextTrafficPermitted="true", or any domain-config;
#   resources: google-services values (google_app_id, gcm_defaultSenderId, google_api_key,
#     project_id, default_web_client_id, firebase_database_url);
#   bytes in any APK entry (UTF-8, and UTF-16LE by deleting NUL bytes): the emulator host, the demo
#     project ID, the emulator placeholder API key, the debug banner, the debug trace tags, and the
#     LOCAL DEMO identity, alias prefix and store name, and (R1b, B1) the emulator invite-link host;
#   sources: app/src/main, app/src/release, core/storage/src/main or core/storage/src/release
#     name the emulator host or demo project, call useEmulator, refer to the LOCAL DEMO or the App
#     Check debug provider, or declare FakeVerifiedSession or TxnHook, or (BC-RET-01) the DebugClock;
# or, when given, if the APK's SHA-256 differs from [expected-apk-sha256].
#
# Positive control: the DEBUG APK must FAIL this check (FORGE runs both).
# Needs: unzip, sha256sum, grep, and SDK build-tools (dexdump, aapt2). Set BUILD_TOOLS to the
# build-tools directory, or ANDROID_HOME (the newest build-tools is then used).
set -uo pipefail

APK=${1:?apk}; OUT=${2:?evidence dir}; EXPECTED_SHA=${3:-}
REPO=$(cd "$(dirname "$0")/.." && pwd)

FORBIDDEN_STRINGS=(
  "10.0.2.2" "demo-newbaileyscart" "demo-emulator-only" "EMULATOR ONLY" "BCFS-TRACE"   # emulator environment
  "demo-local-list-e11a" "bcdemo_" "bc-local-demo-store" "BCLP3-TRACE"                  # LOCAL DEMO (E-11a, LP-3a)
  "baileyscart.invalid"                                                                  # R1b: emulator invite-link host
  "bc_debug_clock_offset_ms"                                                             # BC-RET-01: debug clock simulation (P-5)
)
FORBIDDEN_CLASSES='^L(com/penningtonlabs/baileyscart/demo/|com/penningtonlabs/baileyscart/core/storage/(FakeVerifiedSession|TxnHook)[;$]|com/penningtonlabs/baileyscart/family/(EmulatorEnvironment|DebugClock)[;$]|com/google/firebase/(iid|installations|analytics|crashlytics|messaging|functions|remoteconfig|perf|inappmessaging|dynamiclinks|appcheck/debug)/|com/google/android/gms/measurement/|org/junit/|androidx/test/)'
REQUIRED_CLASSES=(
  "Lcom/penningtonlabs/baileyscart/family/HostedEnvironment;"
  "Lcom/google/firebase/appcheck/playintegrity/PlayIntegrityAppCheckProviderFactory;"
  "Lcom/penningtonlabs/baileyscart/core/storage/DerivedStoreIdentity;"
  "Lcom/penningtonlabs/baileyscart/family/FamilySyncEngine;"
)
ALLOWED_NATIVE_LIBS='libandroidx\.graphics\.path\.so|libdatastore_shared_counter\.so|libsqlcipher\.so'
GOOGLE_SERVICES_RES='/(google_app_id|gcm_defaultSenderId|google_api_key|project_id|default_web_client_id|firebase_database_url)$'
SOURCE_PATTERNS='10\.0\.2\.2|demo-newbaileyscart|useEmulator|baileyscart\.demo|demo\.persist|DemoIdentity|appcheck\.debug|DebugAppCheckProviderFactory|class FakeVerifiedSession|interface TxnHook\b|object DebugClock|bc_debug_clock_offset_ms'

if [ -z "${BUILD_TOOLS:-}" ]; then
  BUILD_TOOLS=$(ls -d "${ANDROID_HOME:?set ANDROID_HOME or BUILD_TOOLS}"/build-tools/*/ | sort -V | tail -1)
fi
BUILD_TOOLS=${BUILD_TOOLS%/}
tool() { if [ -x "$BUILD_TOOLS/$1.exe" ]; then echo "$BUILD_TOOLS/$1.exe"; else echo "$BUILD_TOOLS/$1"; fi; }
DEXDUMP=$(tool dexdump); AAPT2=$(tool aapt2)

mkdir -p "$OUT"
sha256sum "$APK" > "$OUT/apk.sha256"
"$AAPT2" dump badging "$APK" > "$OUT/aapt2-badging.txt" 2>&1
"$AAPT2" dump permissions "$APK" > "$OUT/aapt2-permissions.txt" 2>&1
"$AAPT2" dump resources "$APK" > "$OUT/aapt2-resources.txt" 2>&1
"$AAPT2" dump xmltree --file AndroidManifest.xml "$APK" > "$OUT/aapt2-manifest.txt" 2>&1
unzip -l "$APK" > "$OUT/apk-entries.txt"
package=$(sed -n "s/^package: name='\([^']*\)'.*/\1/p" "$OUT/aapt2-badging.txt" | head -1)

WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT
unzip -q -o "$APK" -d "$WORK/x"
: > "$OUT/classes.txt"
dex_files=0; dex_errors=0
for d in "$WORK"/x/classes*.dex; do
  [ -f "$d" ] || continue
  dex_files=$((dex_files + 1))
  # Native Windows tools need a Windows path (MSYS_NO_PATHCONV may disable conversion).
  dp=$d; command -v cygpath > /dev/null && dp=$(cygpath -m "$d")
  "$DEXDUMP" "$dp" > "$WORK/dexdump.txt" 2> "$WORK/dexdump.err" || dex_errors=$((dex_errors + 1))
  n=$(grep -c "Class descriptor" "$WORK/dexdump.txt" || true)
  [ "$n" -gt 0 ] || dex_errors=$((dex_errors + 1))
  grep -o "Class descriptor *: '[^']*'" "$WORK/dexdump.txt" | sed "s/.*'\(.*\)'/\1/" >> "$OUT/classes.txt"
done
sort -u -o "$OUT/classes.txt" "$OUT/classes.txt"
# Fail closed if the class inventory could not be read: an empty list would hide every class check.
[ "$dex_files" -gt 0 ] && [ "$dex_errors" -eq 0 ] && [ "$(wc -l < "$OUT/classes.txt")" -gt 0 ] || dex_errors=$((dex_errors + 1))
echo "dex_files=$dex_files dex_errors=$dex_errors" > "$OUT/dex-inventory.txt"

# ---- classes -------------------------------------------------------------------------------------
grep -E "$FORBIDDEN_CLASSES" "$OUT/classes.txt" > "$OUT/forbidden-classes.txt" || true
forbidden_classes=$(wc -l < "$OUT/forbidden-classes.txt")
: > "$OUT/required-classes.txt"; missing_required=0
for c in "${REQUIRED_CLASSES[@]}"; do
  if grep -qxF -- "$c" "$OUT/classes.txt"; then echo "PRESENT $c" >> "$OUT/required-classes.txt"
  else echo "MISSING $c" >> "$OUT/required-classes.txt"; missing_required=$((missing_required + 1)); fi
done

# ---- native libraries ----------------------------------------------------------------------------
grep -oE 'lib/[^[:space:]]+\.so$' "$OUT/apk-entries.txt" > "$OUT/native-libs.txt" || true
so=$(grep -cvE "^lib/[^/]+/(${ALLOWED_NATIVE_LIBS})$" "$OUT/native-libs.txt" || true)

# ---- manifest ------------------------------------------------------------------------------------
grep -oE "^uses-permission: name='[^']*'" "$OUT/aapt2-permissions.txt" | sed "s/^uses-permission: name='\(.*\)'$/\1/" | sort -u > "$OUT/permissions.txt"
allowed_permissions=$(printf '%s\n' android.permission.INTERNET android.permission.ACCESS_NETWORK_STATE \
  com.google.android.providers.gsf.permission.READ_GSERVICES "${package}.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION")
bad_permissions=$(grep -cvxF -f <(echo "$allowed_permissions") "$OUT/permissions.txt" || true)
[ -n "$package" ] || bad_permissions=$((bad_permissions + 1))
m="$OUT/aapt2-manifest.txt"
manifest_errors=0
grep -q 'E: application' "$m" || manifest_errors=$((manifest_errors + 1))                                       # unreadable manifest
grep -qE ':debuggable\([^)]*\)=(true|0xffffffff)' "$m" && manifest_errors=$((manifest_errors + 1))
grep -qE ':allowBackup\([^)]*\)=false' "$m" || manifest_errors=$((manifest_errors + 1))
grep -qE ':usesCleartextTraffic\([^)]*\)=(true|0xffffffff)' "$m" && manifest_errors=$((manifest_errors + 1))
grep -qE ':networkSecurityConfig\(' "$m" || manifest_errors=$((manifest_errors + 1))
grep -qF 'com.google.firebase.provider.FirebaseInitProvider' "$m" && manifest_errors=$((manifest_errors + 1))
# R1b (B2): exactly one launcher, and it is the family app; the LOCAL DEMO host is not declared.
launchers=$(grep -c "^launchable-activity: name=" "$OUT/aapt2-badging.txt" || true)
[ "$launchers" = "1" ] || manifest_errors=$((manifest_errors + 1))
grep -qF "launchable-activity: name='com.penningtonlabs.baileyscart.family.FamilySyncActivity'" "$OUT/aapt2-badging.txt" || manifest_errors=$((manifest_errors + 1))
grep -qF 'com.penningtonlabs.baileyscart.MainActivity' "$m" && manifest_errors=$((manifest_errors + 1))
# R4b (P7): App Links. Pair each <data> element's scheme with its host: the https hosts must be exactly
# the canonical domain, with autoVerify. Library custom-scheme filters (Firebase Auth's genericidp:// and
# recaptcha:// on host firebase.auth) are not App Links and are listed for the record only.
awk '/E: data/ {if (s!="" || h!="") print s" "h; s=""; h=""; d=1; next} /E: / {if (d) print s" "h; d=0; s=""; h=""; next}
     d && /:scheme\(/ {match($0, /="[^"]*"/); s=substr($0, RSTART+2, RLENGTH-3)}
     d && /:host\(/ {match($0, /="[^"]*"/); h=substr($0, RSTART+2, RLENGTH-3)}
     END {if (d) print s" "h}' "$m" | sort -u > "$OUT/manifest-links.txt"
https_hosts=$(awk '$1=="https" {print $2}' "$OUT/manifest-links.txt" | sort -u | tr '\n' ' ')
[ "$https_hosts" = "baileyscart.com " ] || manifest_errors=$((manifest_errors + 1))
grep -qE ':autoVerify\([^)]*\)=(true|0xffffffff)' "$m" || manifest_errors=$((manifest_errors + 1))
grep -qvE '^(https baileyscart\.com|genericidp firebase\.auth|recaptcha firebase\.auth| )$' "$OUT/manifest-links.txt" && manifest_errors=$((manifest_errors + 1))
echo "https link hosts: ${https_hosts:-none}" > "$OUT/manifest-hosts.txt"
echo "package=$package manifest_errors=$manifest_errors" > "$OUT/manifest-check.txt"

# ---- network security config (resolved through the resource table: release paths are shortened) ---
nsc_path=$(grep -A1 'xml/network_security_config$' "$OUT/aapt2-resources.txt" | grep -oE '\(file\) [^ ]+' | head -1 | cut -d' ' -f2)
nsc_errors=0
if [ -n "$nsc_path" ] && "$AAPT2" dump xmltree --file "$nsc_path" "$APK" > "$OUT/aapt2-network-security-config.txt" 2>&1; then
  grep -qE 'cleartextTrafficPermitted[^=]*=(true|"true"|0xffffffff)' "$OUT/aapt2-network-security-config.txt" && nsc_errors=$((nsc_errors + 1))
  grep -qE 'E: (domain-config|domain)\b' "$OUT/aapt2-network-security-config.txt" && nsc_errors=$((nsc_errors + 1))
  grep -qE 'E: base-config' "$OUT/aapt2-network-security-config.txt" || nsc_errors=$((nsc_errors + 1))
else
  nsc_errors=$((nsc_errors + 1))                                                                         # no config: fail closed
fi

# ---- resources -----------------------------------------------------------------------------------
google_services=$(grep -cE "resource 0x[0-9a-f]+ string${GOOGLE_SERVICES_RES}" "$OUT/aapt2-resources.txt" || true)

# ---- bytes in every entry ------------------------------------------------------------------------
# UTF-8 directly; UTF-16LE by deleting NUL bytes first (ASCII text in UTF-16LE becomes plain ASCII).
# The NUL-stripped search can over-match, never under-match, so it fails closed. Only grep's own
# exit status counts (PIPESTATUS): with pipefail, `grep -q` ending early on a match would otherwise
# turn tr's SIGPIPE into a false "search error". A grep error (exit 2) fails the check.
: > "$OUT/forbidden-strings.txt"
strings_hits=0; search_errors=0
for s in "${FORBIDDEN_STRINGS[@]}"; do
  n8=0; n16=0
  while IFS= read -r -d '' f; do
    LC_ALL=C grep -qaF -- "$s" "$f"; rc=$?
    [ $rc -eq 0 ] && n8=$((n8 + 1)); [ $rc -gt 1 ] && search_errors=$((search_errors + 1))
    tr -d '\000' < "$f" | LC_ALL=C grep -qaF -- "$s"; rc=${PIPESTATUS[1]}
    [ "$rc" -eq 0 ] && n16=$((n16 + 1)); [ "$rc" -gt 1 ] && search_errors=$((search_errors + 1))
  done < <(find "$WORK/x" -type f -print0)
  echo "$s utf8_files=$n8 nul_stripped_files=$n16" >> "$OUT/forbidden-strings.txt"
  strings_hits=$((strings_hits + n8 + n16))
done
echo "search_errors=$search_errors" >> "$OUT/forbidden-strings.txt"
strings_hits=$((strings_hits + search_errors))

# ---- sources shared with release -----------------------------------------------------------------
src_hits=$(grep -rlE "$SOURCE_PATTERNS" \
  "$REPO/android/app/src/main" "$REPO/android/app/src/release" \
  "$REPO/android/core/storage/src/main" "$REPO/android/core/storage/src/release" 2>/dev/null | tee "$OUT/source-set-hits.txt" | wc -l)

sha_ok=true
actual_sha=$(cut -d' ' -f1 "$OUT/apk.sha256")
if [ -n "$EXPECTED_SHA" ] && [ "$actual_sha" != "$EXPECTED_SHA" ]; then sha_ok=false; fi

v=PASS
[ $((dex_errors + forbidden_classes + missing_required + so + bad_permissions + manifest_errors + nsc_errors + google_services + strings_hits + src_hits)) -eq 0 ] || v=FAIL
$sha_ok || v=FAIL
echo "contract=v2 dex_errors=$dex_errors classes=$(wc -l < "$OUT/classes.txt") forbidden_classes=$forbidden_classes missing_required=$missing_required" \
  "| unexpected_native_so=$so | bad_permissions=$bad_permissions manifest_errors=$manifest_errors network_config_errors=$nsc_errors google_services_res=$google_services" \
  "| forbidden_strings=$strings_hits | main_release_src_refs=$src_hits | sha256=$actual_sha expected=${EXPECTED_SHA:-none} | VERDICT=$v" | tee "$OUT/verdict.txt"
[ "$v" = PASS ]
