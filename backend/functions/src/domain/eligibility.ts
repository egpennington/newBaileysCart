/**
 * BC-ELIG-01 trial eligibility: pure rules (register v1.29; contract amendment
 * docs/specs/BC-ELIG-01_A3-PLAY_ELIG_CONTRACT_AMENDMENT.md; architecture document 14).
 *
 * - One 21-day introductory trial per customer. Facts that end eligibility: a trial create
 *   (TRIAL_CONSUMED) and a committed invite acceptance (MEMBERSHIP_ACCEPTED). Invitations alone don't.
 * - Facts are kept on the account for its lifetime (users/{uid}.eligibilityFacts) and on an
 *   email-derived record (trialEligibility) that outlives the account by 400 days.
 * - A record counts while any account holds it, or until its expiresAt (logical expiry). There is
 *   no grace period (D-ELIG-G1); the worker's physical removal never extends ineligibility.
 * - Email identity: the verified address, trimmed and lowercased only (D-E1).
 */

export const ELIGIBILITY_RETENTION_MS = 400 * 86_400_000;
/** D-ELIG-E1: at most 8 bound email identifiers per account; the oldest is released on eviction. */
export const MAX_BOUND_REFS = 8;
export const ELIGIBILITY_SCHEMA_VERSION = 1;

export interface EligibilityFacts {
  readonly trialConsumed?: true;
  readonly membershipAccepted?: true;
}

/** Account-level facts, kept for the account's lifetime. */
export interface AccountEligibilityFacts extends EligibilityFacts {
  readonly adoptedPriorHistory?: true;
}

/** A trialEligibility record as stored (no uid, email, name, family or list data). */
export interface EligibilityRecord {
  readonly keyId: string;
  readonly facts: EligibilityFacts;
  readonly firstFactAtMillis: number;
  /** Keyed hashes of the holding accounts' ids; never uids. */
  readonly holders: readonly string[];
  /** null while held; set when the last holder releases it. */
  readonly expiresAtMillis: number | null;
}

/** One bound email identifier on users/{uid}.eligibilityRefs: the record id and this account's token. */
export interface BoundRef {
  readonly id: string;
  readonly holder: string;
}

/** D-E1: trim and lowercase only; no provider-specific alias folding. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Does this record make the caller ineligible? Held → yes. Released → only before expiresAt.
 * A malformed record (no holder and no expiry) fails closed (counts).
 */
export function recordCounts(record: EligibilityRecord, nowMillis: number): boolean {
  if (record.holders.length > 0) return true;
  if (record.expiresAtMillis === null) return true;
  return nowMillis < record.expiresAtMillis;
}

export function factsOf(facts: Readonly<Record<string, unknown>> | undefined): AccountEligibilityFacts {
  const out: { trialConsumed?: true; membershipAccepted?: true; adoptedPriorHistory?: true } = {};
  if (facts?.["trialConsumed"] === true) out.trialConsumed = true;
  if (facts?.["membershipAccepted"] === true) out.membershipAccepted = true;
  if (facts?.["adoptedPriorHistory"] === true) out.adoptedPriorHistory = true;
  return out;
}

export function hasAnyFact(f: AccountEligibilityFacts): boolean {
  return f.trialConsumed === true || f.membershipAccepted === true || f.adoptedPriorHistory === true;
}

export interface EligibilityInputs {
  /** trialLedger/{uid} exists (pre-ELIG account-level trial record). */
  readonly ledgerExists: boolean;
  readonly accountFacts: AccountEligibilityFacts;
  /** Every candidate record found (current verified address under each live key, and bound refs). */
  readonly records: readonly EligibilityRecord[];
  readonly nowMillis: number;
}

export type TrialReason = "NONE" | "PRIOR_TRIAL" | "PRIOR_MEMBERSHIP";

export interface EligibilityDecision {
  readonly eligible: boolean;
  readonly reason: TrialReason;
}

/** E-1: eligible only with no account-level fact, no ledger and no counting record. */
export function decideEligibility(i: EligibilityInputs): EligibilityDecision {
  const counting = i.records.filter((r) => recordCounts(r, i.nowMillis));
  const trial = i.ledgerExists || i.accountFacts.trialConsumed === true || counting.some((r) => r.facts.trialConsumed === true);
  if (trial) return { eligible: false, reason: "PRIOR_TRIAL" };
  const member =
    i.accountFacts.membershipAccepted === true ||
    i.accountFacts.adoptedPriorHistory === true ||
    counting.some((r) => r.facts.membershipAccepted === true) ||
    counting.length > 0;
  if (member) return { eligible: false, reason: "PRIOR_MEMBERSHIP" };
  return { eligible: true, reason: "NONE" };
}

/** Session hint (no key, read-only): from account-level facts and the ledger only. */
export function sessionEligibility(ledgerExists: boolean, f: AccountEligibilityFacts): EligibilityDecision {
  return decideEligibility({ ledgerExists, accountFacts: f, records: [], nowMillis: 0 });
}

/** Merge facts (record or account). */
export function mergeFacts(a: EligibilityFacts, b: EligibilityFacts): EligibilityFacts {
  return {
    ...(a.trialConsumed === true || b.trialConsumed === true ? { trialConsumed: true as const } : {}),
    ...(a.membershipAccepted === true || b.membershipAccepted === true ? { membershipAccepted: true as const } : {}),
  };
}

/** Bind `ref` to the account's list; returns the new list and the evicted ref, if any (oldest first). */
export function bindRef(refs: readonly BoundRef[], ref: BoundRef): { refs: BoundRef[]; evicted: BoundRef | null } {
  if (refs.some((r) => r.id === ref.id && r.holder === ref.holder)) return { refs: [...refs], evicted: null };
  const next = [...refs.filter((r) => r.id !== ref.id), ref];
  if (next.length <= MAX_BOUND_REFS) return { refs: next, evicted: null };
  const [evicted, ...rest] = next;
  return { refs: rest, evicted: evicted ?? null };
}

/** Remove one holder token; set the logical expiry only when no holder remains. */
export function releaseHolder(record: EligibilityRecord, holder: string, nowMillis: number): EligibilityRecord {
  const holders = record.holders.filter((h) => h !== holder);
  if (holders.length === record.holders.length) return record; // not ours: never touch another account's hold
  return { ...record, holders, expiresAtMillis: holders.length === 0 ? nowMillis + ELIGIBILITY_RETENTION_MS : null };
}

/** Add one holder token and clear the expiry (adoption or a new fact). */
export function addHolder(record: EligibilityRecord, holder: string): EligibilityRecord {
  const holders = record.holders.includes(holder) ? record.holders : [...record.holders, holder];
  return { ...record, holders, expiresAtMillis: null };
}
