/**
 * BC-ELIG-01 eligibility persistence (register v1.29; contract amendment; architecture document 14).
 *
 * Used inside the command transactions: `loadEligibility` does every read (call it in the read
 * phase); the plan's methods change state in memory; `writeRecords` writes the eligibility records
 * and `userFields` returns the users/{uid} fields to merge into that command's own user write.
 * Records hold no uid or email: holders are keyed hashes; each account stores its own token next to
 * the record id (users/{uid}.eligibilityRefs), so releasing needs no key and can never touch another
 * account's hold.
 */
import { Timestamp } from "firebase-admin/firestore";
import type { DocumentSnapshot, Firestore, Transaction } from "firebase-admin/firestore";
import { DomainError } from "../contract/errors.js";
import {
  ELIGIBILITY_SCHEMA_VERSION,
  addHolder,
  bindRef,
  decideEligibility,
  factsOf,
  mergeFacts,
  normalizeEmail,
  recordCounts,
  releaseHolder,
} from "../domain/eligibility.js";
import type { AccountEligibilityFacts, BoundRef, EligibilityDecision, EligibilityFacts, EligibilityRecord } from "../domain/eligibility.js";
import { EligibilityKeyUnavailableError, holderTokenFor, keyIdOf, recordIdFor } from "../eligibility/keys.js";
import type { KeyRing } from "../eligibility/keys.js";
import { paths } from "./paths.js";

/** Reads the caller's Firebase Auth record (never the ID token's claims: CM-ELIG-02). */
export interface EligibilityAuthPort {
  lookup(uid: string): Promise<{ readonly email: string | null; readonly emailVerified: boolean } | null>;
}

export interface EligibilityDeps {
  /** Throws EligibilityKeyUnavailableError when the keys can't be loaded (fail closed). */
  readonly keys: () => KeyRing;
  readonly auth: EligibilityAuthPort;
  /**
   * Test seam (NC-217 detector): account.confirmEmail awaits it inside its transaction after reading the
   * eligibility records and before writing. Never set in production wiring (index.ts).
   */
  readonly afterRead?: () => Promise<void>;
}

export function firebaseEligibilityAuthPort(auth: { getUser(uid: string): Promise<{ email?: string; emailVerified: boolean }> }): EligibilityAuthPort {
  return {
    lookup: async (uid) => {
      try {
        const u = await auth.getUser(uid);
        return { email: u.email ?? null, emailVerified: u.emailVerified };
      } catch (err) {
        if ((err as { code?: string }).code === "auth/user-not-found") return null;
        throw err;
      }
    },
  };
}

/** The caller's verified, normalized address from the Auth record, or null (unverified or none). */
export async function verifiedEmailOf(deps: EligibilityDeps, uid: string): Promise<string | null> {
  const user = await deps.auth.lookup(uid);
  if (user === null || !user.emailVerified || user.email === null || user.email.trim() === "") return null;
  return normalizeEmail(user.email);
}

export function loadKeys(deps: EligibilityDeps): KeyRing {
  try {
    return deps.keys();
  } catch (err) {
    if (err instanceof EligibilityKeyUnavailableError) throw new DomainError("INTERNAL"); // fail closed
    throw err;
  }
}

function recordFrom(snap: DocumentSnapshot | undefined): EligibilityRecord | null {
  if (!snap?.exists) return null;
  const expiresAt = snap.get("expiresAt");
  const first = snap.get("firstFactAt");
  const holders = snap.get("holders");
  return {
    keyId: String(snap.get("keyId") ?? keyIdOf(snap.id)),
    facts: factsOf(snap.get("facts") as Record<string, unknown> | undefined),
    firstFactAtMillis: first instanceof Timestamp ? first.toMillis() : 0,
    holders: Array.isArray(holders) ? holders.filter((h): h is string => typeof h === "string") : [],
    expiresAtMillis: expiresAt instanceof Timestamp ? expiresAt.toMillis() : null,
  };
}

function recordDoc(r: EligibilityRecord): Record<string, unknown> {
  return {
    keyId: r.keyId,
    facts: { ...r.facts },
    firstFactAt: Timestamp.fromMillis(r.firstFactAtMillis),
    holders: [...r.holders],
    expiresAt: r.expiresAtMillis === null ? null : Timestamp.fromMillis(r.expiresAtMillis),
    schemaVersion: ELIGIBILITY_SCHEMA_VERSION,
  };
}

function refsOf(user: DocumentSnapshot | undefined): BoundRef[] {
  const raw = user?.get("eligibilityRefs");
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((r) => (r && typeof r.id === "string" && typeof r.holder === "string" ? [{ id: r.id, holder: r.holder }] : []));
}

export class EligibilityPlan {
  private readonly records = new Map<string, EligibilityRecord | null>();
  private readonly changed = new Set<string>();
  private readonly deleted = new Set<string>();
  private refs: BoundRef[];
  private facts: AccountEligibilityFacts;
  private factsChanged = false;
  private refsChanged = false;
  /** Records newly adopted or bound by this command (account.confirmEmail's response). */
  bound = 0;

  constructor(
    private readonly ring: KeyRing | null,
    private readonly uid: string,
    /** Candidate ids for the current verified address, one per live key (empty if none). */
    private readonly emailIds: readonly string[],
    snapshots: ReadonlyMap<string, DocumentSnapshot | undefined>,
    user: DocumentSnapshot | undefined,
    private readonly nowMillis: number,
  ) {
    for (const [id, snap] of snapshots) this.records.set(id, recordFrom(snap));
    this.refs = refsOf(user);
    this.facts = factsOf(user?.get("eligibilityFacts") as Record<string, unknown> | undefined);
  }

  decide(ledgerExists: boolean): EligibilityDecision {
    const present = [...this.records.values()].filter((r): r is EligibilityRecord => r !== null);
    return decideEligibility({ ledgerExists, accountFacts: this.facts, records: present, nowMillis: this.nowMillis });
  }

  private set(id: string, r: EligibilityRecord): void {
    this.records.set(id, r);
    this.changed.add(id);
    this.deleted.delete(id);
  }

  private bind(ref: BoundRef): void {
    const { refs, evicted } = bindRef(this.refs, ref);
    if (refs.length !== this.refs.length || refs.some((r, i) => r.id !== this.refs[i]?.id)) this.refsChanged = true;
    this.refs = refs;
    if (evicted !== null) this.releaseOne(evicted); // D-ELIG-E1: release-on-evict, account facts stay
  }

  private releaseOne(ref: BoundRef): void {
    const r = this.records.get(ref.id);
    if (r === null || r === undefined) return;
    const next = releaseHolder(r, ref.holder, this.nowMillis);
    if (next !== r) this.set(ref.id, next);
  }

  private token(keyId: string): string {
    if (this.ring === null) throw new DomainError("INTERNAL");
    return holderTokenFor(this.ring, keyId, this.uid);
  }

  private mergeAccountFacts(f: EligibilityFacts, adopted: boolean): void {
    const next: AccountEligibilityFacts = { ...mergeFacts(this.facts, f), ...(adopted || this.facts.adoptedPriorHistory ? { adoptedPriorHistory: true as const } : {}) };
    if (JSON.stringify(next) !== JSON.stringify(this.facts)) {
      this.facts = next;
      this.factsChanged = true;
    }
  }

  /** Adopt every counting record for the current address (and bound refs) this account doesn't hold yet. */
  adoptCounting(): void {
    if (this.ring === null) return;
    const ids = new Set([...this.emailIds, ...this.refs.map((r) => r.id)]);
    for (const id of ids) {
      const r = this.records.get(id);
      if (r === null || r === undefined || !recordCounts(r, this.nowMillis)) continue;
      const keyId = keyIdOf(id);
      if (!this.ring.keys.some((k) => k.id === keyId)) continue; // a retired key's record: never adopted
      const holder = this.token(keyId);
      if (r.holders.includes(holder)) {
        this.mergeAccountFacts(r.facts, false);
        continue;
      }
      this.set(id, addHolder(r, holder));
      this.mergeAccountFacts(r.facts, true);
      this.bind({ id, holder });
      this.bound += 1;
    }
  }

  /** Record a fact on the current address's primary-key record and on the account (E-2). */
  recordFact(fact: "trialConsumed" | "membershipAccepted"): void {
    const add: EligibilityFacts = fact === "trialConsumed" ? { trialConsumed: true } : { membershipAccepted: true };
    this.mergeAccountFacts(add, false);
    if (this.ring === null || this.emailIds.length === 0) return;
    const primaryId = this.emailIds.find((id) => keyIdOf(id) === this.ring?.primary);
    if (primaryId === undefined) throw new DomainError("INTERNAL");
    // Migration on touch (CM-ELIG-03): older-key records only this account holds move to the primary.
    this.migrateToPrimary();
    const holder = this.token(this.ring.primary);
    const base: EligibilityRecord = this.records.get(primaryId) ?? {
      keyId: this.ring.primary,
      facts: {},
      firstFactAtMillis: this.nowMillis,
      holders: [],
      expiresAtMillis: null,
    };
    this.set(primaryId, addHolder({ ...base, facts: mergeFacts(base.facts, add) }, holder));
    this.bind({ id: primaryId, holder });
  }

  /**
   * Key rotation (CM-ELIG-03): move older-key records for the current address that only this
   * account holds to the primary key (facts merged; the old document deleted). Records other
   * accounts also hold stay on their key. Returns the number moved.
   */
  migrateToPrimary(): number {
    if (this.ring === null || this.emailIds.length === 0) return 0;
    const ring = this.ring;
    const primaryId = this.emailIds.find((id) => keyIdOf(id) === ring.primary);
    if (primaryId === undefined) return 0;
    let moved = 0;
    for (const id of this.emailIds) {
      if (id === primaryId) continue;
      const old = this.records.get(id);
      if (old === null || old === undefined) continue;
      const ownOld = this.token(keyIdOf(id));
      if (old.holders.length === 0 || !old.holders.every((h) => h === ownOld)) continue;
      const holder = this.token(ring.primary);
      const base = this.records.get(primaryId) ?? { keyId: ring.primary, facts: {}, firstFactAtMillis: old.firstFactAtMillis, holders: [], expiresAtMillis: null };
      this.set(primaryId, addHolder({ ...base, facts: mergeFacts(base.facts, old.facts) }, holder));
      this.records.set(id, null);
      this.changed.delete(id);
      this.deleted.add(id);
      this.refs = this.refs.filter((r) => r.id !== id);
      this.refsChanged = true;
      this.bind({ id: primaryId, holder });
      moved += 1;
    }
    return moved;
  }

  /** account.delete: remove this account's token from every bound record (no key needed). */
  releaseAll(): void {
    for (const ref of this.refs) this.releaseOne(ref);
  }

  writeRecords(tx: Transaction, db: Firestore): void {
    for (const id of this.changed) {
      const r = this.records.get(id);
      if (r) tx.set(db.doc(paths.trialEligibility(id)), recordDoc(r));
    }
    for (const id of this.deleted) tx.delete(db.doc(paths.trialEligibility(id)));
  }

  /** users/{uid} fields to merge into the command's own user write (empty if unchanged). */
  userFields(): Record<string, unknown> {
    return {
      ...(this.factsChanged ? { eligibilityFacts: { ...this.facts } } : {}),
      ...(this.refsChanged ? { eligibilityRefs: this.refs.map((r) => ({ id: r.id, holder: r.holder })) } : {}),
    };
  }

  hasUserChanges(): boolean {
    return this.factsChanged || this.refsChanged;
  }
}

/**
 * Read phase: candidate records for the current verified address under every live key, plus the
 * account's bound refs. `user` is users/{uid} as already read in this transaction.
 */
export async function loadEligibility(
  tx: Transaction,
  db: Firestore,
  ring: KeyRing | null,
  uid: string,
  email: string | null,
  user: DocumentSnapshot | undefined,
  nowMillis: number,
): Promise<EligibilityPlan> {
  const emailIds = ring !== null && email !== null ? ring.keys.map((k) => recordIdFor(ring, k.id, email)) : [];
  const ids = [...new Set([...emailIds, ...refsOf(user).map((r) => r.id)])];
  const snaps = ids.length > 0 ? await tx.getAll(...ids.map((id) => db.doc(paths.trialEligibility(id)))) : [];
  const map = new Map<string, DocumentSnapshot | undefined>();
  ids.forEach((id, i) => map.set(id, snaps[i]));
  return new EligibilityPlan(ring, uid, emailIds, map, user, nowMillis);
}

/** Retirement check (CM-ELIG-03, D-ELIG-K1): any record, held or released, still under this key. */
export async function eligibilityKeyInUse(db: Firestore, keyId: string): Promise<number> {
  return (await db.collection(paths.trialEligibilityCollection).where("keyId", "==", keyId).count().get()).data().count;
}

/**
 * Bulk migration of ACTIVE accounts to the primary key (operator procedure, R4c rotation drill).
 * Emails come from Firebase Auth, the only place raw addresses exist; deleted accounts' records
 * can't be migrated and keep their key live until they are physically removed.
 */
export async function migrateAccountToPrimary(
  db: Firestore,
  deps: EligibilityDeps,
  uid: string,
  nowMillis: number,
): Promise<number> {
  const email = await verifiedEmailOf(deps, uid);
  if (email === null) return 0;
  const ring = loadKeys(deps);
  const userRef = db.doc(paths.user(uid));
  return db.runTransaction(async (tx) => {
    const user = await tx.get(userRef);
    const plan = await loadEligibility(tx, db, ring, uid, email, user, nowMillis);
    const moved = plan.migrateToPrimary();
    plan.writeRecords(tx, db);
    if (plan.hasUserChanges()) tx.set(userRef, plan.userFields(), { merge: true });
    return moved;
  });
}
