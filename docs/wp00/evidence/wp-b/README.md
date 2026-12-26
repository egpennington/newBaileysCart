# WP-B: GAI D4 records (PR #68)

Archived under register v1.43 (WP-B-MERGED, WP-B-D4, WP-B-OBS).

| File | Content | SHA-256 at archiving (repository content, LF line endings) |
|---|---|---|
| `GAI_D4_REPORT_WP_B_PR68.md` | GAI D4 report `GAI-D4-WP-B-PR68-001`: PASS WITH OBSERVATIONS, GO for candidate `7a39872`. Byte-for-byte as saved by the PL (`C:\dev\wp-b-evidence\handoff\`, 2026-12-21 23:45:02 UTC, before the merge at 23:45:26 UTC) | `c8fac790d03985d924eac812c466aedbcbfb8d04bea3c2926f8d17c8c96089ce` |
| `CODI_D4_RECONCILIATION_PR68.md` | CODI's reconciliation of the report against the evidence: timing, agreement table and precision notes (written after the merge) | `db3d0fb6a6ff8f72c65561efc25d0b919e2af99aaeba5b7eca885633ad946d01` |

A Windows checkout with `core.autocrlf=true` converts these files to CRLF, which changes their SHA-256; hash the repository blob (`git show HEAD:<path>`) or an LF checkout.

**Corrections to the GAI text are recorded in the register and the reconciliation, not in the report:**
- §3.7 says `forgetAccount()` does not clear acknowledgements and then lists account deletion (`forgetAccount`) as pruning them. The second statement is correct: only account deletion clears them, and sign-out clears nothing.
- §5 says screen-reader verification was "completed" through Compose semantics and text scaling. What was tested: the static heading-semantics check, the D3 reading order and the 200 % font. **No TalkBack run took place**; the physical-phone TalkBack check stays NOT_RUN.

The full local evidence (packet, dispatch note, FORGE captures, negative controls, D3 journeys) is in `C:\dev\wp-b-evidence\` (sealed by `SHA256SUMS-r3.txt`, with `SHA256SUMS-r3-addendum.txt` for files added after the seal).

Merge: PR #68 → `develop@ec279e5` (2026-12-21); pre-merge FULL FORGE 50911414700 and post-merge FULL FORGE 50928262815, both SUCCESS 12/12. PL-PP-WP03-127 to -133 stay PARTIAL; physical-phone TalkBack and hosted checks NOT_RUN.
