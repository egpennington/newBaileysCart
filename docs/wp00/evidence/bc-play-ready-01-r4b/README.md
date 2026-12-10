# BC-PLAY-READY-01 R4b + F-1: GAI D4 records (PR #51)

Archived under register v1.28 (BC-R4b-D4-PASS, BC-R4b-CM-01, BC-R4b-CM-02, BC-R4b-F1-INTERMITTENT, BC-R4b-R4C-AUTH-DELETE, BC-R4b-EVIDENCE-JSON, BC-R4b-GAI-PRECISION, BC-R4b-MERGED).

| File | Content | SHA-256 at archiving (repository content, LF line endings) |
|---|---|---|
| `GAI_D4_REPORT_PR51_R4B_F1.md` | GAI D4 report, PASS / GO for candidate `a0c9093`; verbatim as received from the PL, with one header comment added by CODI | `360daef5d641c4380c95bffee51be69439244aa87aa13ea956790fddd787f939` |
| `GAI_D4_ADDENDUM_PR51_R4B_F1.md` | GAI addendum reconciling CipherMuse's CM-01 to CM-03; PASS / GO confirmed; verbatim, with one header comment | `fb8520ee74ab0704f0b7ad0212685cbe651fb4c432e328322cd79cb57e54f48a` |
| `CODI_DISPOSITION_RECONCILIATION.md` | CODI's check of CM-01 to CM-03 against the evidence, other report details, the NC-190/NC-193 format finding and the pre-merge verification (written before the merge) | `fa6d5406abc8b8464aae0abe9c602d92a43c678e2ebaf1f6f2510e686f6e1b0d` |

A Windows checkout with `core.autocrlf=true` converts these files to CRLF, which changes their SHA-256; hash the repository blob (`git show HEAD:<path>`) or an LF checkout.

**Corrections to the GAI text are recorded in the register, not in the reports:**
- negative controls: 36 numbered identifiers and 38 executions of record (not 32);
- API restrictions: Identity Toolkit, Token Service, **Cloud Firestore** and Firebase App Check (not Cloud Functions), set at console **step 8**;
- the client-delete guard scans **50** Kotlin files;
- the single local F-1 test failure is **unexplained and not reproduced** (no cause established).

The full local evidence, including FORGE records, negative-control records and the corrected NC-190/NC-193 JSON derivatives, is in `C:\dev\bc-r4b-evidence\` (sealed by `SHA256SUMS.txt`).

Merge: PR #51 → `develop@649c7c8` (2026-12-10); post-merge FORGE run 48443923556, SUCCESS 12/12. Hosted and physical-device ProofPoints (PL-PP-WP03-61, -63 to -67) remain incomplete; live Firebase Auth deletion enforcement is an R4c acceptance requirement (PL-PP-WP03-66).
