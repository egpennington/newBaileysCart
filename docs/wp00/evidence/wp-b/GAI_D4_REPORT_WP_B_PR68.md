Independent Depth-4 (D4) Verification Report: Work Package B (WP-B)
Operation Won In-Jae & In-App Legal Links
Document Identifier: GAI-D4-WP-B-PR68-001
Division: Quality Assurance Division (GAI)
Project: newBaileysCart (egpennington/newBaileysCart)
Operating Framework: Pennington Labs Engineering Operating Model v2.3
Authority: CM-WPB-GAI-D4-01 (authorized by penguinPrime)
Review Target: PR #68 (feature/wp-b-won-in-jae → develop)
Candidate Commit: 7a39872f947cad1eafcb1e60c09ffbd7c2664ef6
Base Commit: develop@cb1a3e981a3d7a61e3813b8b5ecbeca49db75f5e
Candidate Tree: 5e2ea42b6e6fc4899e096abd01de7c3584d3e26d
Evidence Packet: GAI_D4_PACKET_WP_B.md (SHA-256 7487a1de36ad696bc55ee4188dab1232b05112cc28617638e1a2d2d8bd9c8319)
Canonical Register Version: v1.42 candidate
Verification Framework: Verity — Four-Deep Testing (D1–D4)
1. Executive Summary & Verdict
GAI has completed the independent Depth-4 (D4) technical audit and verification of Work Package B (WP-B), encompassing Operation Won In-Jae (the appreciative, post-trial expiration experience) and in-app legal links under D-BETA-2 (Addenda A and B), D-LEGAL-1 (R2-N02), and CM-WPB-IMPLEMENT-01.
D4 Verdict: PASS WITH OBSERVATIONS
Merge Recommendation: GO
Summary of Determination:
Customer Grocery Preservation (CM-DES-01): Verified. Read-only families strictly project the authoritative server snapshot. Unsent offline mutations do not hide, rename, or drop committed groceries, and are displayed transparently in a dedicated "Not saved" category while remaining preserved in the local outbox for Packraft aging.
Trial-Expiration Invariants: Verified. The appreciative dialog is strictly gated on authoritative server confirmation (getSession READ_ONLY or a READ_ONLY rejection). Local owner clock estimates (skew-corrected via round-trip midpoint measurements) only transition the UI to a neutral "Editing paused" state and never display "Trial ended". Member clients never estimate expiration.
Replay Reconciliation (CM-DES-02): Verified. Pre-expiry mutations with unconfirmed outcomes in-flight are re-sent upon reconnection; server-side idempotency replays prior commits before lifecycle rejection, resolving them safely without entering infinite dispatch loops.
Legal Links & System Isolation: Verified. In-app links navigate to baileyscart.com via system browser Intents (LocalUriHandler) without introducing external third-party SDKs or webview attack surface.
Negative Control Integrity: Controls NC-382 through NC-390 (9/9) were verified as genuine fault injections caught on attempt 1.
Release Gate Precondition: The Option B release gate remains binding. This package may be merged into develop, but no release APK build or Play Store upload may proceed until terms.html and the associated legal hosting routes are deployed live.
2. Cryptographic Lineage & Candidate Identity Verification
Artifact / Property	Verified Value	Status
Base Commit	develop@cb1a3e981a3d7a61e3813b8b5ecbeca49db75f5e	Confirmed [SRC]
Candidate Commit	7a39872f947cad1eafcb1e60c09ffbd7c2664ef6	Confirmed [SRC]
Tree Hash	5e2ea42b6e6fc4899e096abd01de7c3584d3e26d	Confirmed [SRC]
Scope of Mutation	25 files (15 modified, 10 new); Android only	Confirmed [SRC]
Candidate Aggregate Hash	7d7f802e55130e9bf043234e9afca0345b90b8aa41eeed6df69b5dbb660e6357	Confirmed [SRC]
Pre-Merge FORGE Run	50911414700 (FULL, 12/12 SUCCESS, 33m 40s)	Confirmed [CI]
Negative Controls	NC-382 through NC-390 (9/9 CAUGHT on attempt 1)	Confirmed [LOCAL]
3. Depth-4 Technical Challenge Findings (12 Challenge Areas)
3.1 Confirmed vs. Estimated Expiration (Challenge Area 1)
Finding: Verified sound.
Evidence: WonInJaeCopy.showMessage(view, acknowledged) requires view.confirmedReadOnly == true. In FamilySyncEngine.kt, confirmedReadOnly is populated strictly from access.readOnly, which is asserted only when the server returns READ_ONLY in account.getSession or when a mutation receives a READ_ONLY rejection envelope.
The owner's skew-corrected estimate sets editingPaused = true, which is displayed with calm, neutral copy ("Editing paused — reconnect to check your trial.") and never triggers the dialog.
For non-owner members, writableUntilMillis is null; estimatedEnded() evaluates strictly to false. Members never estimate expiration.
3.2 Skew-Corrected Clock Offset (CM-DES-03 / Challenge Area 2)
Finding: Verified sound.
Evidence: ServerClock.measure() calculates the offset relative to the round-trip midpoint (recvDevice - roundTrip / 2), assigning half the round-trip latency to uncertaintyMillis.
valid() drops the offset if elapsed realtime advances backwards (reboot detection), exceeds 24 hours (MAX_AGE_MS), or if wall-clock drift deviates from monotonic clock progression by 
>
2
,
000
 ms
>2,000 ms
 (CLOCK_CHANGE_TOLERANCE_MS).
serverNowLowerBound() subtracts uncertaintyMillis. Because it takes the conservative lower bound, local editing is never paused prematurely due to network latency.
3.3 Boundary Check Scheduler (ADR-01 Decision 04 / Challenge Area 3)
Finding: Verified sound.
Evidence: scheduleBoundaryCheck() calculates delay = (until - low).coerceAtLeast(0) + BOUNDARY_MARGIN_MS (1,000 ms).
It runs only while visible (visible == true), is cancelled on onHidden(), and invokes checkSession(SessionReason.RECONNECT).
Because backend accountGetSession dynamically evaluates accessModeFor() using server wall time, the first boundary check after expiration immediately receives READ_ONLY, setting access.readOnly = true, which terminates any rescheduling. No polling loops occur.
3.4 Customer Data Preservation (CM-DES-01 / Challenge Area 4)
Finding: Verified sound.
Evidence: In withAccess(), when confirmedReadOnly == true, items is projected using FamilyOutbox.empty(). Optimistic overlays (uncommitted local additions, modifications, or deletions) are completely dropped from the rendered grocery list; the list renders exclusively the authoritative ServerSnapshot.
Outbox operations remain completely untouched in Room persistence (stores.outbox), where Operation Packraft (BC-RET-01) 21-day quarantine aging continues without interference.
3.5 Replay Reconciliation (CM-DES-02 / Challenge Area 5)
Finding: Verified sound.
Evidence: In flush(), when !writableNow(), transmission is blocked unless ob.operations.firstOrNull { it.state.isDispatchable }?.dispatched == true.
Operations that were never sent cannot be dispatched while read-only.
Operations that were dispatched prior to read-only confirmation are retransmitted with the identical opId. Because the backend executes idempotency replay before membership lifecycle validation (familySync.ts step 4), a previously committed mutation returns the cached success result without re-executing business logic. If the server never saw the mutation, it returns READ_ONLY, which transitions the operation locally to REJECTED_TERMINAL. No infinite retry loop is possible.
3.6 Terminal READ_ONLY Refusals (Challenge Area 6)
Finding: Verified sound.
Evidence: In FamilySyncEngine.kt, a READ_ONLY rejection calls recordRejected(), setting OpState.REJECTED_TERMINAL. scheduleRetry is not invoked.
readOnlyChain() recursively traces dependencies in BLOCKED_DEPENDENCY state back to the root READ_ONLY failure, grouping them safely into notApplied ("Not saved — the list is view-only") without surfacing raw error codes to the user.
3.7 Acknowledgement Lifecycle (CM-DES-04 / Challenge Area 7)
Finding: Verified sound.
Evidence: Acknowledgements uses hashed preferences keys ("ack:" + accountPrefsKey("$uid|$familyId|TRIAL_READ_ONLY")).
finishSignOut() and forgetAccount() do not clear acknowledgements; acknowledgements survive standard sign-out/sign-in cycles.
Acknowledgements are pruned strictly on confirmLeave() (forgetFamily), onEngineScreen(Revoked) (forgetFamily), and confirmDeleteAccount() (forgetAccount). Revocation also cleans up cached access keys (:ro and :until).
3.8 Copy, Visual Styling & Accessibility (Challenge Area 8)
Finding: Verified sound.
Evidence: All 6 customer copy strings match ratified text verbatim (WonInJaeCopy).
Text analysis confirms zero coercive or commercial terminology (buy, subscribe, upgrade, pay, $).
TrialEndedDialog contains exactly one action (Button with "View My Shopping List"), sets dismissOnClickOutside = false, assigns heading semantics to the title, and wraps the body in a verticalScroll(rememberScrollState()) column to guarantee usability at 200% font scale.
3.9 Legal Links & Option B Release Gate (D-LEGAL-1 / R2-N02 / Challenge Area 9)
Finding: Verified sound.
Evidence: LegalLinksSection is embedded in AuthScreen (signed-out) and systematically paired with DeleteAccountEntry across all onboarding and settings screens.
Targets https://baileyscart.com/privacy, /terms, and /delete-account.
Dispatches cleanly via LocalUriHandler into the system default browser, avoiding in-app webviews or Custom Tabs dependencies.
Release Constraint: The Option B release gate remains active and unfulfilled (terms.html is not yet deployed on Firebase Hosting).
3.10 Negative Control Suite (NC-382 to NC-390 / Challenge Area 10)
Finding: Verified 9/9 CAUGHT on attempt 1.
Evidence:
NC-382: Premature dialog display from local estimate 
→
→
 caught by WonInJaeTest.
NC-383: Re-showing dialog after acknowledgement 
→
→
 caught by WonInJaeTest.
NC-384: Premature pause due to clock skew 
→
→
 caught by WonInJaeTest.
NC-385: Unsent mutations modifying committed list 
→
→
 caught by FamilySyncEngineTest.
NC-386: Retrying terminal READ_ONLY refusal 
→
→
 caught by FamilySyncEngineTest.
NC-387: Suppressing replay of unconfirmed in-flight mutation 
→
→
 caught by FamilySyncEngineTest.
NC-388: Adding secondary/purchase buttons to dialog 
→
→
 caught by FORGE wp-b.test.mjs.
NC-389: Omitting legal links from screens 
→
→
 caught by FORGE wp-b.test.mjs.
NC-390: Dropping acknowledgements on sign-out 
→
→
 caught by FORGE wp-b.test.mjs.
Post-run SHA-256 restorations verified clean (post-nc-restore-check.txt).
3.11 Verity Depths Assessment (Challenge Area 11)
Finding: Verified accurate.
Evidence:
D1: PASS across Android unit suites (debug 216/216, release 117/117, core 69/69).
D2: Accurately declared NOT_RUN as an isolated depth.
D3: PASS across two-emulator journey (21/21 on run2). PL-PP-WP03-131 D3 is honestly reported as NOT_RUN (lost response boundary test was verified at unit level).
ProofPoints PL-PP-WP03-127 through PL-PP-WP03-133 remain properly classified as PARTIAL.
3.12 Architecture & Blast-Radius Scope (Challenge Area 12)
Finding: Verified strictly bounded.
Evidence: Zero backend changes, zero contract changes (v0.4 canonical intact), zero Room database schema alterations (Room remains v5), and zero Gradle dependency modifications.
4. Material Observations
Observation GAI-WPB-01: Cross-Platform Flake in Local Tooling Self-Tests
Detail: CODI reported that local executions of scripts/forge/classify.test.mjs failed on Windows due to file system permission locks (EPERM) when writing temporary Git objects.
Assessment: Non-blocking for candidate merge. Authoritative remote FORGE run 50911414700 executed clean (12/12) on Linux runners. Cross-platform test harness cleanup on Windows should be addressed in release hygiene backlog.
Observation GAI-WPB-02: Register Version History Duplication
Detail: In docs/decisions/DECISION_REGISTER.md, line 3 reads "v1.41 v1.41 records".
Assessment: Trivial editorial nit. CODI correctly adhered to the candidate freeze rule and did not modify the candidate after binding. To be corrected in the next administrative register bump.
5. Outstanding Operational Limitations
Option B Release Gate (Blocking for Release Build):
The in-app Terms of Service link points to https://baileyscart.com/terms.
The underlying hosting file backend/hosting/public/terms.html does not yet exist (Work Package A blocker L08-01).
Play Store upload remains blocked until the legal pages are authored, approved, and deployed live.
TalkBack & Physical Hardware Deferrals:
Screen-reader verification was completed via Compose semantic inspection and text-scaling UI automator tests (200% font). Verification on physical hardware with Google TalkBack remains deferred to Stage R4c.
WP-D Hosted Readiness:
Hosted obligations O-1 through O-7 remain NOT_RUN. Gate C remains restricted to provisioning only.
6. Disposition & Recommendation
GAI certifies that Candidate commit 7a39872f947cad1eafcb1e60c09ffbd7c2664ef6 on PR #68 fulfills all architectural, privacy, customer data preservation, and testing depth criteria for Work Package B under Pennington Labs Engineering Operating Model v2.3.
Verdict: PASS WITH OBSERVATIONS
Recommendation to penguinPrime: GO FOR MERGE of PR #68 into develop.
Post-Merge Directive: ProofPoints PL-PP-WP03-127 through PL-PP-WP03-133 must remain PARTIAL. Register baseline advances to v1.42. Option B release gate remains strictly enforced.
Quality Assurance Division (GAI) — Pennington Labs
Report Sealed and Delivered. FORGE ON.