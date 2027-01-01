# Bailey's Cart R4: hosted Firebase runbook

BC-PLAY-READY-01 R4. Prepared in R4a (2026-12-07) under the PL decisions P1 to P11. **Every hosted action needs separate Project Lead authorization.** As of register v1.53, Gate C covers provisioning only. Already in place: the project and billing (console steps 1 to 8), the Hosting domain (step 9), the authentication settings, the two secrets, the WP-D operator accounts and the restricted storage root (checklist steps 4 to 7), and the Firestore rules and indexes (checklist step 9, deployed 2027-01-01 from `develop@20f1561`). Deploying functions or Hosting, creating real accounts and uploading to Play each still need separate authorization.

## 1. What R4a delivers, and what R4b adds

| Item | R4a (this PR) | R4b (after Gate C opens and the project exists) |
|---|---|---|
| Project identity | `config/hosted-firebase.json` and `backend/functions/src/hostedProject.ts` name `penningtonlabs-baileyscart`, `us-central1` | Change both together only if Firebase refuses the ID (P1 "subject to availability") |
| Android client config | Release still fails closed (`HostedEnvironment.config = null`) | Set project ID, Android app ID, API key and region in `HostedEnvironment.kt`, and the same `apiKey` and `androidAppId` in `config/hosted-firebase.json` |
| `.firebaserc` | none | `backend/.firebaserc` naming the approved project only |
| gitleaks | unchanged, no allowlist | One allowlist entry for exactly the approved key value in exactly `HostedEnvironment.kt` (rule `gcp-api-key`) |
| Functions | region, instance caps, two schedules, NOT_OFFERED billing provider, deletion leases | deploy |
| Hosting | pages with `{{CONTACT_EMAIL}}` and `{{EFFECTIVE_DATE}}` placeholders | PL-approved values, domain, `assetlinks.json` |
| App Links | link parsing exists; release `inviteLinkBase = null` | Release `inviteLinkBase` and an `autoVerify` intent filter for the approved domain |
| Version | versionCode 2, versionName 0.2.0 | signed bundle, then Play upload (separate approval) |

## 2. Signing certificates: which fingerprint goes where (PL requirement 1)

Three certificates exist. Only their public fingerprints are ever recorded (`config/signing-fingerprints.json`). **Correction (PL, 2026-12-08):** the Google Cloud API key's Android restriction takes the **SHA-1**; Firebase App Check and App Links take the **SHA-256**. Both come from the **Play app-signing** certificate, never the upload certificate.

| Certificate | Signs | Fingerprint source | Used for |
|---|---|---|---|
| **Upload key** (PL-held, `baileyscart-upload.jks`) | Only the bundle we upload to Play | Recorded 2026-12-07: `D8:8E:3E:2E:…:85:94` | Play accepts our uploads. Nothing in Firebase or App Links. |
| **Play app-signing key** (Google-held) | Every APK Google Play installs on a phone | Play Console > Test and release > App integrity > App signing key certificate: **SHA-1** and **SHA-256** | **SHA-1:** (a) the API key's Android-app restriction. **SHA-256:** (b) the Firebase Android app's fingerprint (App Check Play Integrity), (c) `assetlinks.json` |
| **Debug key** (Android SDK) | Local debug builds | not recorded | Nothing hosted. Debug builds use the emulators only. |

- **API key restriction:** Android apps `com.penningtonlabs.baileyscart` + the app-signing **SHA-1** fingerprint (Google Cloud accepts only SHA-1 here). The upload fingerprint is not added: under the strict App Check policy (P5), an upload-signed sideloaded build cannot obtain App Check tokens anyway, so allowing it on the key would widen the key without enabling anything.
- **App Check:** register the app-signing **SHA-256** fingerprint on the Firebase Android app. Play Integrity's app recognition is tied to Play distribution, not to a fingerprint we choose.
- **App Links:** `scripts/make-assetlinks.mjs` writes exactly the app-signing **SHA-256** fingerprint and refuses the upload key (NC-173).
- The three Play app-signing certificates (role, file, algorithm, SHA-256, SHA-1) are recorded in `config/signing-fingerprints.json` (schema 2, R4b). They are public. `scripts/make-assetlinks.mjs` writes `assetlinks.json` from them and refuses an incomplete or wrong set.

### 2a. Quantum-ready hybrid app signing (Play Console, discovered 2026-12-08)

Play Console now shows Bailey's Cart on **quantum-ready (hybrid) app signing** (App integrity > Protected with Play > Play Store protection > Manage Play app signing). New apps are enrolled automatically. **Google holds three app-signing keys, and which one a device sees depends on its Android version:**

| Key (as labelled in Play Console) | Algorithm | Devices that verify with it |
|---|---|---|
| Current classical signing key | RSA 4096 | Android 17+ (hybrid, APK Signature Scheme v3.2, together with the PQC key); Android 13–16 enforce the "latest classical key" (v3.1) |
| Post-quantum cryptography key | ML-DSA-65 | Android 17+ (v3.2) |
| Previous app-signing key (downloaded as `deployment_cert.der`; "legacy deployment") | RSA 4096 | older devices and legacy features. Google's page notes that older versions recognize "the legacy key" for some features. |

Google's instruction: "copy the fingerprints for three keys and register each of them with your API providers", and update `assetlinks.json` "with these fingerprints". Bailey's Cart supports Android 8.0+ (minSdk 26), so one release is verified with different keys on different phones. **Every consumer therefore gets the full set of three Play app-signing fingerprints. The upload certificate (`D8:8E…85:94`) is never registered anywhere.** Registering all three doesn't weaken security: they are all Google-held keys for this app; nothing else is added.

| Consumer | What to register |
|---|---|
| Firebase Android app (App Check, Play Integrity) | the **SHA-256** of all three |
| Google Cloud API key, Android restriction | the package name + **SHA-1** of each of the three (three entries) |
| `assetlinks.json` (App Links) | the **SHA-256** of all three, exactly that set (`make-assetlinks.mjs` is extended in R4b to an exact-set check that still refuses the upload key) |
| `config/signing-fingerprints.json` | each key's role, algorithm, SHA-256 and SHA-1 |
| PL-PP-WP03-61 | the Play-delivered APK's signers (`apksigner verify --print-certs`; v3.2 needs a current apksigner) must all be in the registered set, and none may be the upload key |

Release isolation is unaffected: it checks our unsigned build, not Play's signatures. APK Signature Scheme v4 is not used by hybrid-signed apps (Google: hybrid "is not compatible with v4 signing"); the project does not rely on v4. **No signing-key change is authorized:** don't use "Change key" or "Upgrade key".

## 3. Cost controls (P3)

The PL approved a **$10/month budget with alerts at 50%, 90% and 100%**. Blaze was activated on 2026-12-08 (register v1.26, BC-R4b-GATE-C).

**Free-trial credits and the budget (2026-12-08):** the billing account has the Google Cloud free trial ($300, 90 days). By default a budget counts spend **after** credits, so it stays at $0 and **no alert fires while credits last**. In the budget's settings, untick **Credits** (and promotions), so the 50/90/100% alerts track gross usage. That's also what the R4 consumption measurement needs (cost per active family must not be hidden by credits).

**Service-level spend cap on Cloud Run functions (PL-added, 2026-12-08, $5/month; its exact mechanism is pending PL verification and is not verified by CODI):** if it stops or throttles functions when reached, then until the next period or a manual reset:
- every callable fails: the app can't sync, create or join families, add items, leave, remove or **delete an account in-app**;
- **both scheduled jobs stop**: account cleanup, family purges and recovery deadlines stall, so the 24-hour target is missed. The durable records survive, and the jobs resume where they stopped once functions run again; the overdue report flags the backlog on its first run;
- the operator deletion path still works (it runs from the PL's machine through the Admin SDK, not through Cloud Run), so deletion requests can still be honoured;
- data is not lost: Firestore and Auth are unaffected; phones keep their encrypted copies and queue edits offline.

**Operational rule:** treat reaching the cap as an incident. Check the cause (abuse, a loop or real growth), then raise or reset the cap deliberately; don't wait for the month to roll over, because deletion obligations are time-bound. The $10 budget's 50% alert ($5) arrives at about the same point. Record the cap's exact type, amount and behaviour in `C:\devc-r4b-evidence\console\` once verified.

**Google budgets alert; they do not cap spending.** What R4a puts in place, and what exists per service (verify each in the console at activation; quotas and prices change):

| Control | Status | Effect |
|---|---|---|
| Function instance caps | R4a code: 10 per callable, 1 per scheduled function | Bounds compute cost of a fault or an abusive client |
| Scheduled functions | 2 jobs (deletion every 15 min, lifecycle hourly) | Within the free Cloud Scheduler allowance of 3 jobs per billing account |
| App Check enforced on every callable | R1a code | Requests not from the genuine Play-installed app are rejected before any work |
| Play Integrity API quota | Google default (standard requests per day) | Hard ceiling on token issuance |
| API quotas | Cloud console > IAM & Admin > Quotas: Identity Toolkit and Cloud Firestore API per-minute quotas can be lowered | Rate cap that acts as a spend cap |
| Artifact Registry cleanup | Accept the cleanup policy `firebase deploy` offers (`firebase functions:artifacts:setpolicy`) | Old function images do not accumulate storage cost |
| Automatic billing shutdown | **Not recommended now.** Budget > Pub/Sub > function that disables billing is possible, but disabling billing stops every service and can lose resources. | Option for later |

Expected bill at two phones: $0 to $2 a month.

## 4. Gate C console steps (PL, after authorization)

1. Create project `penningtonlabs-baileyscart` (if refused, stop: R4b changes the ID under PL approval). Do not enable Google Analytics.
2. Upgrade to Blaze on the approved billing account. Create the budget: $10/month, alerts 50/90/100%.
3. Firestore: create the default database, **Native mode, location `us-central1`** (permanent).
4. Authentication: enable Email/Password only. Turn on email enumeration protection. Set the email templates' app name to "Bailey's Cart". **Mandatory: Settings > User actions: "Enable delete" OFF and "Enable create (sign-up)" OFF.** The PL's 2026-12-08 setting had sign-up ON. WP-A replaced it: accounts are created only by the server (`account.register`, and `children.redeem` for a consent-bound child), so direct client sign-up would bypass the age screen (WP-A specification r13 §3.5; TB-1). Sign-up was turned OFF on 2026-12-31 (register v1.52, HOSTED-S4). Direct client deletion would bypass `account.delete`: no revocation, an owned family left unclosed, no durable deletion record, no cleanup. The app never deletes Auth users itself; the backend uses the Admin SDK, which this setting does not affect. Verify with the Identity Toolkit admin config (`GET https://identitytoolkit.googleapis.com/admin/v2/projects/penningtonlabs-baileyscart/config`, as the PL): expect `client.permissions.disabledUserSignup: true`, `client.permissions.disabledUserDeletion: true` and `emailPrivacyConfig.enableImprovedEmailPrivacy: true`. Record the response in the evidence, with the API key value redacted.
5. Project settings > Add app > Android, package `com.penningtonlabs.baileyscart`; add the **Play app-signing** SHA-256. Do **not** download `google-services.json` into any worktree (the guard fails on it); read the app ID and API key from the console instead.
6. App Check > Apps > Android: Play Integrity provider. Set the strict policy (P5): app recognized by Play, device integrity required. **As configured (2026-12-08):** PLAY_RECOGNIZED + **LICENSED** + device integrity, token TTL 1 hour, no debug tokens. LICENSED is stricter than P5: only installs acquired through Play pass, so testers must install from the Play testing link. Play Integrity quota is 10,000 standard requests a day. If linking fails with "project not found", the Play Console account needs a role on the Cloud project. On 2026-12-08 it was given Owner; review it after provisioning (keep one break-glass Owner, 2-step verification on both).
7. Play Console > App integrity > Play Integrity API: link the Google Cloud project.
8. Google Cloud console > APIs & Services > Credentials > the API key named **"Android key (auto created by Firebase)"**, the key Firebase creates when the Android app is registered and the one the app is configured with. Don't touch other keys such as a "Browser key (auto created by Firebase)"; don't delete any key: application restriction Android apps (package + **app-signing SHA-1**); API restrictions to the APIs the app uses (Identity Toolkit, Token Service, Cloud Firestore, Firebase App Check). Record the restriction in the evidence.
9. Hosting > Add custom domain: `baileyscart.com` (PL P7, 2026-12-08; canonical product domain). Add the DNS records Firebase shows at the domain registrar and wait for verification and the certificate. **Do not deploy Hosting**: deployment stays blocked until the public-page values are approved.
10. Give CODI only the public values: project ID, Android app ID, API key, app-signing SHA-256 and SHA-1. Never service-account keys.

## 5. Deploy (PL runs it, logged in as themself)

From a clean checkout of the merged commit approved for deployment:

**Before the first functions deployment (register v1.52, HOSTED-S5):**
- The secrets `ELIG_HMAC_K1` and `CHILD_EMAIL_HMAC_K1` must exist, or the deployment fails (`index.ts` declares both). Each is a separate Secret Manager secret with one version of at least 32 random bytes, base64-encoded, and two different values. Create them directly in Secret Manager (console or `gcloud`), **without** the `firebase-managed` label. Never use `firebase functions:secrets:set` or `functions:secrets:prune`: they destroy unreferenced versions of labelled secrets. Both were created on 2026-12-31.
- **Runtime identity (CM-WPA-RUNTIME-01, register v1.53):** every function runs as `bc-functions-runtime@penningtonlabs-baileyscart.iam.gserviceaccount.com` (`hostedProject.ts`, set once in `setGlobalOptions`). It is not the Compute Engine default account, the Firebase Admin SDK account or a WP-D operator account. Create it before the first functions deployment:
  - keyless, with no Service Account Token Creator and no Service Account User on any account;
  - Cloud Datastore User on the project;
  - Firebase Authentication users get, create, update and delete, through Firebase Authentication Admin or a custom role with exactly `firebaseauth.users.get`, `.create`, `.update` and `.delete`;
  - Secret Manager Secret Accessor on `ELIG_HMAC_K1` and `CHILD_EMAIL_HMAC_K1` only, each granted on the secret itself;
  - record it in the readiness attestation.
- The PL, as deployer, needs `iam.serviceAccounts.actAs` on the runtime identity (held through Owner). Cloud Scheduler calls the two scheduled functions as the runtime identity; after the deployment, verify that it holds Cloud Run Invoker on those two services only.
- **Build identity (separate):** after the APIs are enabled, verify which account Cloud Build uses and what roles it holds. Enabling the Compute Engine API creates its default account, and a project without an organization grants it Editor. It must not keep Editor while HOSTED-S6-EXCL is open. Do not assume its privileges: verify them at provisioning.
- If a backend is already deployed, follow the ordered sequence in `docs/specs/RET-S7_DEPLOYMENT_SEQUENCE.md` instead of a single functions deployment.

```bash
cd backend/functions && npm ci && npm run build && cd ..
node ../scripts/check-hosting.mjs ..          # template mode: the site is safe and complete
bash ../scripts/check-no-real-firebase.sh ..
npx --prefix functions firebase deploy --project penningtonlabs-baileyscart --only firestore:rules,firestore:indexes
npx --prefix functions firebase deploy --project penningtonlabs-baileyscart --only functions
node ../scripts/check-hosting.mjs --deploy ..   # Hosting only: fails until the legal pages' placeholders are approved
npx --prefix functions firebase deploy --project penningtonlabs-baileyscart --only hosting
```

Order: rules and indexes first (deny-by-default), then functions, then hosting. In Windows PowerShell, quote the target list (`--only "firestore:rules,firestore:indexes"`), use `npm.cmd` and `npx.cmd`, and never pass `--force`. Rules and indexes were deployed on 2027-01-01 (checklist step 9, register v1.53). The app (versionCode 2) is uploaded only after the deployment is verified (section 6).

After any deployment, rollback, IAM change or index change: **invalidate the WP-D readiness attestation** (section 9.6) before the next deletion request is verified.

## 6. Verify the deployment (PL-PP-WP03-63)

- `firebase functions:list --project penningtonlabs-baileyscart`: exactly the 38 callables and 2 scheduled functions (as of develop@e8ddf49; `r4aHosted.test.ts` pins the count), all `us-central1`, Node 22, each running as `bc-functions-runtime` (check the service account of every function and Cloud Run service).
- Cloud Scheduler: two jobs, UTC, "every 15 minutes" and "every 60 minutes", retry count 0.
- Firestore rules in the console equal `backend/firestore.rules` at the deployed commit (compare SHA-256 of the text).
- A callable request without an App Check token is rejected (`curl` with an ID token only: HTTP 401).
- `https://<domain>/.well-known/assetlinks.json` is served as `application/json` and validates.
- `https://<domain>/join#ABCD…`: Cloud Logging / Hosting logs show `/join` with no fragment.
- **Functions deployment packaging (outstanding R4b requirement, PL 2026-12-08).** BC-SEC-NPM-REM02 replaced `re2` with a development-only stub (`backend/functions/stubs/re2`, linked as a `file:` dev dependency) and pinned `tar` 8.1.5. Locally, a production-only install of a copy of the deploy upload (`NODE_ENV=production npm ci`) gave the same 207 packages as before, with or without `stubs/`, but the real Cloud Functions build has never run. On the first deployment, confirm in the Cloud Build log that the dependency install succeeds, that no `devDependencies` (`re2`, `tar`, `firebase-tools`) are installed, and that every function starts (`firebase functions:list` and one callable request). A failure here is contained per section 8; it does not affect the app, which still fails closed.
- **Security headers (outstanding R4b requirement, PL 2026-12-08).** The local Hosting emulator returned none of the configured headers, both with the R4a site alone and with BC-SEC-NPM-REM02, so they are NOT verified anywhere yet. On the hosted domain, `curl -sI` each of `/`, `/privacy`, `/delete-account`, `/join`, `/join.js` and `/.well-known/assetlinks.json` must show `Content-Security-Policy` exactly as in `backend/firebase.json`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `Permissions-Policy` and `Strict-Transport-Security`; `assetlinks.json` must also show `Content-Type: application/json`. Any missing header blocks PL-PP-WP03-65 and sharing invite links.

## 7. App Check: monitoring is not enforcement (PL requirement 5)

| Surface | Mode | Acceptance |
|---|---|---|
| Callables (all 38) | **Enforced in code from the first deployment** (`enforceAppCheck: true` outside the demo emulator) | Request without a token rejected (section 6) |
| Firestore (direct list reads) | Start in **monitoring**: console metrics only, unverified requests still allowed. **Temporary.** | Enforce after both phones show only verified requests; acceptance = a read without a valid token fails |
| Authentication | Same staging as Firestore, if App Check enforcement is available for the project's Auth configuration | As Firestore |

Monitoring results are never reported as enforcement. PL-PP-WP03-66 passes only with Firestore enforcement ON.

## 8. Containment for the first deployment (PL requirement 4)

There is no previous known-good hosted release, so "rollback" means containment plus a forward fix. Use the least drastic step that stops the problem:

1. **Stop new installs and updates:** Play Console, internal track: halt the release or remove testers.
2. **Stop new accounts:** Authentication > Settings > User actions: disable sign-up.
3. **Stop all client reads:** `firebase deploy --config firebase.lockdown.json --only firestore:rules --project penningtonlabs-baileyscart` (deny-all; `backend/firestore.lockdown.rules`).
4. **Stop all callables and jobs:** `firebase functions:delete <names> --region us-central1 --project penningtonlabs-baileyscart --force`. The app then shows errors; local data stays encrypted on the phones.
5. **Take the site down:** `firebase hosting:disable --project penningtonlabs-baileyscart`. Invite links fall back to manual codes.
6. **Last resort:** disable billing on the project. This stops everything and can lose resources.

Restore by redeploying the fixed, merged commit (section 5). The data is test data only; there are no backups (Firestore point-in-time recovery is not enabled).

## 9. Account deletion requests without the app (PL requirement 2; WP-D)

The public page `/delete-account` tells people to email the PL-approved contact address from their account's address. The PL is the only operator (D-DEL-1). Applicable legal deadlines are binding; track them from the legally applicable trigger.

**WP-D operational readiness is required before external beta admission** (CM-WPD-PL-OPS-02). Until it is established, a request receives only acknowledgement, processing-update or legally reviewed delay messages: **there is no interim final confirmation** (Alternative B).

### 9.1 Messages: only three kinds

| Kind | When | Never says |
|---|---|---|
| Acknowledgement | on receipt | that an account exists, progress, or completion |
| Processing update | after the deletion ran, or a legally reviewed delay notice | that the deletion is complete |
| **Final confirmation** | **only when `account-status verify` returned exit 0 with `classification: COMPLETE`** | anything about the "not verified" categories other than "retained or handled under policy" |

A `delete-account` result, a missing Auth account or a missing deletion record is **never** enough for a final confirmation.

### 9.2 Before the first case (separately authorized; hosted obligations O-1 to O-7)

- The read-only service account (`WPD_READONLY_SA`) and the destructive service account (`WPD_DESTRUCTIVE_SA`) exist and are verified. Use them by impersonation only; a key file, your own credentials or Owner credentials are refused.
  - Provisioned 2026-12-31 (register v1.52, HOSTED-S6): `wpd-readonly@penningtonlabs-baileyscart.iam.gserviceaccount.com` (Cloud Datastore Viewer, Firebase Authentication Viewer) and `wpd-destructive@penningtonlabs-baileyscart.iam.gserviceaccount.com` (Cloud Datastore User, Firebase Authentication Admin). Both are keyless, and Service Account Token Creator is granted to the PL on each account only. Impersonation needs the IAM Service Account Credentials API (enabled).
  - **Still open:** the identity checks under impersonation (O-1, O-7), and impersonation exclusivity. The Firebase Admin SDK account has a project-wide Token Creator binding that Firebase created, so it can also mint tokens for both accounts (HOSTED-S6-EXCL).
- The restricted storage root `C:\PenningtonLabs-Restricted\BaileysCart\PrivacyOperations\` exists, is EFS-encrypted, and grants only you and SYSTEM. It is outside any repository and any sync or backup folder.
  - Created 2026-12-31 (register v1.52, HOSTED-S7): owner the PL's Windows user, inheritance disabled, Full control for the PL and SYSTEM only, EFS with no recovery agent. The EFS key is backed up offline. The tools' own ACL and EFS checks against it are still to run (O-2, OBS-WPD-4).
- Both collection-group indexes are READY (DS-1). The historical remediation finished with a closing dry-run reporting `"clean": true` (DS-3).
- Run the tools from a clean checkout of **exactly the deployed commit**, with `cd backend/functions && npm ci && npm run build`.
- Record the readiness attestation `readiness.bc-wpd.json` in the restricted root (section 9.6).

### 9.3 Procedure

1. **Receive and log.** Record the date, the reference and the legal trigger. Send the **acknowledgement**.
2. **Verify control.** Reply **to the sender's address** with a fresh challenge. Do nothing until they confirm from that same address. Never act on an address quoted in a message body.
3. **Inspect** (read-only; the email is prompted and never typed on the command line):

   ```bash
   node scripts/ops/account-status.mjs inspect --project penningtonlabs-baileyscart --out "C:\PenningtonLabs-Restricted\BaileysCart\PrivacyOperations"
   ```

   It prints the role, memberships and owned-family summary, and the name of the new correlation file. For an owner, confirm with the requester that deleting the account closes the family for every member. Exit 3 means no account uses that address. Exit 2 `SUBJECT_BUSY` means another open request exists for this account.
4. **Delete**, bound to that inspection, within 4 hours of it (the email is prompted twice):

   ```bash
   node scripts/ops/delete-account.mjs --project penningtonlabs-baileyscart --correlation "C:\PenningtonLabs-Restricted\BaileysCart\PrivacyOperations\<correlation file>"
   ```

   Record the outcome, the hashed record ID and `remoteWrites` in the deletion log. Send a **processing update**.
5. **Verify**, as often as needed, until `COMPLETE` or an escalation:

   ```bash
   node scripts/ops/account-status.mjs verify --project penningtonlabs-baileyscart --correlation "C:\PenningtonLabs-Restricted\BaileysCart\PrivacyOperations\<correlation file>"
   ```

6. **Confirm** only on verify exit 0 with `COMPLETE`. Send the **final confirmation**. Record the date.
7. **Close.** Delete the correlation file and its `.subject.lock` file. Delete the mail thread from both mailboxes 30 days after resolution. The deletion log's retention (D-DEL-4) is not yet decided: keep it minimal and restricted.

### 9.4 Results and escalation

| Tool | Exit | Meaning | Action |
|---|---|---|---|
| delete-account | 0 | Executed (`REVOKED`), or a pre-existing deletion observed | Verify |
| delete-account | 2 `SCOPE_CHANGED` | The account or its families changed since the inspection; **nothing was written** | Delete the old correlation file and lock, inspect again, and reconfirm with the requester |
| delete-account | 2 (other) | Refused before any write: stale, already executed, wrong account, identity, storage | Follow the code; never retry the same file |
| delete-account | 8 | Deletion ran; the local receipt was not saved | Verify within 2 hours |
| delete-account | 9 | Deletion committed; a later step failed | Verify; do not run delete again |
| delete-account | 10 | Whether anything was written is **unknown** | Do not retry. Verify, then escalate to CODI diagnosis |
| verify | 4 | Purge pending (normal for an owner, within 24 hours) | Verify again later |
| verify | 5 | Incomplete (reasons listed per check) | Verify again; escalate if it persists or the reason is not timing |
| verify | 6 | Failed review | Escalate to CODI diagnosis |
| verify | 1 or 7 | Error or unsupported | Escalate; never confirm |

### 9.5 Rules

- No historical remediation (`scrub-reverse-edges`) while any deletion request is open: it can make a bound delete refuse with `SCOPE_CHANGED`.
- Representative, guardian and estate requests are not processed until legal review defines the process.
- Requests to delete someone else's account or a whole family are refused.

### 9.6 Readiness attestation (hosted)

`readiness.bc-wpd.json` (format version 2) records, as of a date, that obligations O-1 to O-7 were recorded for the deployed commit and its indexes. It is a historical record, never a live check. It lasts at most 30 days (2,592,000 seconds). **Invalidate it immediately** (delete it, or rename it to `readiness.bc-wpd.superseded-<date>.json`) after any deployment, rollback, IAM change, index change, Firestore configuration change, or change to the restricted storage's permissions or encryption. Write a new one, with `supersedes` set, only after re-recording the affected obligations. Without a valid attestation, verify never returns `COMPLETE`.

## 10. Scheduled jobs: evidence (PL requirement 3, PL-PP-WP03-64)

Each run logs one line `scheduled-work` with counts only (`job`, `account_<OUTCOME>`, `purge_<OUTCOME>`, `recovery_<OUTCOME>`, `overduePurgeJobs`, `overdueAccountDeletions`, `durationMs`). Logs Explorer query:

```text
resource.type="cloud_run_revision" jsonPayload.message="scheduled-work"
```

Measured, not assumed: the 24-hour cleanup target is met when `overduePurgeJobs` and `overdueAccountDeletions` stay 0, and the time from a deletion request to its purge is read from the purge job's `completedAt` minus the family's `deletionPendingAt`.

## 11. Physical-phone storage tests (P11, PL-PP-WP03-67)

No network or hosted project is needed. Per phone:

1. Enable developer options and USB debugging; connect; `adb devices`.
2. `cd android && ./gradlew --offline :core:storage:connectedDebugAndroidTest`
3. Collect the `KEYSTORE securityLevel=…` evidence line (EncryptionIsolationTest): pass = `TRUSTED_ENVIRONMENT` or `STRONGBOX`. `SOFTWARE` is a finding, not a pass.
4. DUR-4 (power loss during writes): there is no on-device harness for this yet; the existing DurabilityTest covers process death, not power loss. When the phones are available, CODI adds a debug-only write loop with a commit counter, the PL forces a power-off (hold the power button) during writes, and the recovery check after restart compares the database with the last acknowledged commit. A forced power-off is not a true battery pull; that limit is recorded with the result.
5. Remove the test app afterwards (`adb uninstall` of the test packages).

## 12. Child account operations (WP-A Slice 5; legally dependent, all OFF)

Three operator tools follow the section 9 rules: the PL is the only operator, `npm run build` comes first, and hosted runs use the impersonated WP-D service accounts (`WPD_READONLY_SA`, `WPD_DESTRUCTIVE_SA`). A person's own credentials, Owner credentials and key files are refused. Everything is kept under the restricted root `C:\PenningtonLabs-Restricted\BaileysCart\PrivacyOperations\`, emails are prompted and never printed, and output is a code plus opaque references only.

**None of the three is usable in production today.** Each refuses until its legal determination and a separate PL authorization: T-1 needs an enabled consent method (L-1, L-3, L-6), T-2 needs `PARENTAL_EXPORT_SUPPORT_ENABLED` (L-10), and T-3 needs `ADULTHOOD_SELF_RELEASE_ENABLED` (L-11).

### 12.1 Evidence first

Store the evidence before running a tool, in the restricted root as `<reference>.bc-evidence`:
- T-1: the signed consent form.
- T-2: the guardian's message quoting their request reference, received from the account's own email address.
- T-3: your own adulthood verification record.

The reference is 8 to 64 characters from A-Z, a-z, 0-9, `_` and `-`, and must name nobody. Only the reference reaches Firestore. A self-declared date of birth, or a waiting period that has passed, is **never** verification of adulthood. A reference is a label, never a credential: no reference authorizes anything on its own.

### 12.2 The tools

| Tool | Command | Identity | Result |
|---|---|---|---|
| T-1 record consent | `node scripts/ops/record-consent.mjs --project <id> --consent <consent ref> --method <method> --evidence <ref>`; `... reconcile --project <id> --operation <journal file>` | destructive (Firestore only); read-only (reconcile) | `GRANTED`, `ALREADY_GRANTED`, `EXPIRED`, `NOT_PENDING`, `METHOD_MISMATCH`, `NO_CONSENT`; operation journal |
| T-2 support export | `node scripts/ops/child-export.mjs --project <id> --request <request ref> --evidence <ref> --out <restricted root>` (guardian email, then child email) | read-only | `EXPORTED` and a protected `<uuid>.bc-child-export.json`: exactly what `children.export` returns. Refused unless the request below is valid: `REQUEST_NOT_FOUND`, `REQUEST_EXPIRED`, `REQUEST_MISMATCH`, `REQUEST_ALREADY_FULFILLED`, `NOT_GUARDIAN_OF_CHILD`, `GUARDIAN_NOT_VERIFIED` |
| T-3 adulthood support | `node scripts/ops/adulthood-support.mjs list --project <id>`; `... resolve --project <id> --decision RELEASE\|DECLINE --evidence <ref>` (account email twice); `... reconcile --project <id> --operation <journal file>` | read-only (list, reconcile), destructive (resolve) | `LISTED` with hashed references; `RELEASED` (basis `SUPPORT_REVIEWED`, evidence reference recorded), `DECLINED`, `NOT_IN_REVIEW`; operation journal |

**T-2 request (CM-S5-02).** The guardian makes the request in the app (`children.requestSupportExport`). The request needs:
- the guardian's verified email and a sign-in within the last 5 minutes (control of the account);
- current guardianship of that one child (authority).

It returns a request reference, valid for 72 hours, and a new request replaces the previous one. The guardian sends the reference from the account's email address, and you store that message as the evidence. The tool then checks, and refuses if any check fails:
- the request on the guardian's account, unexpired and naming this child;
- guardian authority, again, in the export transaction.

Each request is answered once (`<request ref>.bc-export-request.lock`). Delivering the file to the guardian is a separate step that depends on L-10.

The request names the child account (CM-S5-04). Deleting the child removes it from the guardian's account, and deleting the guardian removes it with the guardian's account. Either way the tool then refuses with `REQUEST_NOT_FOUND`. WP-D verify checks for a leftover request in V5r.

**Operation journal (CM-S5-01).** T-1 and T-3 write the journal before they change anything: `<uuid>.bc-childops.json` (the intent) and the subject lock `<subject>.childops.lock`. The Firestore write carries the journal id. The tool then reads the record back and appends the resolution, and `remoteWrites` reads:
- `OCCURRED` only when the readback shows this operation's own id;
- `NONE` when the outcome changed nothing;
- `NOT_OBSERVED` when the readback does not show the write.

The journal is resolved, and the lock released, only when the outcome is certain: `OCCURRED` or `NONE` (CM-S5-03). A run that ends `ERROR` or `READBACK_MISMATCH` (exit 3, `reconcile: REQUIRED`) records what it saw and keeps the lock. So do exit 8 (`RESOLUTION_NOT_PERSISTED`) and an interrupted run. Further runs on that subject are refused with `SUBJECT_BUSY` until `reconcile` settles it.

`reconcile` reads Firestore and adds to the journal; it changes nothing else:
- it resolves `OCCURRED` when the readback shows this operation's id;
- it resolves `NONE` (`NOT_APPLIED`) only when, at least one hour after the intent, the record is still in the state the write needed (a T-1 consent still `PENDING_VERIFICATION`; a T-3 account still a teen in `SUPPORT_REVIEW`) without this operation's id;
- otherwise it answers `UNRESOLVED` with reason `NOT_SETTLED` (run it again after the hour) or `SUBJECT_CHANGED` (escalate to the Project Lead), and the lock stays.

A resolved journal is never rewritten: a later reconcile adds an observation. Never delete a journal or a lock by hand.

### 12.3 Retention cursors (MR-RT-1)

When a child retention category is enabled (separately authorized), it reads one page per hourly tick after its cursor in `childRetentionCursors/{category}`. A cursor can name an account. Account deletion moves it to the preceding document, and `account-status verify` checks it (V5q).
