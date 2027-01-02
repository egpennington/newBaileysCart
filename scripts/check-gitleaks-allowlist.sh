#!/usr/bin/env bash
# PL-PP-WP03-69 (R4b, PL authorization 2026-12-09): BEHAVIOURAL check of the one gitleaks exception.
#
#   GITLEAKS=<path to gitleaks 8.30.1> bash scripts/check-gitleaks-allowlist.sh [repo-root]
#
# Runs the real gitleaks binary with the repository's .gitleaks.toml against generated cases in
# throwaway directories outside the repository, and fails unless:
#   - the approved key is NOT reported in each approved file, individually (positive controls);
#   - it IS reported in an unauthorized path and in near-matching paths;
#   - a different key, a near-matching key (one character changed) and an unrelated secret ARE
#     reported, even inside an approved file.
# The approved key is read from config/hosted-firebase.json at run time and the other keys are
# generated at random, so this script contains no key. The unrelated secret is a fixed synthetic value,
# derived at run time from a seed (FORGE-FIX-GL-SELFTEST-01): a random value was sometimes all letters,
# which gitleaks' generic-api-key rule deliberately ignores, so the case failed about 1 run in 250
# (post-merge FORGE run 53221845951). Output shows rule IDs, files and counts only;
# gitleaks runs with --redact and its JSON reports are deleted.
set -euo pipefail

root="$(cd "${1:-.}" && pwd)"
GL="${GITLEAKS:-./gitleaks}"
[ -x "$GL" ] || [ -x "$GL.exe" ] || GL="$(command -v gitleaks || true)"
[ -n "$GL" ] || { echo "FAIL: gitleaks binary not found (set GITLEAKS)"; exit 2; }
# Absolute path: every case runs from its own temporary directory (FORGE run 48403424815 failed with
# exit 127 because a relative ./gitleaks no longer resolved after the cd).
case "$GL" in /*|[A-Za-z]:*) ;; *) GL="$(cd "$(dirname "$GL")" && pwd)/$(basename "$GL")" ;; esac
"$GL" version >/dev/null 2>&1 || { echo "FAIL: gitleaks at $GL does not run"; exit 2; }
py=""
for c in python3 python; do
  if command -v "$c" >/dev/null 2>&1 && "$c" -c 'import json' >/dev/null 2>&1; then py="$c"; break; fi
done
[ -n "$py" ] || { echo "FAIL: python3 is required"; exit 2; }

CONFIG="$root/.gitleaks.toml"
KT='android/app/src/release/kotlin/com/penningtonlabs/baileyscart/family/HostedEnvironment.kt'
CFG='config/hosted-firebase.json'

# Values: the approved key, a different well-formed key, a near match, an unrelated secret.
read -r KEY OTHER NEAR SECRET < <("$py" - "$root/$CFG" <<'PY'
import hashlib, json, secrets, string, sys
key = json.load(open(sys.argv[1], encoding="utf-8"))["apiKey"]
alphabet = string.ascii_letters + string.digits
other = "AIza" + "".join(secrets.choice(alphabet + "-_") for _ in range(35))
last = key[-1]
near = key[:-1] + ("A" if last != "A" else "B")
# Unrelated secret: deterministic and synthetic (not a credential of any service). 32 characters from
# the SHA-256 of a fixed seed; it mixes upper case, lower case and digits, so the generic rule's
# letters-only, digits-only and entropy filters cannot skip it. The value never appears in a file.
seed = b"newBaileysCart gitleaks allowlist self-test: unrelated synthetic secret, v1"
secret = "".join(alphabet[b % len(alphabet)] for b in hashlib.sha256(seed).digest())
assert len(secret) == 32
assert any(c.isdigit() for c in secret) and any(c.islower() for c in secret) and any(c.isupper() for c in secret)
assert len(key) == len(other) == len(near) == 39 and key != near and key != other
print(key, other, near, secret)
PY
)

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
failures=0

# case NAME EXPECT(clean|found) PATH LINE
run_case() {
  local name="$1" expect="$2" rel="$3" line="$4"
  local d="$work/$name"
  mkdir -p "$d/$(dirname "$rel")"
  printf '%s\n' "$line" > "$d/$rel"
  local rc=0
  (cd "$d" && "$GL" dir --config "$CONFIG" --redact --no-banner --no-color --exit-code 0 \
      --report-format json --report-path "$work/$name.json" . >/dev/null 2>&1) || rc=$?
  if [ "$rc" -ne 0 ] || [ ! -s "$work/$name.json" ]; then
    printf 'FAIL %-44s gitleaks did not complete (exit %s)\n' "$name" "$rc"
    failures=$((failures + 1))
    return 0
  fi
  local summary
  summary="$("$py" - "$work/$name.json" <<'PY'
import json, sys
f = json.load(open(sys.argv[1], encoding="utf-8")) or []
print(len(f), ",".join(sorted({x["RuleID"] for x in f})) or "-")
PY
)"
  rm -f "$work/$name.json"
  local n="${summary%% *}" rules="${summary#* }"
  local verdict=PASS
  if [ "$expect" = clean ] && [ "$n" != 0 ]; then verdict=FAIL; fi
  if [ "$expect" = found ] && [ "$n" = 0 ]; then verdict=FAIL; fi
  [ "$verdict" = PASS ] || failures=$((failures + 1))
  printf '%-4s %-44s expect=%-5s findings=%s rules=%s path=%s\n' "$verdict" "$name" "$expect" "$n" "$rules" "$rel"
}

kt_line() { printf '        apiKey = "%s",' "$1"; }
json_line() { printf '{ "apiKey": "%s" }' "$1"; }

# Positive controls: each approved path, individually.
run_case approved-key-in-HostedEnvironment.kt clean "$KT" "$(kt_line "$KEY")"
run_case approved-key-in-hosted-firebase.json clean "$CFG" "$(json_line "$KEY")"
# Unauthorized and near-matching paths.
run_case approved-key-in-unauthorized-file found "docs/notes.md" "$(kt_line "$KEY")"
run_case approved-key-in-debug-HostedEnvironment.kt found "android/app/src/debug/kotlin/com/penningtonlabs/baileyscart/family/HostedEnvironment.kt" "$(kt_line "$KEY")"
run_case approved-key-in-HostedEnvironment.kt.bak found "$KT.bak" "$(kt_line "$KEY")"
run_case approved-key-in-hosted-firebase.json.bak found "$CFG.bak" "$(json_line "$KEY")"
run_case approved-key-in-nested-config-path found "x/$CFG" "$(json_line "$KEY")"
# Different values inside the approved files.
run_case different-key-in-HostedEnvironment.kt found "$KT" "$(kt_line "$OTHER")"
run_case different-key-in-hosted-firebase.json found "$CFG" "$(json_line "$OTHER")"
run_case near-match-key-in-HostedEnvironment.kt found "$KT" "$(kt_line "$NEAR")"
run_case unrelated-secret-in-HostedEnvironment.kt found "$KT" "    private val secretToken = \"$SECRET\""

if [ "$failures" -ne 0 ]; then
  echo "FAIL: gitleaks allowlist behaviour ($failures case(s) wrong)"
  exit 1
fi
echo "PASS: gitleaks allowlist behaviour (the exact key is allowed only in its two files; everything else is reported)"
