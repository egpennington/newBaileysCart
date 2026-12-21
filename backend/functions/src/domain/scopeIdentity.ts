/**
 * WP-D (R5 §4.2, §5.3; D-R4-1): the instance identity of an account's deletion scope, shared by the
 * read-only account-status tool (which captures it) and the operator-only binding inside the
 * revocation transaction (which compares it). Pure: no Firestore import, no I/O.
 *
 * Field values alone are not enough (ABA): a leave followed by a re-join restores the same
 * (familyId, role, state) on the same document id. Firestore's per-document `updateTime` advances on
 * every committed change and `createTime` changes on delete-and-recreate (proof F-1), and every
 * family lifecycle transition increments `lifecycleRevision`. These existing values bind the
 * membership and lifecycle instances without any schema change.
 */
import { createHash } from "node:crypto";

/** A Firestore Timestamp, stored exactly (integer seconds and nanoseconds). */
export interface TimeRef {
  readonly s: number;
  readonly n: number;
}

export function timeRef(t: { readonly seconds: number; readonly nanoseconds: number }): TimeRef {
  return { s: t.seconds, n: t.nanoseconds };
}

export function sameTime(a: TimeRef | null | undefined, b: TimeRef | null | undefined): boolean {
  return a != null && b != null && a.s === b.s && a.n === b.n;
}

export function isTimeRef(v: unknown): v is TimeRef {
  if (typeof v !== "object" || v === null) return false;
  const t = v as Record<string, unknown>;
  return Number.isSafeInteger(t["s"]) && Number.isSafeInteger(t["n"]) && (t["n"] as number) >= 0 && (t["n"] as number) < 1e9 && Object.keys(t).length === 2;
}

export interface ScopeEdge {
  readonly familyId: string;
  readonly edgeRole: string;
  readonly edgeState: string;
  readonly edgeCreateTime: TimeRef;
  readonly edgeUpdateTime: TimeRef;
}

export interface OwnedLifecycle {
  readonly lifecycleState: string;
  readonly lifecycleRevision: number;
  readonly familyEpoch: number;
}

/** What the requester was told about; the binding refuses if any of it changed. */
export interface ExpectedScope {
  readonly families: readonly ScopeEdge[];
  readonly ownedFamilyId: string | null;
  readonly owned: OwnedLifecycle | null;
  readonly otherActiveMembers: number;
  readonly otherActiveMembersDigest: string | null;
}

const MEMBERS_DOMAIN = "bc-wpd-members:v1\n";

/**
 * Count and digest of the owned family's ACTIVE members other than the subject, over
 * (member document id, updateTime). Other members' uids are never stored in clear.
 */
export function activeMembersIdentity(
  members: readonly { readonly id: string; readonly updateTime: TimeRef }[],
  subjectUid: string,
): { count: number; digest: string } {
  const lines = members
    .filter((m) => m.id !== subjectUid)
    .map((m) => `${m.id}|${m.updateTime.s}.${m.updateTime.n}`)
    .sort();
  return { count: lines.length, digest: createHash("sha256").update(MEMBERS_DOMAIN + lines.join("\n")).digest("hex") };
}

export type ScopeDifference = "EDGE_SET" | "EDGE_INSTANCE" | "OWNED_FAMILY" | "OWNED_LIFECYCLE" | "OTHER_MEMBERS";

/** Null when the observed scope equals the expected one exactly; otherwise the first difference found. */
export function scopeDifference(expected: ExpectedScope, observed: ExpectedScope): ScopeDifference | null {
  const byId = new Map(observed.families.map((e) => [e.familyId, e]));
  if (byId.size !== observed.families.length || expected.families.length !== observed.families.length) return "EDGE_SET";
  for (const e of expected.families) {
    const o = byId.get(e.familyId);
    if (o === undefined) return "EDGE_SET";
    if (o.edgeRole !== e.edgeRole || o.edgeState !== e.edgeState || !sameTime(o.edgeCreateTime, e.edgeCreateTime) || !sameTime(o.edgeUpdateTime, e.edgeUpdateTime)) {
      return "EDGE_INSTANCE";
    }
  }
  if (expected.ownedFamilyId !== observed.ownedFamilyId) return "OWNED_FAMILY";
  const a = expected.owned;
  const b = observed.owned;
  if ((a === null) !== (b === null)) return "OWNED_LIFECYCLE";
  if (a !== null && b !== null && (a.lifecycleState !== b.lifecycleState || a.lifecycleRevision !== b.lifecycleRevision || a.familyEpoch !== b.familyEpoch)) {
    return "OWNED_LIFECYCLE";
  }
  if (expected.otherActiveMembers !== observed.otherActiveMembers || expected.otherActiveMembersDigest !== observed.otherActiveMembersDigest) return "OTHER_MEMBERS";
  return null;
}
