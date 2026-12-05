# Building newBaileysCart (WP-00 foundations)

These steps reproduce the WP-00 build on a clean machine. A clean-cache build was verified locally on 2026-10-27, after the Fix A repair. Pinned versions and their sources are in `docs/wp00/VERSION_DECISION_RECORD.md`.

## Prerequisites

| Tool | Version | Notes |
|---|---|---|
| JDK | Temurin 21.0.12+8 | Set `JAVA_HOME`. Gradle runs on 17–27, but use the pinned JDK to match CI. |
| Android SDK | `platforms;android-37.0`, `build-tools;36.0.0` | Set `ANDROID_HOME`, or create an untracked `android/local.properties`. |
| Node.js | 22.x | `backend/functions/.nvmrc` |
| gitleaks | 8.30.1 | Optional locally; required in CI |
| osv-scanner | 2.7.0 | Optional locally; required in CI |

Gradle is not installed separately. Always use the wrapper (`android/gradlew`). It downloads Gradle 9.8.2 and verifies its SHA-256.

## Android

```sh
cd android
./gradlew assembleDebug assembleRelease test lint
```

- The release APK is **unsigned** (`app/build/outputs/apk/release/app-release-unsigned.apk`). No signing material exists in WP-00.
- Lockfiles are strict and checksums are verified on every resolution. A lock or checksum mismatch, or an artifact with no recorded checksum, fails the build. This is intentional and must be reviewed.

### Changing dependencies: regenerate from an empty Gradle cache

Always regenerate locks and verification metadata from an **empty** `GRADLE_USER_HOME`. A warm cache hides parent POM and BOM files that a clean machine downloads. Gradle never records those files, and clean builds then fail verification. That is exactly what broke FORGE run 40447910773 (see the evidence manifest).

```sh
cd android
export GRADLE_USER_HOME="$(mktemp -d)"   # empty cache, deleted afterwards
./gradlew assembleDebug assembleRelease test lint :app:dependencies :core:model:dependencies \
  --write-locks --write-verification-metadata sha256
```

Then:
1. Check that the diff of `verification-metadata.xml` only *adds* entries. No existing checksum may change.
2. Validate new checksums against publisher metadata (for example, Maven Central `.sha1`).
3. Prove the result with a full build from a *second* empty cache: `./gradlew clean assembleDebug assembleRelease test lint`.

The Linux and macOS `aapt2` entries were added by hand. A regeneration on Windows keeps existing entries, so they remain.

### Repeat-build check (PL-PP-WP00-01)

```sh
cd android
./gradlew clean :app:assembleRelease :core:model:jar --no-build-cache --rerun-tasks
sha256sum app/build/outputs/apk/release/*.apk core/model/build/libs/*.jar
```

Run this twice and compare hashes. Identical hashes show the procedure is deterministic on that machine. They don't guarantee identical binaries across machines.

### Release isolation check (BC-S2-LOCAL-PERSIST LP-2, NC-98)

The debug LOCAL DEMO stores its list with `:core:storage`, added to `:app` through `debugImplementation` only. The release APK must contain none of it. Check a built release APK with:

```sh
export ANDROID_HOME=...        # or BUILD_TOOLS=<sdk>/build-tools/<version>
scripts/check-release-isolation.sh android/app/build/outputs/apk/release/app-release-unsigned.apk <evidence-dir> [expected-sha256]
```

The script keeps the raw `dexdump` class list and the `aapt2` badging, permission and resource dumps in `<evidence-dir>`. It fails if the APK contains any of the following:
- `:core:storage`, Room, `androidx.sqlite`, SQLCipher or LOCAL DEMO classes;
- a native library other than Compose's `libandroidx.graphics.path.so`;
- the `INTERNET` permission;
- the fictional E-11a demo identity, alias prefix or storage directory name.

It also fails if `app/src/main` or `app/src/release` references storage or the demo identity, and, when given, if the APK hash differs. It runs locally; it is not a FORGE job.

## Backend (WP-03 Slice 1)

```sh
cd backend/functions
npm ci --ignore-scripts
npm run typecheck
npm test                     # D1 unit tests, no emulator
npm audit --audit-level=high
npm run test:emulator        # D2/D3: Auth, Firestore, Functions emulators (needs Java 21+)
```

`test:emulator` takes about 10 minutes, mostly the three 50-iteration concurrency stress tests. Set `WP03_STRESS_ITERATIONS` to change the iteration count for local runs only; FORGE uses the default of 50. Dependency pins and overrides are recorded in `docs/wp03/VERSION_DECISION_RECORD.md`.

## Supply-chain and secret checks

Run these from the repository root:

```sh
gitleaks git --config .gitleaks.toml --redact .
osv-scanner scan source -L android/app/gradle.lockfile -L android/core/model/gradle.lockfile -L backend/functions/package-lock.json
bash scripts/check-no-real-firebase.sh
```

`gitleaks dir` also scans untracked and ignored files, such as build outputs and local notes. CI scans only the checked-out tracked files.

### npm audit gate

FORGE audits the full backend dependency tree, development dependencies included, and evaluates the report:

```sh
cd backend/functions
npm audit --json > npm-audit.json || true
node ../../scripts/check-npm-audit.mjs npm-audit.json package-lock.json
```

The gate fails on every HIGH or CRITICAL finding, except the one pinned exception below. A missing or malformed report also fails. `scripts/check-osv-exceptions.mjs` pins these workflow steps.

### Security exception: BC-SEC-NPM-DEC03 (expires 2027-01-15)

One time-boxed, advisory-scoped exception is active. BC-SEC-NPM-DEC01 created it (PL, 2026-12-02, Track 3). BC-SEC-NPM-DEC02 renewed it on 2026-12-04 with its scope unchanged. BC-SEC-NPM-DEC03 (PL, 2026-12-05) added exactly one advisory, GHSA-9239-v992-p74f, with the same scope and the same expiry. The PL is its owner.

**DEC03 (2026-12-05):**
- **Why:** the R2 post-merge FORGE run (47579882328) failed when GHSA-9239-v992-p74f (CVE-2026-140229, HIGH) reached the advisory data on 2026-12-05. It affects `tar` < 8.0.0 and is fixed only in 8.0.0, so 7.5.24 cannot be patched in range.
- **Threat model:** a crafted archive can make `tar` allocate unbounded memory while decompressing, bypassing `maxDecompressionRatio` (denial of service). Here `tar` runs only in development tooling (`firebase-tools` extracting emulator downloads, and `node-gyp` building `re2`), on developer machines and CI runners, on archives fetched from those tools' own sources. No production path exists; the impact is a crashed or stalled tooling process.
- **Also fixed, not excepted:** GHSA-3924-r96c-gp9w (LOW, `minimatch` 11.0.6–11.0.9) by a lockfile-only update of `glob`'s nested `minimatch` from 11.0.9 to 11.0.10, inside `glob` 14.0.6's own `^11.0.5` range.
- **Evidence:** the real audit after the fix is `scripts/forge/tests/fixtures/npm-audit-bc-sec-npm-dec03.json`: `tar` is the only finding, with exactly the DEC02 advisories plus GHSA-9239-v992-p74f.

**Renewal check (2026-12-04):**
- No upstream fix exists. `firebase-tools` 15.38.1 still requires `tar` `^7.5.21`, `node-gyp` 13.1.0 requires `^7.5.7`, and 7.5.24 is the last 7.x release.
- The real audit lists exactly the 19 advisories DEC01 covered, all on `tar@7.5.24`. It is kept as `scripts/forge/tests/fixtures/npm-audit-bc-sec-npm-dec02.json`.

**Follow-up (PL direction, 2026-12-04):**
- A `tar@8.1.2` compatibility experiment is targeted for 2027-01-05.
- If it fails, a proposal to isolate the emulator tooling is due by 2027-01-10.
- Either outcome must be settled before 2027-01-15, when the gate fails again.

| Item | Value |
|---|---|
| Package | `tar` **exactly 7.5.24**, in `backend/functions/package-lock.json` |
| Scope | development only: `firebase-tools` → `tar`, and `firebase-tools` → `superstatic` → `re2` → `node-gyp` → `tar`. No production path |
| npm audit gate | the 19 HIGH advisories listed in `APPROVED.ids` in `scripts/check-npm-audit.mjs` (the MODERATE GHSA-p96f-8xj2-g85p is non-blocking there) |
| osv-scanner | 20 entries in `backend/functions/osv-scanner.toml`: the 19 HIGH IDs plus GHSA-p96f-8xj2-g85p |
| Expiry | `2027-01-15T00:00:00Z`, enforced three ways: the npm gate fails at or after it, the osv policy step rejects an expired or later `ignoreUntil` (ceiling `MAX_UNTIL`), and osv-scanner stops ignoring the entries |

**Why the exception is needed:**
- No fixed `tar` 7.x release exists for these advisories; they are fixed only in `tar` 8.0.0 or later, one in 8.0.2 or later.
- `firebase-tools` (through 15.38.1) and `node-gyp` 13.1.0 require `tar` `^7`.
- Forcing `tar` 8.0.2 with an override breaks `node-gyp install` (`extract needs input or file`). This was GEP Track 1, which the PL rejected.

**What still fails the gate:**
- any other advisory, any CRITICAL finding, or a listed advisory re-rated CRITICAL;
- `tar` at any other version;
- a `tar` node that is not development-only, or one reachable outside `firebase-tools`;
- `firebase-tools` moving to production dependencies;
- expiry;
- any scanner configuration change outside the policy.

The tests in `scripts/forge/tests/security-exceptions.test.mjs` cover each case.

**Removal:** remove the exception, returning the allowlists to empty, as soon as `firebase-tools` and `node-gyp` accept `tar` 8.0.2 or later, or at expiry. Renewing it needs a new PL decision.

BC-SEC-REMEDIATE-01 retired the three exceptions that were due to expire at `2026-12-01T00:00:00Z`:

| Advisory | Package | How it was retired |
|---|---|---|
| GHSA-3g3m-2fjr-6pw4 | `glob` 10.5.0 | `@google-cloud/firestore` 9.4.1 (lockfile only) removed the production path. The npm override `glob` 14.0.6 (PL-approved, glob only) replaced the development copy. |
| GHSA-g3hv-75wg-m249 | `minimatch` 9.0.9 | Removed with `glob` 10. `glob` 14.0.6 uses `minimatch` 11.0.9. The other copies (3.1.5, 5.1.9, 6.2.3) are outside the advisory's current range. |
| GHSA-fc5q-39xc-vjpf | `picomatch` | GitHub withdrew the advisory on 2026-11-18. No dependency change was needed. |

## CI (FORGE, GitHub Actions)

`.github/workflows/forge-wp00.yml` runs on:

- pushes to `develop` and `main` (feature and fix branches are checked by their pull request run, not on push)
- pull requests targeting `main` or `develop`
- manual dispatch (`workflow_dispatch`)

Runs on `main` and `develop` are never cancelled or superseded by later runs, because each gets its own concurrency group. Pull request runs and manual runs on other refs cancel an in-progress run for the same ref.

The jobs are:

1. Wrapper validation
2. Android compile, lint and unit tests
3. Clean repeat build: two independent clean builds. The `core:model` JAR must be byte-identical or the job fails (hard gate). The APK comparison only warns (informational for WP-00). Hashes go to notice annotations, the job summary and the `repeat-build-evidence` artifact.
4. Backend typecheck, tests and npm audit
5. Backend emulator tests (WP-03 Slice 1 D2/D3), with the log uploaded as `emulator-test-evidence`
6. osv-scanner plus CycloneDX SBOM
7. gitleaks (full history and working tree)
8. Firebase guard
9. `forge-gate`, which fails unless every upstream job succeeded

Make `FORGE gate` the required status check in branch protection. That is a PL action in repository settings.

Platform limitations:
- CI runs on Linux (`ubuntu-24.04`).
- Local evidence for WP-00 was collected on Windows 11 with Git Bash.
- The repeat-build job compares two builds on the same runner, not across operating systems.

## Firebase emulators (demo-only)

- `backend/firebase.json` defines Auth, Firestore and Functions emulator ports, the functions codebase and `backend/firestore.rules` (deny all direct client access).
- `backend/.firebaserc` names only `demo-newbaileyscart`. A `demo-*` project ID makes the Firebase emulators run offline-only, and they never contact real resources.
- WP-03 Slice 1 installs `firebase-tools` as a test-only dependency and runs the emulators in the `backend-emulator` FORGE job.
- The emulators do not verify ID-token or App Check signatures (W-01 evidence D-5). Emulator tests prove business logic, transactions and rule evaluation, not production authentication.
- Emulator results never prove production behavior (for example TTL enforcement, contention or quotas).
- `scripts/check-no-real-firebase.sh` fails if it finds any of these:
  - a `google-services.json`, `GoogleService-Info.plist` or service-account file (tracked, untracked or ignored)
  - a non-`demo-*` project ID in a `.firebaserc`
  - a Google API key, OAuth client ID, `firebaseio.com`/`firebaseapp.com` host, or the google-services Gradle plugin in tracked or untracked files

## Known local-environment issue

TLS-inspecting antivirus software can make Gradle fail with `Plugin ... was not found` while dependency downloads work in a browser or curl. The JDK doesn't trust the antivirus root certificate. On Windows, a local-only workaround is to set an environment variable rather than committing anything:

```sh
export JAVA_TOOL_OPTIONS="-Djavax.net.ssl.trustStoreType=Windows-ROOT"
```

Dependency integrity is still enforced by `verification-metadata.xml` checksums, whatever the transport.
