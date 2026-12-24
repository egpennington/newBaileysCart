/**
 * WP-A family participation Slice 4 (spec r7 §11.4; criteria 37-40): retention and deletion categories for
 * child accounts and their records. BUILT AND TESTED, ALL DISABLED: every period and cascade is legally
 * dependent (L-5, L-6, RD-3, RD-4, RD-8). CHILD_RETENTION_POLICY has every category off and is pinned by a
 * FORGE test; the hourly tick passes no override. With a category off, nothing is queried or written.
 * Activating a category is a separate PL authorization (as RET-S7 was for idempotency).
 *
 * Categories:
 * - expiredPendingConsents  PENDING_VERIFICATION consents past `expiresAt` (RD-4: 7 days) become EXPIRED.
 * - deadSetupCodes          DEAD codes, and ISSUED codes past expiry, deleted a period after `expiresAt`.
 * - consentSkeletons        WITHDRAWN/EXPIRED consents that name no child account any more (never redeemed,
 *                           or the child deleted), deleted a period after `createdAt` (L-5).
 * - inertRegistrations      account.register write-ahead documents whose Auth account was never created (D8):
 *                           deleted; a completed registration that kept its marker has the marker cleared.
 * - unactivatedChildAccounts  child accounts redeemed but never activated (RD-3: 30 days): account deletion.
 * - teensWithoutFamily      teen accounts in no family for the period (RD-8: 30 days): account deletion.
 * - under13Cascade          under-13 accounts whose consent was withdrawn (including by the guardian's own
 *                           deletion) or whose membership ended (r3 §3.7 table): account deletion.
 *
 * Safety (the BC-RET-01 rules):
 * - candidates come only from single-field typed queries (a missing or non-Timestamp field is never selected),
 *   and every candidate is judged again on the document as read;
 * - every write is conditional on the document's update time (a single-document write precondition, or a
 *   transaction that compares it), so anything changed after selection is kept and counted `skipped`;
 * - an account deletion is NEVER a raw Auth deletion: it writes the durable deletion record in a transaction
 *   (as children.delete and account.delete do) and the existing deletion worker finishes it, so WP-D verify
 *   and remainingReferences apply (criterion 39);
 * - nothing here reads or writes shopping-list items (the deletion worker clears attribution only, R-2);
 * - bounded runs; the report holds counts only, never a uid, email, family id or name (criterion 40);
 * - MR-RT-1 (Slice 5): starvation-free. Each category reads the next page after its persisted cursor (one page
 *   per tick) and moves the cursor only after the page is judged (persistence/retentionCursors.ts).
 */
import type { DocumentSnapshot, Firestore } from "firebase-admin/firestore";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { completeAdulthoodRequests } from "../commands/childLifecycle.js";
import type { AdulthoodWorkReport } from "../commands/childLifecycle.js";
import type { Clock } from "../domain/clock.js";
import { isChildBand } from "../domain/ageBand.js";
import { REDACTED_UID, deletionRecordRef, pendingRecordDoc } from "../persistence/accountDeletion.js";
import { purposeOf } from "../persistence/childRecords.js";
import type { ChildFeatures, ServerAuthPort } from "../persistence/childRecords.js";
import { paths } from "../persistence/paths.js";
import { advanceCursor, pageQuery, readCursor } from "../persistence/retentionCursors.js";
import type { ChildRetentionCategory } from "../persistence/retentionCursors.js";

const DAY_MS = 86_400_000;

export type { ChildRetentionCategory } from "../persistence/retentionCursors.js";

export interface CategoryPolicy {
  readonly enabled: boolean;
  /** Delay after the category's reference time. Values marked PLACEHOLDER await the legal determination. */
  readonly afterMs: number;
}

export type ChildRetentionPolicy = Readonly<Record<ChildRetentionCategory, CategoryPolicy>>;

/** PRODUCTION: every category OFF (FORGE-pinned). The periods are proposals for the enablement decision. */
export const CHILD_RETENTION_POLICY: ChildRetentionPolicy = Object.freeze({
  expiredPendingConsents: { enabled: false, afterMs: 0 }, // RD-4 (7 days is the consent TTL itself)
  deadSetupCodes: { enabled: false, afterMs: 7 * DAY_MS }, // PLACEHOLDER (L-5)
  consentSkeletons: { enabled: false, afterMs: 3 * 365 * DAY_MS }, // PLACEHOLDER (L-5)
  inertRegistrations: { enabled: false, afterMs: DAY_MS }, // D8 (no personal data; period proposed)
  unactivatedChildAccounts: { enabled: false, afterMs: 30 * DAY_MS }, // RD-3
  teensWithoutFamily: { enabled: false, afterMs: 30 * DAY_MS }, // RD-8
  under13Cascade: { enabled: false, afterMs: 0 }, // PLACEHOLDER (L-5, L-6)
});

export const CHILD_RETENTION_CATEGORIES = Object.keys(CHILD_RETENTION_POLICY) as ChildRetentionCategory[];
export const CHILD_RETENTION_BATCH = 50;

export interface CategoryReport {
  readonly selected: number;
  /** Deleted, marked or (account categories) deletion started; committed. */
  readonly acted: number;
  readonly skipped: number;
  readonly failed: number;
}

export interface ChildRetentionReport {
  readonly categories: Readonly<Partial<Record<ChildRetentionCategory, CategoryReport>>>;
  readonly adulthood: AdulthoodWorkReport;
}

export interface ChildRetentionDeps {
  readonly db: Firestore;
  readonly clock: Clock;
  /** Omitted = CHILD_RETENTION_POLICY (all off). The tick never passes one. */
  readonly policy?: ChildRetentionPolicy;
  /** Omitted = production features (self path off). */
  readonly features?: ChildFeatures;
  /** Needed only by inertRegistrations (an Auth read); without it that category does nothing. */
  readonly auth?: Pick<ServerAuthPort, "lookup">;
  /** Test seam: runs after a category's query and before any write (revalidation tests). */
  readonly afterQuery?: (category: ChildRetentionCategory) => Promise<void>;
  /** Test seam (MR-RT-1): runs after each document is judged; a throw interrupts the tick. */
  readonly afterJudge?: (category: ChildRetentionCategory, id: string) => Promise<void>;
  readonly limit?: number;
}

const tsMillis = (v: unknown): number | null => (v instanceof Timestamp ? v.toMillis() : null);
const LIVE = ["ACTIVE", "PENDING_VERIFICATION"];
const FAILED_PRECONDITION = 9;
const NOT_FOUND = 5;

type Verdict = "ACTED" | "SKIPPED";

/** One conditional single-document write; a precondition failure means the document changed: skipped. */
async function conditional(write: () => Promise<unknown>): Promise<Verdict> {
  try {
    await write();
    return "ACTED";
  } catch (err) {
    const code = (err as { code?: number }).code;
    if (code === FAILED_PRECONDITION || code === NOT_FOUND) return "SKIPPED";
    throw err;
  }
}

/**
 * Start an account's deletion through the durable path (spec r7 §11.4): in ONE transaction, re-read the account
 * and require the update time it was selected with, re-judge the rule, end its live memberships, mark the user
 * document and create the PENDING deletion record. The existing worker (runAccountDeletionWork) then disables
 * and revokes, deletes the data, deletes the Auth account, and WP-D verify applies.
 */
async function startDurableDeletion(db: Firestore, selected: DocumentSnapshot, nowMillis: number, stillEligible: (user: DocumentSnapshot, edges: readonly DocumentSnapshot[]) => boolean): Promise<Verdict> {
  const uid = selected.id;
  return db.runTransaction(async (tx) => {
    const user = await tx.get(db.doc(paths.user(uid)));
    if (!user.exists || user.updateTime?.toMillis() !== selected.updateTime?.toMillis()) return "SKIPPED";
    const record = await tx.get(deletionRecordRef(db, uid));
    const edges = (await tx.get(db.collection(paths.userMemberships(uid)))).docs;
    if (record.exists || user.get("accountDeletionRequestedAt") != null || !isChildBand(user.get("ageBand")) || typeof user.get("ownedFamilyId") === "string") return "SKIPPED";
    if (!stillEligible(user, edges)) return "SKIPPED";
    const live = edges.filter((e) => LIVE.includes(String(e.get("state"))));
    const members = live.length > 0 ? await tx.getAll(...live.map((e) => db.doc(paths.familyMember(e.id, uid)))) : [];
    const ts = Timestamp.fromMillis(nowMillis);
    const gone = { state: "REVOKED", endReason: "ACCOUNT_DELETED", revokedAt: ts };
    live.forEach((e, i) => {
      tx.update(e.ref, gone);
      if (members[i]?.exists) tx.update(members[i].ref, gone);
    });
    tx.update(user.ref, { accountDeletionRequestedAt: ts });
    tx.create(deletionRecordRef(db, uid), pendingRecordDoc(uid, edges.map((e) => e.id), null, nowMillis));
    return "ACTED";
  });
}

/** When the account last left a family: the newest edge `revokedAt`, else its consent's `withdrawnAt`. */
async function familyEndedAt(db: Firestore, user: DocumentSnapshot, edges: readonly DocumentSnapshot[]): Promise<number | null> {
  const ends = edges.map((e) => tsMillis(e.get("revokedAt"))).filter((t): t is number => t !== null);
  if (ends.length > 0) return Math.max(...ends);
  const consentId = user.get("consentId");
  if (typeof consentId !== "string") return null;
  return tsMillis((await db.doc(paths.consent(consentId)).get()).get("withdrawnAt"));
}

async function under13Trigger(db: Firestore, user: DocumentSnapshot, edges: readonly DocumentSnapshot[]): Promise<number | null> {
  const consentId = user.get("consentId");
  const consent = typeof consentId === "string" ? await db.doc(paths.consent(consentId)).get() : null;
  const withdrawn = consent?.exists && ["WITHDRAWN", "EXPIRED"].includes(String(consent.get("state"))) ? tsMillis(consent.get("withdrawnAt")) ?? tsMillis(consent.get("expiresAt")) : null;
  if (withdrawn !== null) return withdrawn;
  if (edges.some((e) => LIVE.includes(String(e.get("state"))))) return null;
  return familyEndedAt(db, user, edges);
}

async function runCategory(deps: ChildRetentionDeps, category: ChildRetentionCategory, policy: CategoryPolicy): Promise<CategoryReport> {
  const { db } = deps;
  const nowMillis = deps.clock.nowMillis();
  const cutoff = Timestamp.fromMillis(nowMillis - policy.afterMs);
  const limit = deps.limit ?? CHILD_RETENTION_BATCH;
  if (category === "inertRegistrations" && deps.auth === undefined) return { selected: 0, acted: 0, skipped: 0, failed: 0 };
  // MR-RT-1: the next page after this category's cursor (the scans are in persistence/retentionCursors.ts).
  const cursor = await readCursor(db, category);
  const candidates = (await pageQuery(db, category, cutoff, cursor, limit).get()).docs;
  await deps.afterQuery?.(category);
  let acted = 0;
  let skipped = 0;
  let failed = 0;
  for (const d of candidates) {
    let verdict: Verdict = "SKIPPED";
    try {
      verdict = await judge(deps, category, d, nowMillis, policy);
    } catch {
      failed += 1;
      continue;
    }
    if (verdict === "ACTED") acted += 1;
    else skipped += 1;
    await deps.afterJudge?.(category, d.id);
  }
  // Only after the whole page: a failed document does not hold the scan; it is visited again next cycle.
  await advanceCursor(db, category, candidates, limit, nowMillis);
  return { selected: candidates.length, acted, skipped, failed };
}

async function judge(deps: ChildRetentionDeps, category: ChildRetentionCategory, d: DocumentSnapshot, nowMillis: number, policy: CategoryPolicy): Promise<Verdict> {
  const { db } = deps;
  const pre = { lastUpdateTime: d.updateTime! };
  const due = (t: number | null) => t !== null && t + policy.afterMs <= nowMillis;
  switch (category) {
    case "expiredPendingConsents":
      if (d.get("state") !== "PENDING_VERIFICATION" || !due(tsMillis(d.get("expiresAt")))) return "SKIPPED";
      return conditional(() => d.ref.update({ state: "EXPIRED" }, pre));
    case "deadSetupCodes": {
      const state = d.get("state");
      if (!(state === "DEAD" || state === "ISSUED") || !due(tsMillis(d.get("expiresAt")))) return "SKIPPED";
      return conditional(() => d.ref.delete(pre));
    }
    case "consentSkeletons": {
      const child = d.get("childUid");
      if (!["WITHDRAWN", "EXPIRED"].includes(String(d.get("state"))) || !(child === null || child === REDACTED_UID) || !due(tsMillis(d.get("createdAt")))) return "SKIPPED";
      return conditional(() => d.ref.delete(pre));
    }
    case "inertRegistrations": {
      if (!due(tsMillis(d.get("registeringUntil")))) return "SKIPPED";
      const account = await deps.auth!.lookup(d.id);
      // A completed registration (the marker survived a stop after createUser): only the marker goes.
      if (account !== null) return conditional(() => d.ref.update({ registeringUntil: FieldValue.delete() }, pre));
      const keys = Object.keys(d.data() ?? {}).sort().join(",");
      // Only the write-ahead shape is ever deleted: nothing but the age verdict, its time and the marker.
      if (keys !== "ageBand,attestedAt,registeringUntil,schemaVersion" || d.get("ageBand") !== "ADULT") return "SKIPPED";
      return conditional(() => d.ref.delete(pre));
    }
    case "unactivatedChildAccounts": {
      const childUid = d.get("childUid");
      if (d.get("state") !== "PENDING_VERIFICATION" || purposeOf(d.get("purpose")) !== "SETUP" || typeof childUid !== "string" || !due(tsMillis(d.get("consumedAt")))) return "SKIPPED";
      const user = await db.doc(paths.user(childUid)).get();
      if (!user.exists) return "SKIPPED";
      return startDurableDeletion(db, user, nowMillis, (_u, edges) => !edges.some((e) => e.get("state") === "ACTIVE"));
    }
    case "teensWithoutFamily": {
      const edges = (await db.collection(paths.userMemberships(d.id)).get()).docs;
      if (edges.some((e) => LIVE.includes(String(e.get("state"))))) return "SKIPPED";
      // A pending adulthood request is not abandoned: the young adult is acting.
      if (d.get("adulthoodRequest") != null) return "SKIPPED";
      if (!due(await familyEndedAt(db, d, edges))) return "SKIPPED";
      return startDurableDeletion(db, d, nowMillis, (u, e) => u.get("ageBand") === "TEEN_13_17" && !e.some((x) => LIVE.includes(String(x.get("state")))));
    }
    case "under13Cascade": {
      const edges = (await db.collection(paths.userMemberships(d.id)).get()).docs;
      if (!due(await under13Trigger(db, d, edges))) return "SKIPPED";
      return startDurableDeletion(db, d, nowMillis, (u) => u.get("ageBand") === "CHILD_11_12");
    }
  }
}

/** The hourly tick's step. With the production policy every category is off: no query, no write. */
export async function runChildRetention(deps: ChildRetentionDeps): Promise<ChildRetentionReport> {
  const policy = deps.policy ?? CHILD_RETENTION_POLICY;
  const categories: Partial<Record<ChildRetentionCategory, CategoryReport>> = {};
  for (const category of CHILD_RETENTION_CATEGORIES) {
    const p = policy[category];
    if (!p.enabled) continue;
    categories[category] = await runCategory(deps, category, p);
  }
  const adulthood = await completeAdulthoodRequests({ db: deps.db, clock: deps.clock, ...(deps.features ? { features: deps.features } : {}) });
  return { categories, adulthood };
}

/** Flat counts for the "scheduled-work" log line (no identifiers). */
export function childRetentionLogFields(report: ChildRetentionReport): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [category, r] of Object.entries(report.categories)) {
    for (const [k, v] of Object.entries(r as CategoryReport)) out[`ret_child_${category}_${k}`] = v;
  }
  for (const [k, v] of Object.entries(report.adulthood)) out[`ret_child_adulthood_${k}`] = v;
  return out;
}
