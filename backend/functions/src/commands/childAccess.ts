/**
 * WP-A family participation Slice 4 (spec r3 §3.7.2, r7 §11.2; criteria 28-31): the guardian's read-only view
 * of a child's information and the complete export.
 *
 *   children.get     guardian, verified, recent sign-in: name, email, age group, consent, membership, and the
 *                    current list items the child created.
 *   children.export  the same guardian: a copy of every record account deletion would remove for the child
 *                    (the queries of remainingReferences), with each record reduced to the child's own facts.
 *
 * Isolation: nothing about another member. Items another member created are omitted except for the fact that
 * the child last changed them; change records keep only the command and the time (their replies can describe
 * other members); no other member's uid, name or email is copied; families not owned by this guardian are
 * skipped. Read-only: one runTransaction({readOnly: true}) plus an Auth read (criterion 30).
 *
 * LEGALLY DEPENDENT, DISABLED IN PRODUCTION: PARENTAL_ACCESS_ENABLED is false (L-10 scope and channel, L-6 teen
 * notice). While it is off both commands refuse with PARENTAL_ACCESS_UNAVAILABLE before reading or writing
 * anything (criterion 31), and the support path stays the channel.
 */
import { Timestamp } from "firebase-admin/firestore";
import type { DocumentSnapshot, Query, Transaction } from "firebase-admin/firestore";
import { successEnvelope } from "../contract/envelope.js";
import type { SuccessEnvelope } from "../contract/envelope.js";
import { DomainError } from "../contract/errors.js";
import { parseChildRefRequest } from "../contract/validate.js";
import { isChildBand } from "../domain/ageBand.js";
import { toRfc3339 } from "../domain/clock.js";
import { isRecentAuth } from "../domain/confirmation.js";
import { REDACTED_UID } from "../persistence/accountDeletion.js";
import type { AuthProfile } from "../persistence/childRecords.js";
import { SUPPORT_REQUEST_FIELD, paths } from "../persistence/paths.js";
import { featuresOf } from "./childLifecycle.js";
import type { ChildrenDeps } from "./children.js";
import type { Actor } from "./familiesCreate.js";
import { requireVerifiedEmail } from "./familySync.js";

type Plain = string | number | boolean | null | Plain[] | { readonly [k: string]: Plain };

const iso = (v: unknown): string | null => (v instanceof Timestamp ? new Date(v.toMillis()).toISOString() : null);

/** Copy only the named fields, Timestamps as ISO strings; nested maps keep only primitive and Timestamp values. */
function pick(d: DocumentSnapshot, fields: readonly string[]): Record<string, Plain> {
  const out: Record<string, Plain> = {};
  for (const f of fields) {
    const v = d.get(f);
    if (v === undefined) continue;
    if (v instanceof Timestamp) out[f] = iso(v);
    else if (v === null || ["string", "number", "boolean"].includes(typeof v)) out[f] = v as Plain;
    else if (typeof v === "object" && !Array.isArray(v)) {
      const m: Record<string, Plain> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        if (x instanceof Timestamp) m[k] = iso(x);
        else if (x === null || ["string", "number", "boolean"].includes(typeof x)) m[k] = x as Plain;
      }
      out[f] = m;
    }
  }
  return out;
}

export interface ExportRecord {
  /** The record's location. A segment naming another member is replaced by "[another member]". */
  readonly source: string;
  readonly data: Readonly<Record<string, Plain>>;
}

export interface ChildExportData {
  readonly format: "bc-child-export-1";
  readonly childRef: string;
  readonly authAccount: AuthProfile | null;
  readonly records: readonly ExportRecord[];
  /** What the export does not include and why (L-10 decides whether these must be added). */
  readonly notIncluded: readonly string[];
}

const USER_FIELDS = ["displayName", "ageBand", "ageBandSetAt", "childGroupSetAt", "consentId", "attestedAt", "adulthoodRequest", "accountDeletionRequestedAt"];
const EDGE_FIELDS = ["role", "state", "joinedAt", "revokedAt", "endReason"];
const ITEM_FIELDS = ["name", "category", "checked", "deleted", "createdAt", "updatedAt"];
const CONSENT_FIELDS = ["state", "method", "policyVersion", "ageBand", "purpose", "createdAt", "grantedAt", "withdrawnAt", "rejoinedAt", "releasedAt", "releaseRequestedAt", "evidenceRef"];
const CODE_FIELDS = ["state", "purpose", "createdAt", "expiresAt", "consumedAt", "deadReason"];

/**
 * Every record the deletion queries find for `childUid` (persistence/accountDeletion.ts remainingReferences),
 * read inside the caller's read-only transaction, restricted to families owned by `guardianUid`.
 */
async function collect(tx: Transaction, deps: Pick<ChildrenDeps, "db">, childUid: string, guardianUid: string): Promise<ExportRecord[]> {
  const { db } = deps;
  const records: ExportRecord[] = [];
  const seen = new Set<string>();
  const push = (source: string, data: Record<string, Plain>) => {
    if (seen.has(source)) return;
    seen.add(source);
    records.push({ source, data });
  };
  const all = async (q: Query) => (await tx.get(q)).docs;

  const user = await tx.get(db.doc(paths.user(childUid)));
  if (user.exists) push(user.ref.path, pick(user, USER_FIELDS));

  // Families: only those this guardian owns (family isolation). A child account joins no other family.
  const edges = await all(db.collection(paths.userMemberships(childUid)));
  const familyIds: string[] = [];
  for (const e of edges) {
    const family = await tx.get(db.doc(paths.family(e.id)));
    if (!family.exists || family.get("ownerUid") !== guardianUid) continue;
    familyIds.push(e.id);
    push(e.ref.path, pick(e, EDGE_FIELDS));
  }
  for (const familyId of familyIds) {
    const member = await tx.get(db.doc(paths.familyMember(familyId, childUid)));
    if (member.exists) push(member.ref.path, pick(member, EDGE_FIELDS));
    const items = db.doc(paths.family(familyId)).collection("items");
    for (const it of await all(items.where("createdBy", "==", childUid))) {
      push(it.ref.path, { ...pick(it, ITEM_FIELDS), createdByChild: true, lastChangedByChild: it.get("lastActorUid") === childUid });
    }
    for (const it of await all(items.where("lastActorUid", "==", childUid))) {
      // Another member's item: only the fact that the child last changed it, never its content.
      push(it.ref.path, it.get("createdBy") === childUid ? { ...pick(it, ITEM_FIELDS), createdByChild: true, lastChangedByChild: true } : { createdByChild: false, lastChangedByChild: true, updatedAt: iso(it.get("updatedAt")) });
    }
    // Attribution the child holds on another member's edge: the other member's uid is in the path, so redact it.
    for (const _m of await all(db.collection(paths.familyMembers(familyId)).where("invitedBy", "==", childUid))) {
      push(`families/${familyId}/members/[another member]#${records.length}`, { invitedByChild: true });
    }
  }
  for (const m of await all(db.collectionGroup("memberships").where("invitedBy", "==", childUid))) {
    if (m.ref.parent.parent?.id === childUid) continue;
    push(`users/[another member]/memberships/${m.id}#${records.length}`, { invitedByChild: true });
  }

  // Change records: command and time only (a reply can describe other members).
  for (const d of await all(db.collection("idempotency").where("actorUid", "==", childUid))) push(d.ref.path, pick(d, ["command", "committedAt"]));
  for (const d of await all(db.collection("invites").where("createdBy", "==", childUid))) push(d.ref.path, pick(d, ["createdAt", "expiresAt"]));
  for (const d of await all(db.collection("invites").where("consumedBy", "==", childUid))) push(d.ref.path, pick(d, ["consumedAt"]));
  for (const d of await all(db.collection("confirmationTokens").where("uid", "==", childUid))) push(d.ref.path, pick(d, ["purpose", "createdAt", "expiresAt"]));
  for (const d of await all(db.collection(paths.consentsCollection).where("childUid", "==", childUid))) {
    if (d.get("guardianUid") === guardianUid || d.get("guardianUid") === REDACTED_UID) push(d.ref.path, pick(d, CONSENT_FIELDS));
  }
  for (const field of ["childUid", "claim.uid"]) {
    for (const d of await all(db.collection(paths.childSetupCodesCollection).where(field, "==", childUid))) {
      if (d.get("guardianUid") === guardianUid || d.get("guardianUid") === REDACTED_UID) push(d.ref.path, pick(d, CODE_FIELDS));
    }
  }
  // Records a child account cannot normally hold; listed if they exist so the export matches deletion.
  for (const [col, field] of [["families", "ownerUid"], ["closureCases", "ownerUid"], ["ownershipReleaseAudits", "ownerUid"], ["lifecycleConfirmations", "ownerUid"]] as const) {
    for (const d of await all(db.collection(col).where(field, "==", childUid))) push(d.ref.path, {});
  }
  for (const path of [paths.trialLedger(childUid), paths.invitePreviewThrottle(childUid)]) {
    const d = await tx.get(db.doc(path));
    if (d.exists) push(path, {});
  }
  return records.sort((a, b) => (a.source < b.source ? -1 : a.source > b.source ? 1 : 0));
}

/** The consent's child must still be this guardian's child (the callables check verified email and recent sign-in first). */
async function authorize(tx: Transaction, deps: Pick<ChildrenDeps, "db">, guardianUid: string, childRef: string) {
  const { db } = deps;
  const consent = await tx.get(db.doc(paths.consent(childRef)));
  const childUid = consent.get("childUid");
  if (!consent.exists || consent.get("guardianUid") !== guardianUid || typeof childUid !== "string" || childUid === REDACTED_UID) throw new DomainError("CHILD_NOT_FOUND");
  const user = await tx.get(db.doc(paths.user(childUid)));
  // After a release to adulthood the guardianUid is gone, and with it the guardian's access.
  if (!user.exists || !isChildBand(user.get("ageBand")) || user.get("guardianUid") !== guardianUid) throw new DomainError("CHILD_NOT_FOUND");
  return { consent, user, childUid };
}

function gate(deps: ChildrenDeps, actor: Actor, data: unknown) {
  // Flag first: with parental access off, nothing is parsed, read or written (criterion 31).
  if (!featuresOf(deps).parentalAccess) throw new DomainError("PARENTAL_ACCESS_UNAVAILABLE");
  requireVerifiedEmail(actor);
  const { request } = parseChildRefRequest(data);
  if (!isRecentAuth(actor.authTimeSeconds, deps.clock.nowMillis())) throw new DomainError("RECENT_SIGN_IN_REQUIRED");
  return request;
}

export interface ChildInfoData {
  readonly childRef: string;
  readonly childName: string | null;
  readonly email: string | null;
  readonly ageGroup: string;
  readonly consent: Readonly<Record<string, Plain>>;
  readonly membership: Readonly<Record<string, Plain>> | null;
  readonly items: readonly Readonly<Record<string, Plain>>[];
}

export function childrenGetHandler(deps: ChildrenDeps) {
  return async (actor: Actor, data: unknown): Promise<SuccessEnvelope<ChildInfoData>> => {
    const request = gate(deps, actor, data);
    const { db } = deps;
    const view = await db.runTransaction(
      async (tx) => {
        const { consent, user, childUid } = await authorize(tx, deps, actor.uid, request.childRef);
        const familyId = String(consent.get("familyId"));
        const member = await tx.get(db.doc(paths.familyMember(familyId, childUid)));
        const items = (await tx.get(db.doc(paths.family(familyId)).collection("items").where("createdBy", "==", childUid))).docs
          .filter((it) => it.get("deleted") !== true)
          .map((it) => pick(it, ["name", "category", "checked", "createdAt"]));
        return {
          childUid,
          childName: typeof user.get("displayName") === "string" ? (user.get("displayName") as string) : null,
          ageGroup: String(user.get("ageBand")),
          consent: pick(consent, ["method", "state", "policyVersion", "grantedAt", "createdAt"]),
          membership: member.exists ? pick(member, ["state", "joinedAt", "revokedAt"]) : null,
          items,
        };
      },
      { readOnly: true },
    );
    const profile = await deps.auth.profile(view.childUid);
    const { childUid: _omit, ...rest } = view;
    return successEnvelope(request.opId, toRfc3339(deps.clock.nowMillis()), { childRef: request.childRef, email: profile?.email ?? null, ...rest });
  };
}

/**
 * The export itself, for children.export and the operator support export (Slice 5, T-2): one read-only
 * transaction that authorizes the guardian against the consent and the child account, then the same scoped
 * collection, then an Auth read. Throws CHILD_NOT_FOUND unless `guardianUid` is the child's guardian.
 */
export async function buildChildExport(deps: Pick<ChildrenDeps, "db" | "clock"> & { readonly auth: Pick<ChildrenDeps["auth"], "profile"> }, guardianUid: string, childRef: string): Promise<ChildExportData> {
  const { db } = deps;
  const { childUid, records } = await db.runTransaction(
    async (tx) => {
      const { childUid } = await authorize(tx, deps, guardianUid, childRef);
      return { childUid, records: await collect(tx, deps, childUid, guardianUid) };
    },
    { readOnly: true },
  );
  const authAccount = await deps.auth.profile(childUid);
  return {
    format: "bc-child-export-1" as const,
    childRef,
    authAccount,
    records,
    notIncluded: ["SERVICE_LOGS", "SUPPORT_EMAIL", "CHANGE_RECORD_REPLIES", "OTHER_MEMBERS_ITEM_CONTENT"],
  };
}

export function childrenExportHandler(deps: ChildrenDeps) {
  return async (actor: Actor, data: unknown): Promise<SuccessEnvelope<ChildExportData>> => {
    const request = gate(deps, actor, data);
    const exported = await buildChildExport(deps, actor.uid, request.childRef);
    return successEnvelope(request.opId, toRfc3339(deps.clock.nowMillis()), exported);
  };
}

// ---------------------------------------------------------------------------------------------
// Slice 5 reconciliation (CM-S5-02): the guardian's own request for a support export (T-2)
// ---------------------------------------------------------------------------------------------

/** How long a support export request stays usable by the operator tool. */
export const SUPPORT_REQUEST_TTL_MS = 72 * 3_600_000;
export { SUPPORT_REQUEST_FIELD };

export interface SupportRequestData {
  readonly childRef: string;
  readonly requestRef: string;
  readonly expiresAt: string;
}

/**
 * children.requestSupportExport: the proof the operator tool needs before T-2 exports anything. Only the
 * child's current guardian, with a verified email and a recent sign-in (ID-token auth_time within 5 minutes:
 * control of the account), can create it, and it names one child. The guardian then quotes `requestRef` from
 * the account's email address to support; the tool requires both (and checks guardian authority again).
 * A new request replaces the previous one; `requestRef` alone authorizes nothing (D-S5-6).
 *
 * LEGALLY DEPENDENT, DISABLED IN PRODUCTION: refused with SUPPORT_EXPORT_UNAVAILABLE before anything is parsed,
 * read or written while PARENTAL_EXPORT_SUPPORT_ENABLED is false (L-10).
 */
export function childrenRequestSupportExportHandler(deps: ChildrenDeps) {
  return async (actor: Actor, data: unknown): Promise<SuccessEnvelope<SupportRequestData>> => {
    if (!featuresOf(deps).parentalExportSupport) throw new DomainError("SUPPORT_EXPORT_UNAVAILABLE");
    requireVerifiedEmail(actor);
    const { request } = parseChildRefRequest(data);
    const nowMillis = deps.clock.nowMillis();
    const authTime = actor.authTimeSeconds;
    if (authTime === undefined || !isRecentAuth(authTime, nowMillis)) throw new DomainError("RECENT_SIGN_IN_REQUIRED");
    const { db } = deps;
    const guardianRef = db.doc(paths.user(actor.uid));
    const requestRef = guardianRef.collection("_").doc().id;
    const expiresMillis = nowMillis + SUPPORT_REQUEST_TTL_MS;
    await db.runTransaction(async (tx) => {
      // CM-S5-04: the request names the child account, so deleting that child removes it (scrubChildRecords).
      const { childUid } = await authorize(tx, deps, actor.uid, request.childRef);
      tx.set(
        guardianRef,
        {
          [SUPPORT_REQUEST_FIELD]: {
            requestRef,
            childRef: request.childRef,
            childUid,
            createdAt: Timestamp.fromMillis(nowMillis),
            authTime: Timestamp.fromMillis(authTime * 1000),
            expiresAt: Timestamp.fromMillis(expiresMillis),
          },
        },
        { merge: true },
      );
    });
    return successEnvelope(request.opId, toRfc3339(nowMillis), { childRef: request.childRef, requestRef, expiresAt: toRfc3339(expiresMillis) });
  };
}
