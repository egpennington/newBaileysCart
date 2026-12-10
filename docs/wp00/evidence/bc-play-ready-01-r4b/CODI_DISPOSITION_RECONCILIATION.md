# CODI reconciliation of the R4b + F-1 D4 disposition (PR #51, `a0c9093`), 2026-12-09

Inputs (verbatim, this folder): `GAI_D4_REPORT_PR51_R4B_F1.md` (PASS / GO) and `GAI_D4_ADDENDUM_PR51_R4B_F1.md` (CM-01 to CM-03; PASS / GO confirmed). CipherMuse accepts the addendum and recommends GO (PL-relayed).

## CM-01 to CM-03 against the evidence

| Item | GAI addendum | CODI check against evidence | Result |
|---|---|---|---|
| CM-01 negative controls | 36 numbered identifiers, 38 executions, all CAUGHT and restored | Parsed every `nc\NC-*.json` and `f1\nc\NC-*.json` record of record: **38 executions** (R4b 26, F-1 12), **36 identifiers NC-176 to NC-211, no gaps**, every verdict CAUGHT, every `restored` true. Additionally 6 superseded NC-196 to NC-201 executions before the path fix (`nc\attempt-before-path-fix\`, all CAUGHT), not counted. | **Agrees** |
| CM-02 API restrictions | Identity Toolkit, Token Service, Cloud Firestore, Firebase App Check; PL-reported | `console\step08-api-key.md`: "Cloud Firestore API, Firebase App Check API, Identity Toolkit API, Token Service API"; three Play app-signing SHA-1s on `com.penningtonlabs.baileyscart`. | **Agrees**; precision note: recorded at console **step 8** (the addendum says step 10, which supplied the key value) |
| CM-03 (1) intermittent failure | Unexplained, non-reproduced; "resource starvation" withdrawn | `f1\nc\baseline-emulator-detectors.txt` (62/63, summary only), `baseline-rule6-diagnosis.txt` (5/5), `baseline-f1-file.txt` (9/9), `baseline-emulator-detectors-run2.txt` (63/63), `f1\backend-emulator-full.log` (502/502), FORGE 48435576228 | **Agrees** |
| CM-03 (2) live Auth deletion | Source guard verified in CI; console setting PL-reported; live enforcement deferred to R4c (PL-PP-WP03-66) | `scripts/check-no-client-auth-delete.mjs` runs in the FORGE self-tests; `console\step04-auth.md` | **Agrees** |

## Other details of the GAI report checked

- "Verified clean across all 71 Kotlin files": the guard scans **50** Kotlin files under `android/app/src` (86 under `android` in total). Non-blocking erratum.
- "PL-PP-WP03-69 … Linux CI D3 PASS on run 48435576228": the first Linux D3 was run 48404410482 on `ffa9bbd`; 48435576228 re-confirms it on the candidate.
- "createdBy and lastActorUid set to null": correct (`backend/functions/src/persistence/accountDeletion.ts`, both fields).

## Evidence-format finding

`nc\NC-190.json` and `nc\NC-193.json` (sealed R4b records) don't parse as JSON: the earlier redaction of the key also removed an escaped quote. Their id, verdict (CAUGHT), restored (true) and hash fields are intact and readable as text. They are left unaltered. Register BC-R4b-EVIDENCE-JSON.

## Pre-merge verification (2026-12-09, after the disposition)

| Check | Result | Source |
|---|---|---|
| PR #51 head | `a0c9093855181b1b1b04e36bc8a35930778b3c72`; local = remote; working tree clean before the prepared records | GitHub API; git |
| PR state | open, not merged, not draft; **mergeable: true, mergeable_state: clean**; base `develop@f4eb762` = current `develop` tip (up to date) | GitHub API |
| FORGE 48435576228 | completed, **success**, attempt 1; latest run on the branch | GitHub API |
| Required checks | 12/12 check runs on the head succeeded, including `FORGE gate`; none pending | GitHub API |
| REM02 zero exceptions | `backend/functions/package.json`, `package-lock.json`, `stubs/re2/package.json`, `scripts/check-npm-audit.mjs`, `scripts/check-osv-exceptions.mjs` identical to `develop`; no `osv-scanner.toml` | git |
| Exact-key gitleaks exception | `.gitleaks.toml` unchanged since `f85510f` (one allowlist: both rules, the exact key, two paths, AND); `ffa9bbd` changed only the behaviour script | git |
| Zion's Gradle files | `android/app/gradle.lockfile` (M), `android/gradle/verification-metadata.xml` (M), `android/gradle/gradle-daemon-jvm.properties` (??) in `C:\dev\newBaileysCart`, last modified 2026-11-08/09; not in any R4b commit | git; file times |

## Prepared, not committed

`PREPARED_RECORD_UPDATES_v1.28.patch` (6 files; the key is absent): register v1.28 (D4 disposition, CM-01 to CM-03, diagnostic-retention rule, R4c Auth-deletion requirement, evidence-format and precision notes) and the PL-PP-WP03-68 to -71 D3/D4 updates, all still PARTIAL; WP03-66 R4c note. Verity check, docs check and docs tests PASS on the working tree.
