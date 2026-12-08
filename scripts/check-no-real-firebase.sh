#!/usr/bin/env bash
# PL-PP-WP00-05 / PL-PP-WP03-62: fail if the repository contains real Firebase project configuration
# beyond the ONE approved hosted project. Exit 0 = clean, 1 = violation.
#
# WP-00 permitted only demo-* emulator project IDs. BC-PLAY-READY-01 R4a (PL decision P6, 2026-12-07)
# adds one narrow, project-specific exception, defined only by config/hosted-firebase.json:
#   - .firebaserc may name the approved projectId, and only in backend/.firebaserc;
#   - a Firebase Android API key (AIza...) may appear only in the config's apiKeyFile (the RELEASE
#     HostedEnvironment.kt) and must equal the config's apiKey (null until R4b: then no key at all);
#   - the approved projectId and apiKey must never appear in a debug or test-debug source set
#     (debug builds stay emulator-only);
#   - the backend constant HOSTED_PROJECT_ID must equal the config's projectId.
# Everything else is unchanged: google-services.json, GoogleService-Info.plist and service-account
# files are banned outright, as are OAuth client IDs, *.firebaseio.com / *.firebaseapp.com hosts and
# the Google Services Gradle plugin. Any other non-demo project ID or API key fails.
set -euo pipefail

root="${1:-.}"
cd "$root"
status=0

fail() {
  echo "FAIL: $*"
  status=1
}

py=""
for c in python3 python; do
  if command -v "$c" >/dev/null 2>&1 && "$c" -c 'import json' >/dev/null 2>&1; then py="$c"; break; fi
done
[ -n "$py" ] || { echo "FAIL: python3 is required"; exit 1; }

# ---- The approved hosted project (config/hosted-firebase.json); absent = demo-only, as in WP-00 ----
config="config/hosted-firebase.json"
project_id=""
api_key=""
api_key_file=""
if [ -f "$config" ]; then
  if ! parsed=$("$py" - "$config" 2>&1 <<'PY'
import json, re, sys
c = json.load(open(sys.argv[1], encoding="utf-8"))
allowed = {"schema", "decision", "projectId", "region", "androidPackage", "androidAppId", "apiKey", "apiKeyFile", "hostingDomain"}
extra = sorted(set(c) - allowed)
if extra: sys.exit(f"unknown keys {extra}")
pid = c.get("projectId")
if not isinstance(pid, str) or not re.fullmatch(r"[a-z][a-z0-9-]{4,28}[a-z0-9]", pid) or pid.startswith("demo-"):
    sys.exit("projectId must be a real (non-demo) Firebase project ID")
key = c.get("apiKey")
if key is not None and (not isinstance(key, str) or not re.fullmatch(r"AIza[0-9A-Za-z_-]{35}", key)):
    sys.exit("apiKey must be null or one Firebase Android API key")
kf = c.get("apiKeyFile")
if kf != "android/app/src/release/kotlin/com/penningtonlabs/baileyscart/family/HostedEnvironment.kt":
    sys.exit("apiKeyFile must be the RELEASE HostedEnvironment.kt")
app = c.get("androidAppId")
if app is not None and (not isinstance(app, str) or not re.fullmatch(r"1:[0-9]{6,20}:android:[0-9a-f]{6,40}", app)):
    sys.exit("androidAppId must be null or a Firebase Android app ID")
dom = c.get("hostingDomain")
if dom is not None and (not isinstance(dom, str) or not re.fullmatch(r"[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+", dom)):
    sys.exit("hostingDomain must be null or a lower-case host name")
if c.get("region") != "us-central1": sys.exit("region must be us-central1 (PL P2)")
if c.get("androidPackage") != "com.penningtonlabs.baileyscart": sys.exit("androidPackage must be the permanent application ID")
print(pid); print(key or ""); print(kf)
PY
  ); then
    fail "$config: invalid ($(tail -1 <<<"$parsed"))"
  else
    project_id=$(sed -n 1p <<<"$parsed")
    api_key=$(sed -n 2p <<<"$parsed")
    api_key_file=$(sed -n 3p <<<"$parsed")
  fi
fi

# Files that only exist when an app is connected to a real Firebase project.
# Includes gitignored copies: .gitignore blocks commits, but a local copy still must not exist.
while IFS= read -r f; do
  fail "real Firebase client config file present: $f"
done < <(git ls-files -co -- '*google-services.json' '*GoogleService-Info.plist' '*service-account*.json' | sort -u)

# Every project ID in .firebaserc files must be a demo-* emulator ID, or the approved project in
# backend/.firebaserc only.
while IFS= read -r rc; do
  while IFS= read -r id; do
    case "$id" in
      demo-*) ;;
      *)
        if [ -n "$project_id" ] && [ "$id" = "$project_id" ] && [ "$rc" = "backend/.firebaserc" ]; then
          :
        else
          fail "$rc: non-demo Firebase project ID '$id'"
        fi
        ;;
    esac
  done < <(grep -oE '"[^"]+"[[:space:]]*:[[:space:]]*"[^"]+"' "$rc" | sed -E 's/.*:[[:space:]]*"([^"]+)"/\1/')
done < <(git ls-files -co --exclude-standard -- '*.firebaserc')

# Tracked sources (this script excluded: it contains the patterns themselves).
files() {
  git ls-files -co --exclude-standard -z | grep -zvE '^scripts/check-no-real-firebase\.sh$'
}

# OAuth client IDs, production Firebase hostnames and the Google Services plugin: no exception.
patterns='[0-9]+-[0-9a-z]{32}\.apps\.googleusercontent\.com|[a-z0-9-]+\.firebaseio\.com|[a-z0-9-]+\.firebaseapp\.com|com\.google\.gms\.google-services'
if hits=$(files | xargs -0 -r grep -nIE "$patterns" -- 2>/dev/null); then
  while IFS= read -r line; do
    fail "production Firebase reference: ${line%%:*}:$(cut -d: -f2 <<<"$line")"
  done <<<"$hits"
fi

# Firebase/Google API keys: only the approved key, only in the approved file. config/hosted-firebase.json
# holds the key by definition and is validated above.
if hits=$(files | grep -zvE '^config/hosted-firebase\.json$' | xargs -0 -r grep -noIE 'AIza[0-9A-Za-z_-]{35}' -- 2>/dev/null); then
  while IFS= read -r line; do
    file="${line%%:*}"
    rest="${line#*:}"
    lineno="${rest%%:*}"
    key="${rest#*:}"
    if [ -n "$api_key" ] && [ "$file" = "$api_key_file" ] && [ "$key" = "$api_key" ]; then
      continue
    fi
    fail "Firebase/Google API key outside the approved exception: $file:$lineno"
  done <<<"$hits"
fi

# Debug builds stay emulator-only: the approved project ID and key never appear in debug sources.
if [ -n "$project_id" ]; then
  needles=("$project_id")
  if [ -n "$api_key" ]; then needles+=("$api_key"); fi
  for needle in "${needles[@]}"; do
    if hits=$(git ls-files -co --exclude-standard -z -- 'android/app/src/debug' 'android/app/src/testDebug' 'android/app/src/androidTestDebug' \
        | xargs -0 -r grep -nIF -- "$needle" 2>/dev/null); then
      while IFS= read -r line; do
        fail "hosted project identifier in a debug source set: ${line%%:*}:$(cut -d: -f2 <<<"$line")"
      done <<<"$hits"
    fi
  done
  # The backend's approved-runtime constant must name the same project.
  backend_const="backend/functions/src/hostedProject.ts"
  if [ ! -f "$backend_const" ] || ! grep -qF "export const HOSTED_PROJECT_ID = \"$project_id\";" "$backend_const"; then
    fail "$backend_const: HOSTED_PROJECT_ID missing or different from $config projectId"
  fi
fi

if [ "$status" -eq 0 ]; then
  if [ -n "$project_id" ]; then
    if [ -n "$api_key" ]; then keynote="the approved key in $api_key_file only"; else keynote="none"; fi
    echo "PASS: no real Firebase configuration beyond the approved project '$project_id' (API key: $keynote)."
  else
    echo "PASS: no real Firebase configuration found (demo-* only)."
  fi
fi
exit "$status"
