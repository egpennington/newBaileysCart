# FORGE-CLASS-01: CipherMuse qualifications on the GAI D4 disposition (PR #60)

**Source:** "FORGE-CLASS-01 — Merge and Post-Merge Verification" (CipherMuse, PL, 2026-12-15). Recorded by CODI. These qualify, and do not change, GAI's **D4 PASS / GO for merge to develop**, which is accepted. GAI's original report is preserved unchanged where the PL supplies it; this record is kept separate from that report.

| ID | Qualification |
|---|---|
| CQ-01 | The specific cause of the recurring Windows Git "Permission denied" errors (test temporary repositories; earlier also the main object store) **remains unestablished**. |
| CQ-02 | The read-only historical scan of 247 negative-control records (`nc/historical-nc-scan.txt`) is **not conclusive verification** of every historical negative control. |
| CQ-03 | Future detector hardening must **bind the expected failure to the intended test**. |
| CQ-04 | Setup failures (hook failures, cancellations, build failures) must be **distinguished from genuine assertion failures**. |
| CQ-05 | NC-280 and NC-281 are dispositioned. **The shared negative-control runner weakness remains outstanding.** |

**NC-INTEGRITY-01** (`NC-INTEGRITY-01_PROPOSED_FOLLOW_UP.md`) is accepted by CipherMuse as a **HIGH-priority verification-integrity finding**. It is nonblocking for the PR #60 integration merge and **blocking for any subsequent physical idempotency cleanup activation** (BC-RET-01-ACTIVATION). No runner change and no historical audit are authorized.
