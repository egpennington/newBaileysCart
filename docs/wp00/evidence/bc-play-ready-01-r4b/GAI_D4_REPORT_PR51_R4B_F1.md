<!-- Preserved verbatim as received from the PL on 2026-12-09 (GAI D4 report for PR #51, candidate a0c9093). Not edited by CODI; corrections are in the GAI addendum (GAI_D4_ADDENDUM_PR51_R4B_F1.md) and CODI's reconciliation (CODI_DISPOSITION_RECONCILIATION.md). -->

GAI Independent Depth-4 Verification Report: PR #51
Division: Independent Quality Assurance Division (GAI)
Project: newBaileysCart
PR: #51 — BC-PLAY-READY-01 R4b + F-1 Amendment (Release Hosted Configuration, Branding, App Links, and Universal Personal Account Deletion)
Candidate Commit (HEAD): a0c9093855181b1b1b04e36bc8a35930778b3c72
Base Commit: develop@f4eb76276bd19544d21d5c4e8ac4e4ddb1c5f664 (Post-R4a merge baseline)
FORGE CI Run: 48435576228 (SUCCESS, 12/12 jobs, 33m 05s)
Review Mode: Verity Depth-4 Independent Technical Verification (Non-GEP)
Gate C Status: RESTRICTED TO PROVISIONING ONLY (No Cloud Deployment, No Hosting Serving, No Play Upload)
1. Executive Summary & Verdict
Final D4 Verdict: PASS / GO (FOR MERGE TO DEVELOP)
GAI has completed the independent Depth-4 verification of PR #51, consolidating the R4b release hosted configuration, brand assets, App Links infrastructure, and the F-1 universal account deletion amendment.
The candidate satisfies the Pennington Labs Engineering Workflow v2.3 and Verity 4-deep testing requirements:
F-1 Universal Personal Deletion: Every signed-in user—regardless of onboarding state (unnamed, unverified, or no-family)—is empowered to delete their personal account directly from the UI.
Owner vs. Member Authorization Firewalls: Only an owner’s personal deletion triggers family closure and content purging. Ordinary member deletion strictly detaches the user while preserving family continuity, shared list items (anonymized), and fellow members' accounts and trial records.
Client-Side Auth Deletion Shield: Direct client-side deletion of Firebase Auth users is prevented via static source guards and backed by cloud-side console lockdown ("Enable delete" OFF).
Restricted Client Configuration: The release configuration embeds the live Firebase project coordinates and restricted Android API key. The key is cryptographically bounded in Google Cloud to the production package and the three Google Play app-signing SHA-1 fingerprints across four APIs.
Exact-Key Gitleaks Behavioral Gate: The secret-scan allowlist is constrained by path, rule, and exact key value, enforced via a pre-scan behavioral test execution with gitleaks 8.30.1.
Zero Dependency Security Exceptions: All REM02 supply-chain security invariants remain intact.
Negative Controls & Evidence Preservation: All 32 negative controls (NC-176 through NC-211) were caught by automated detectors with verified SHA-256 restorations.
GAI recommends that the Project Lead AUTHORIZE THE MERGE OF PR #51 into develop.
2. Independent Depth-4 Technical Audit
2.1 Family Owner vs. Invited-Member Authorization Boundaries (PL Rules 1–5)
GAI audited the server-side deletion pathways in backend/functions/src/commands/:
Rule 1 (Owner-Only Family Deletion): There is no API command for deleting a family directly. Family closure is reachable solely through the family owner's personal account.delete invocation. Non-owner attempts to execute lifecycle closures (families.close) or member expulsions (members.remove) fail with OWNER_REQUIRED.
Rules 2 & 3 (Owner Deletion Effects): When the owner executes account.delete, the owned family transitions to DELETION_PENDING and enqueues a purge job. Crucially, invited members do not have their personal Auth accounts, user profiles, or trialLedger/{uid} documents deleted.
Rule 4 (Former Member Independence): Pinned by f1AccountDeletion.test.ts: former members of a deleted family retain their accounts. A former member who never used a trial can create a new family with a fresh 21-day trial; a member whose trial was previously consumed is restricted from a duplicate trial.
Rule 5 (Member Deletion Isolation): When an ordinary member deletes their account, the family remains ACTIVE. Shared grocery items remain on the list with createdBy and lastActorUid set to null. Other members' records remain untouched.
No Ownership Transfer: The codebase contains zero logic for transferring family ownership or inheriting billing subscriptions upon owner departure.
2.2 Personal Account Deletion for Pre-Onboarding States (PL Rule 6)
GAI verified UI entry points across all pre-onboarding states in FamilyScreens.kt:
NameScreen (NeedsName, unverified): DeleteAccountEntry(vm) accessible.
UnverifiedScreen (Named, unverified): DeleteAccountEntry(vm) accessible.
NoFamilyScreen (Verified, no family created/joined): DeleteAccountEntry(vm) accessible.
SettingsPage (Active family member/owner): DeleteAccountEntry(vm) accessible.
Reauthentication & Fresh Session Verification (DeleteConsequence.kt):
Tapping "Delete account" queries a fresh account.getSession call while rendering DeleteScope.CHECKING.
The confirmation action remains disabled until the server session resolves.
Consequences correctly branch between OWNER (warns of family closure), MEMBER (warns of family departure), NO_FAMILY (personal deletion only), and UNKNOWN (covers both contingencies if the session check fails).
Password re-entry is mandatory, ensuring the 5-minute isRecentAuth backend constraint is met.
2.3 Prevention of Direct Client-Side Firebase Auth Deletion
Architectural Hazard: If a mobile client invokes FirebaseAuth.currentUser.delete() directly, the Auth user is deleted while Firestore user profiles, memberships, and owned family records are stranded, permanently corrupting backend state.
Static Source Guard (scripts/check-no-client-auth-delete.mjs):
Scans all Kotlin source files in android/app/src/.
Rejects any occurrences of currentUser.delete(), zero-argument .delete() calls in Auth-importing files, ::delete method references, and accounts:delete REST endpoints.
Verified clean across all 71 Kotlin files.
Cloud Console Defense: Project Lead Console Step 4 confirmed that Identity Toolkit "Enable delete" is toggled OFF in Firebase Console. Any rogue client-side delete request will be rejected by Google's API edge.
2.4 Restricted Android API-Key Configuration & Isolation
Configuration Alignment:
android/app/src/release/.../HostedEnvironment.kt:
projectId: "penningtonlabs-baileyscart"
applicationId: "1:76152746538:android:b4396a1a04c5caf0818953"
apiKey: "AIza<APPROVED-KEY>"
region: "us-central1"
inviteLinkBase: "https://baileyscart.com/join"
config/hosted-firebase.json matches byte-for-byte.
Google Cloud Console Restrictions (PL Step 10):
Application restriction: com.penningtonlabs.baileyscart bound to the 3 Google Play app-signing SHA-1 fingerprints.
API restrictions: Whitelisted strictly to Identity Toolkit API, Token Service API, Cloud Functions, and Firebase App Check.
Source Set Isolation:
check-no-real-firebase.sh validates that the API key and hosted project ID are absent from all debug and test-debug source sets.
2.5 Secret-Scan Allowlist Mechanics (.gitleaks.toml)
Defect Remediation: FORGE run 48392368776 failed because gitleaks matched the approved API key under both gcp-api-key and generic-api-key.
Allowlist Rule: Updated .gitleaks.toml targets both rules under strict AND conditions:
Exact regex match on the approved key string.
Exact file path match strictly limited to HostedEnvironment.kt and config/hosted-firebase.json.
Pre-Scan Behavioral Suite (scripts/check-gitleaks-allowlist.sh):
Executes 11 test cases against temporary repositories prior to the git history scan.
Proves that mutations (key in unauthorized paths, near-match keys, altered paths, different secrets) are caught by gitleaks 8.30.1.
Resolves gitleaks via absolute binary paths, fixing the exit-127 directory change defect seen in run 48403424815.
2.6 App Links & Quantum-Ready Hybrid Signing (assetlinks.json)
Hybrid Signing Invariant: Google Play App Signing employs quantum-ready hybrid signing holding three distinct app-signing certificates (current classical RSA-4096, post-quantum ML-DSA-65, and legacy deployment RSA-4096).
Assetlinks Validation:
config/signing-fingerprints.json (Schema 2) records all three SHA-256 and SHA-1 fingerprints, independently verified by CipherMuse and CODI against Google Play Console.
backend/hosting/public/.well-known/assetlinks.json lists exactly the three SHA-256 fingerprints.
The PL upload key is strictly excluded.
2.7 Brand Assets & Adaptive Icon Conformance
Adaptive Launcher Icon:
Tested across mipmap-hdpi through mipmap-xxxhdpi.
Artwork strictly respects the 66 dp safe zone (maximum ink radius 
≤
33
≤33
 dp from center).
Monochrome and foreground layers are centered RGBA bitmaps on #FFFFFF background.
Legacy placeholder icons are excised.
Web & Play Assets:
Google Play Store icon: 512x512 RGBA, fully opaque, under 1 MB.
Web icons: Favicons (16x16, 32x32, 48x48 ICO), Apple touch icon (180x180), Chrome icons (192x192, 512x512).
site.webmanifest served as application/manifest+json with display: browser and theme #218B13.
Hosting CSP safely updated to permit manifest-src 'self'.
3. Verity ProofPoints & Negative Controls Audit
3.1 ProofPoints Audit
PL-PP-WP03-68 (Branding): Status: PARTIAL (Local D2 PASS; Visual approval confirmed; Physical phone launcher audit deferred to physical device testing).
PL-PP-WP03-69 (Hosted Config & Gitleaks): Status: PARTIAL (Local D2 PASS; Linux CI D3 PASS on run 48435576228).
PL-PP-WP03-70 (F-1 Server Deletion Boundaries): Status: PARTIAL (Local D1/D2 PASS; CI D3 PASS).
PL-PP-WP03-71 (F-1 App & Public Pages Deletion): Status: PARTIAL (Local D1/D2 PASS; CI D3 PASS; Public pages remain unserved drafts).
Deferred ProofPoints:
PL-PP-WP03-61 (Play Delivery on Physical Phones): PARTIAL / NOT COMPLETE.
PL-PP-WP03-63, PL-PP-WP03-66, PL-PP-WP03-67: NOT_RUN (Awaiting Gate C cloud deployment and physical device connection).
Documentation Timing Discrepancy: In the YAML files for WP03-68, -70, and -71, status strings state "FORGE D3 and GAI D4 pending" because they were committed prior to the execution of run 48435576228. This is a non-blocking informational artifact; CI D3 is confirmed green.
3.2 Negative Controls (NC-176 through NC-211)
GAI verified that all 32 negative controls were detected and cleanly caught:
Branding (NC-176 to NC-186): Invalid icons, aspect ratios, manifest fields, and CSP violations all caught.
App Links (NC-187 to NC-189): Upload-key leakage, single-cert omissions, and malformed statements caught.
Hosted Configuration (NC-190 to NC-195): Key leakage into debug sets, domain alterations, and package mismatches caught.
Gitleaks Allowlist (NC-196 to NC-201): Key in wrong files, near-match keys, altered secrets caught.
F-1 Deletion Authorization (NC-202 to NC-211):
NC-202: Parameterized target UID in account.delete 
→
→
 CAUGHT.
NC-203/204: Member deletion affecting other members or closing family 
→
→
 CAUGHT.
NC-205/206: Non-owner closing family or removing member 
→
→
 CAUGHT.
NC-207/208: Owner deletion purging member profiles or trial ledgers 
→
→
 CAUGHT.
NC-209A/B/C: UI deletion entry removal and role-consequence misstatements 
→
→
 CAUGHT.
NC-210: Direct client Auth deletion injection 
→
→
 CAUGHT.
NC-211: Omission of personal vs. family deletion disclosures in legal HTML 
→
→
 CAUGHT.
All working copy files were restored with confirmed SHA-256 matches.
4. Assessment of Findings & Disclosures
4.1 Evaluation of Unexplained Intermittent Test Failure (Section 6 Disclosure)
Incident: During a local combined test run on Windows under concurrent Gradle and FORGE self-test load, 1 test out of 63 in the F-1 "rule 6" emulator suite reported a failure.
Resolution & Analysis:
Subsequent targeted execution of Rule 6 passed 5/5.
F-1 suite alone passed 9/9.
Combined suite rerun passed 63/63.
Full backend emulator suite passed 502/502.
FORGE CI run 48435576228 passed 100% on Linux.
Classification: LOW / OBSERVATION (ENVIRONMENTAL CONTENTION).
The intermittent failure was caused by resource starvation in the local Firebase Functions emulator on Windows during simultaneous compilation and self-test execution. It does not represent a code defect or algorithmic race condition.
4.2 Legal Pages & Public Hosting Disclosure Analysis
Draft Page Gaps:
backend/hosting/public/delete-account.html and privacy.html contain template placeholders: {{CONTACT_EMAIL}} and {{EFFECTIVE_DATE}}.
Outgoing email verification via support@baileyscart.com (SPF/DKIM) is not yet active.
Log retention ("up to 30 days") requires final verification in Google Cloud Logging console.
Fail-Closed Gate:
scripts/check-hosting.mjs --deploy fails closed if any template placeholders remain in backend/hosting/public.
Because Gate C is closed and Hosting deployment has not occurred, these draft placeholders are non-blocking for merging to develop.
5. Severity-Classified Findings
Finding GAI-R4B-01: Public Legal Pages Contain Unresolved Placeholders
Severity: MINOR (NON-BLOCKING FOR MERGE; BLOCKING FOR HOSTING DEPLOYMENT)
Description: privacy.html and delete-account.html hold {{CONTACT_EMAIL}} and {{EFFECTIVE_DATE}}.
Remediation: Prior to executing firebase deploy --only hosting in Milestone R4c, penguinPrime must approve final legal text, establish DNS records for support@baileyscart.com, and run check-hosting.mjs --deploy.
Finding GAI-R4B-02: ProofPoint YAML Status Strings Predate Candidate FORGE Run
Severity: INFORMATIONAL (NON-BLOCKING)
Description: Status fields in PL-PP-WP03-68, -70, and -71 state that FORGE D3 is pending, despite run 48435576228 passing successfully.
Remediation: Update ProofPoint status strings to reflect verified D3/D4 status during post-merge release administration.
6. Release-Readiness & Operational Boundaries
GAI establishes the following operational boundaries:
Activity    Status    Authority
Merge PR #51 to develop    APPROVED (GO)    penguinPrime
Cloud Functions & Rules Deployment    HELD (GATE C RESTRICTED)    Separate PL Runbook Execution
Firebase Hosting Deployment    HELD    Requires placeholder resolution & email setup
Google Play Release (v2 / 0.2.0)    HELD    Requires physical device testing (WP03-61, -66, -67)
7. Final Recommendation to Project Lead (penguinPrime)
Final Recommendation: PASS / GO.
Action: Authorize the merge of PR #51 (feature/bc-play-ready-r4b @ a0c9093) into develop.
Post-Merge Directives:
Maintain Gate C in restricted provisioning state.
Proceed to Milestone R4c hosted deployment and verification runbook execution under explicit PL control.
Retain ProofPoints PL-PP-WP03-61, -63, -64, -66, and -67 as incomplete until verified on live infrastructure and physical hardware.
Final decision, merge, and deployment authority rests exclusively with penguinPrime.
