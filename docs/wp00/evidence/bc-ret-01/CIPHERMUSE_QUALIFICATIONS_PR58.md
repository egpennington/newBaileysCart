# BC-RET-01: evidence qualifications for the GAI D4 report (PR #58)

**Source:** CipherMuse's evidence qualifications, accepted by the PL in "BC-RET-01 — PL Approved Implementation Records Closure" (penguinPrime, 2026-12-15). Recorded by CODI. They qualify, and do not change, GAI's PASS / GO; the GAI report stays verbatim (`GAI_D4_REPORT_PR58_BC_RET_01.md`).

| ID | Qualification | Evidence |
|---|---|---|
| Q-01 | After the F-1 correction the local full emulator regression was **575/576**: the one failure was an assertion in CODI's new F-2 test (it expected no `details` object; errors carry `{}`). The test was fixed and only `retention.test.ts` was rerun (**28/28**). This targeted rerun is not a clean full local regression. | `correction-f1/backend/emulator-full.log`, `emulator-retention-rerun.log` [LOCAL] |
| Q-02 | The full emulator suite then passed in FULL FORGE before the merge (run 49482574679 on `5401a03`) and after it (run 49490931235 on `3b6fc6e`). | GitHub API records [CI] |
| Q-03 | The storage and migration instrumented result **48/48** and the two-emulator journey result **18/18** come from earlier runs on the build **before** F-1 (the one-hour tolerance). F-1 changed only the tolerance constants; these were not rerun. | `android/storage-instrumented-run4.log`, `journeys/run1/` [LOCAL] |
| Q-04 | **D3 customer-journey verification is distinct from FORGE execution.** The register keeps D3 = FORGE; the local journeys are recorded under D2 in the ProofPoints. | ProofPoints PL-PP-WP03-92 to -105 |
| Q-05 | **Device-supplied creation timestamps cannot be authenticated.** A clock wrong at creation is undetectable; up to 1 hour ahead is accepted; more than 1 hour ahead is refused on every change and named on the problem lines. | Contract amendment §4 |
| Q-06 | **Idempotency replay safety assumes the normal timestamp contract** (`operationCreatedAtMs` set once at creation and kept across retries). GAI's statement that lost responses replay safely "at any age up to 37 days" holds under that contract. | Contract amendment §1–§3 |
| Q-07 | The intermittent `DurabilityTest` failure (storage run 3, `SQLiteDoneException`) passed 3/3 alone and in run 4; **its root cause remains unknown.** | `android/storage-durability-rerun1–3.log` [LOCAL] |
| Q-08 | **FULL classification was inferred from the executed jobs** (every heavy job ran, none skipped); the classifier's own output needs a signed-in GitHub API and was not read. | `forge-run/`, `postmerge/` [CI] |
| Q-09 | **API-key absence from the changes and the evidence does not establish absence from the repository.** The approved, restricted release API key remains present and unchanged in `android/app/src/release/kotlin/com/penningtonlabs/baileyscart/family/HostedEnvironment.kt` and `config/hosted-firebase.json`, under the unchanged exact-key gitleaks exception (cf. BC-UX-01-CM-UX-04). | `.gitleaks.toml` [SRC] |
| Q-10 | The **cosmetic validation-error wording** for a fast device clock ("Milk: VALIDATION_FAILED") remains deferred. | PL candidate-freeze authorization |
| Q-11 | **Hosted and physical-device verification remain deferred, not passed.** | ProofPoints; register BC-RET-01-DEFER |

**Provenance (same boundary as BC-UX-01-CM-UX-01):** GAI inspected the source and contract [SRC] and FORGE run 49482574679 [CI]. The local test runs, the 22 negative-control executions and their SHA-256 restorations, the seven INVALID attempts, the storage runs and the journeys are **CODI-reported** [LOCAL]: GAI received summaries in the D4 packet and requested no raw log. Where the report says GAI "reviewed the logs" (§7) or "verified" a [LOCAL] item, read it as review of CODI's reported results.
