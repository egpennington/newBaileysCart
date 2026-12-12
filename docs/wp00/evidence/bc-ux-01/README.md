# BC-UX-01: GAI D4 record (PR #56)

Archived under register v1.33 (BC-UX-01-D4, BC-UX-01-CM-UX-01 to -05, BC-UX-01-GAI-PRECISION, BC-UX-01-MERGED).

| File | Content | SHA-256 at archiving (repository content, LF line endings) |
|---|---|---|
| `GAI_D4_REPORT_PR56_BC_UX_01.md` | GAI D4 report, PASS / GO for candidate `25046f1`; verbatim as supplied by the PL, with one header comment added by CODI and LF line endings. The supplied file's SHA-256 is `c4f6e435552ef39d7715605888a1d59df2714f7ffa2bddfe4f14ffbdfa481953` | `09a2731819feea59d593ab3c39bc6cf54a97cd72061344cf5eb7b797adb6b5f8` |

A Windows checkout with `core.autocrlf=true` converts this file to CRLF, which changes its SHA-256; hash the repository blob (`git show HEAD:<path>`) or an LF checkout.

**Corrections and observations are recorded in the register, not in the report:** evidence provenance (CM-UX-01), the downgrade boundary (CM-UX-02), replay and ambiguous outcomes (CM-UX-03), API-key terminology (CM-UX-04), transaction ordering (CM-UX-05), and report precision (diff size; Zion's local check is CODI-reported).

The full local evidence (FORGE records, negative controls, journeys, storage runs, the GAI handoff) is in `C:\dev\bc-ux-01-evidence\` (sealed by `SHA256SUMS.txt`).

Merge: PR #56 → `develop@bd1ba42` (2026-12-12); candidate FORGE run 48903659370 and post-merge FORGE run 49017756964, both SUCCESS 12/12 with 0 skipped. Hosted and physical-device verification remain deferred.
