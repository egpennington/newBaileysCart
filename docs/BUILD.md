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

## Play identity and signing (BC-PLAY-READY-01 R3)

PL decisions D1–D6 (2026-12-06):
- **App ID** `com.penningtonlabs.baileyscart` (D1). It can never change after the first Play upload. Debug builds use `com.penningtonlabs.baileyscart.debug`, so they can never replace the Play copy.
- **Versions** (D6): `versionCode` starts at 1 and goes up by one for every upload; `versionName` starts at `0.1.0`.
- **Upload key** (D2): the Project Lead creates it, owns it and backs it up. The key, its properties file and its passwords never go into a Git worktree, a CI system or an AI conversation.
- **Play App Signing** (D3) with a key Google generates and holds. Google re-signs every app it delivers with that key.
- **First internal release** (D5): the current fail-closed build, which shows "The service isn't available yet." and makes no network calls.

### Two fingerprints, two purposes

| Certificate | Who holds the key | Where its SHA-256 comes from | Used for |
|---|---|---|---|
| Upload key | Project Lead | `scripts/verify-signed-bundle.sh`; Play Console App integrity, "Upload key certificate" | Play checks that uploads come from you |
| App-signing key | Google | Play Console App integrity, "App signing key certificate"; the Play-generated universal APK | Firebase App Check (Play Integrity) and the invite links' `assetlinks.json` in R4 |

Firebase needs the **app-signing** fingerprint, not the upload one. The R4 Play Integrity policy decides which builds App Check accepts. Production uses a strict policy that requires a Play-recognized app.

### What FORGE checks (no key involved)

Release builds are unsigned unless `BC_UPLOAD_SIGNING` is set, and FORGE never sets it. On every FULL run:
- The Android job builds the release APK, the release bundle and the universal APK that bundletool generates from the bundle.
- `scripts/check-release-isolation.sh` must pass on the release APK and on the universal APK. The debug APK must fail.
- `scripts/check-release-bundle.sh` checks four things:
  - the bundle and both APKs carry the permanent ID and a valid version;
  - debug carries `.debug`;
  - the bundle's compiled code (dex) and native libraries match the scanned release APK and the universal APK;
  - no artifact contains the old placeholder ID, a signature or key material.

  A bundle and an APK are different containers, so this compares code and identity, not bytes.
- Two positive controls must fail the bundle check: the debug APK passed as the release APK, and a bundle with one changed dex byte (`scripts/forge/tamper-bundle-dex.py`).
- The repeat-build job requires the unsigned bundle to be byte-identical across two clean builds, like the `core:model` JAR.
- `scripts/check-no-signing-material.sh` fails on any of these in the checkout: a keystore (`*.jks`, `*.keystore`, `*.jceks`, `*.p12`, `*.pfx`, `*.pk8`, or JKS/JCEKS content), a signing or keystore properties file, a PEM private key, or a signing password written in a file or on a command line.

### Project Lead: create and keep the upload key (once)

Run these in **your own** terminal, not through an AI session. Keep the folder outside every Git repository; `C:\Users\<you>\BaileysCartKeys` is fine if no folder above it contains `.git`.

```powershell
mkdir $HOME\BaileysCartKeys
cd $HOME\BaileysCartKeys
& "C:\Program Files\Android\Android Studio1\jbr\bin\keytool.exe" -genkeypair -v -keystore baileyscart-upload.jks -alias upload -keyalg RSA -keysize 4096 -validity 10000
```

The JBR path is where Android Studio is installed on the PL desktop (`Android Studio1`); any JDK 17+ keytool works. keytool asks for the password and your name, and it never shows the password. Then:
- **Back up** `baileyscart-upload.jks` offline (for example on a USB drive kept apart from the PC), and keep the password in a password manager.
- **If the key is lost or leaked**, uploads stop until Play support resets the upload key; the app itself is safe because Google holds the app-signing key.
- **Create** `$HOME\BaileysCartKeys\upload-signing.properties` with exactly two lines and no password:

  ```properties
  storeFile=C:/Users/<you>/BaileysCartKeys/baileyscart-upload.jks
  keyAlias=upload
  ```

### Project Lead: build and verify the signed bundle (each upload)

In your own PowerShell window, from a clean checkout of the merged commit:

```powershell
cd <checkout>\android
.\gradlew.bat clean :app:bundleRelease                     # unsigned reference
Copy-Item app\build\outputs\bundle\release\app-release.aab $HOME\BaileysCartKeys\reference-unsigned.aab
$env:BC_UPLOAD_SIGNING = "$HOME\BaileysCartKeys\upload-signing.properties"
$env:BC_UPLOAD_STORE_PASSWORD = [Net.NetworkCredential]::new('', (Read-Host -AsSecureString 'Upload keystore password')).Password
$env:BC_UPLOAD_KEY_PASSWORD = $env:BC_UPLOAD_STORE_PASSWORD   # keytool's default PKCS12 keystore uses one password
.\gradlew.bat :app:bundleRelease                           # signed with the upload key
Copy-Item app\build\outputs\bundle\release\app-release.aab $HOME\BaileysCartKeys\baileyscart-<versionCode>-signed.aab
Remove-Item Env:BC_UPLOAD_SIGNING, Env:BC_UPLOAD_STORE_PASSWORD, Env:BC_UPLOAD_KEY_PASSWORD
```

The build fails if any of these hold:
- the properties file or keystore is inside a Git worktree;
- the properties file contains anything except `storeFile` and `keyAlias`;
- a password variable is missing.

Then verify in Git Bash. The script reads only the public certificate:

```sh
scripts/verify-signed-bundle.sh ~/BaileysCartKeys/baileyscart-<versionCode>-signed.aab ~/BaileysCartKeys/reference-unsigned.aab <evidence-dir>
```

It must print `VERDICT=PASS`: the signature verifies, there's exactly one signer, and the content is byte-identical to the unsigned reference. Record the upload-key SHA-256 it prints.

### Project Lead: Play Console (first internal release)

Play Console labels change from time to time; the steps are:
1. **Create the app:** Bailey's Cart; app, free; accept the declarations.
2. **Create an internal testing release:** under Testing, Internal testing. Accept **Play App Signing with a Google-generated key** (D3), upload the verified signed bundle, and add yourself and Joe as testers.
3. **The upload confirms the app ID.** Play rejects a package name that another app already uses, so a successful first upload is the availability check for D1. If it's rejected, stop: the app ID needs a new decision before anything else changes.
4. **Record both fingerprints** from App integrity (App signing). The upload-key fingerprint must match `verify-signed-bundle.sh`.
5. **Download the Play-generated universal APK** from App bundle explorer, under the release's downloads, and run:

   ```sh
   scripts/check-release-isolation.sh <play-universal.apk> <evidence-dir>
   "$ANDROID_HOME/build-tools/<version>/apksigner" verify --print-certs <play-universal.apk>
   ```

   The isolation check must pass, and the apksigner SHA-256 must equal the **app-signing** fingerprint.
6. **Install on both phones** from the internal-testing opt-in link. The app opens and shows "The service isn't available yet."

Steps 4–6 are the evidence for PL-PP-WP03-61, which stays NOT_RUN until they're done on real phones.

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

The gate fails on every HIGH or CRITICAL finding; no advisory is excepted. A missing or malformed report also fails. `scripts/check-osv-exceptions.mjs` pins these workflow steps, and there is no `osv-scanner.toml`, so the scanner ignores nothing.

### Retired: the `tar` exception (BC-SEC-NPM-DEC01 to DEC04), removed by BC-SEC-NPM-REM02

From 2026-12-02 to REM02, one time-boxed exception allowed `tar@7.5.24` in the `firebase-tools` development tree (finally 21 HIGH and 1 MODERATE advisories, until 2027-01-15). BC-SEC-NPM-REM02 (PL authorization 2026-12-08) fixed the cause instead and retired the exception: the npm gate is back to the BC-SEC-REMEDIATE-01 no-exception evaluator, the osv allowlist is empty, and `backend/functions/osv-scanner.toml` is deleted. The DEC01–DEC04 audits are kept as fixtures that must now fail the gate.

**How `tar` 7 was removed (development dependencies only):**

| Item | Setting | Why |
|---|---|---|
| `overrides.tar` | `"8.1.5"` (exact) | Every `tar` advisory is fixed in 8.x. `firebase-tools` uses `tar` only for `tar.create` in App Hosting deploys, which 8.1.5 supports. |
| `devDependencies.re2` | `"file:stubs/re2"` | `node-gyp` 13.1.0 (the latest) cannot use `tar` 8: its streaming `tar.extract()` call fails with `extract needs input or file`. Its only route here was `re2`, an **optional** dependency of `superstatic` (the Hosting emulator). |
| `overrides.re2` | `"$re2"` | Makes `superstatic` use the root stub. npm rejects a plain `file:` override at `npm ci`. |
| `backend/functions/stubs/re2` | package `@penningtonlabs/re2-absent`: no dependencies, no scripts; `index.js` only throws `MODULE_NOT_FOUND` | `superstatic` catches the failed `require('re2')` and uses JavaScript `RegExp`. The unique name keeps scanners from matching registry `re2` advisories, which list every version from 0. |

- **Tree:** `node-gyp`, `nan`, `install-artifact-from-github` and 15 more development-only packages leave the tree. `npm audit` and osv report no findings.
- **Production unchanged:** a production-only install (`NODE_ENV=production npm ci`, as a functions deployment does) installs exactly the same 207 packages as before REM02, with or without `stubs/`.
- **RegExp fallback exposure:** only Hosting rules with a `regex` key would be evaluated by `RegExp` instead of RE2, and only in the local emulator; production Firebase Hosting does not use `superstatic`. FORGE fails if `backend/firebase.json` gains a `regex` Hosting rule.
- **Node:** `tar` 8.1.5 requires Node 22 or later. FORGE and the backend `engines` use 22.
- **Pinned by FORGE:** `scripts/forge/tests/rem02-dependencies.test.mjs` (the overrides, the lockfile shape, the stub, production isolation and the fallback) and `scripts/forge/tests/security-exceptions.test.mjs` (the retired exception stays retired).
- **Changing any of this** (another `tar` version, a real `re2`, removing the stub) is a dependency change that needs its own PL decision.

## CI (FORGE, GitHub Actions)

`.github/workflows/forge-wp00.yml` runs on:

- pushes to `develop` and `main` (feature and fix branches are checked by their pull request run, not on push)
- pull requests targeting `main` or `develop`
- manual dispatch (`workflow_dispatch`)

Runs on `main` and `develop` are never cancelled or superseded by later runs, because each gets its own concurrency group. Pull request runs and manual runs on other refs cancel an in-progress run for the same ref.

The jobs are:

1. Wrapper validation
2. Android compile, lint and unit tests, plus the release bundle and its universal APK. Release isolation runs on the release APK and the universal APK, with the debug APK as positive control. The release bundle check (R3) runs with its two positive controls.
3. Clean repeat build: two independent clean builds. The `core:model` JAR and (R3) the unsigned release bundle must be byte-identical or the job fails (hard gates). The APK comparison only warns (informational for WP-00). Hashes go to notice annotations, the job summary and the `repeat-build-evidence` artifact.
4. Backend typecheck, tests and npm audit
5. Backend emulator tests (WP-03 Slice 1 D2/D3), with the log uploaded as `emulator-test-evidence`
6. osv-scanner plus CycloneDX SBOM
7. Signing key material scan (R3), then gitleaks (full history and working tree)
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
- **R4a exception (PL decision P6, 2026-12-07):** `config/hosted-firebase.json` names the one approved hosted project, `penningtonlabs-baileyscart`. The guard then also allows that project ID in `backend/.firebaserc` only, and one API key equal to the config's `apiKey`, only in the release `HostedEnvironment.kt` (null in R4a, so still no key at all). Neither may appear in a debug source set, and `backend/functions/src/hostedProject.ts` must name the same project. Everything else above still fails.

## Hosted Firebase (BC-PLAY-READY-01 R4)

Gate C is CLOSED: nothing is created, billed or deployed yet. `docs/R4_HOSTED_RUNBOOK.md` holds the prepared procedures: which signing fingerprint goes where, cost controls, the console steps, deployment and its verification, App Check monitoring versus enforcement, first-deployment containment, account deletion requests without the app, and the physical-phone storage tests.

- `node scripts/check-hosting.mjs` (FORGE, template mode) checks the Hosting site in `backend/hosting/public`; `--deploy` additionally refuses placeholders, a missing domain or a missing `assetlinks.json`.
- `node scripts/make-assetlinks.mjs` writes `assetlinks.json` with the Play app-signing fingerprint only, once it is recorded in `config/signing-fingerprints.json`.
- `node scripts/ops/account-status.mjs` (WP-D) inspects an account read-only before an operator deletion and verifies its completion afterwards; `node scripts/ops/delete-account.mjs` runs the operator account deletion bound to that inspection (requests received through the public deletion page). Procedure: `docs/R4_HOSTED_RUNBOOK.md` section 9.

## Known local-environment issue

TLS-inspecting antivirus software can make Gradle fail with `Plugin ... was not found` while dependency downloads work in a browser or curl. The JDK doesn't trust the antivirus root certificate. On Windows, a local-only workaround is to set an environment variable rather than committing anything:

```sh
export JAVA_TOOL_OPTIONS="-Djavax.net.ssl.trustStoreType=Windows-ROOT"
```

Dependency integrity is still enforced by `verification-metadata.xml` checksums, whatever the transport.
