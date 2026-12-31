/**
 * WP-A family participation Slice 4 (spec r7 §11.1, §11.3; CM-WPA-SLICE4-IMPL-01): re-invitation of an
 * existing child or teen account, and the transitions of age group and to adulthood.
 *
 *   children.reinvite       guardian, verified, recent sign-in. A NEW consent bound to the SAME existing child
 *                           account (same guardian; the guardian's current family). Never adopts an account by
 *                           email, never names another guardian (L-6), never creates or changes an Auth account.
 *   children.rejoin         the child, SIGNED IN to their existing account (email_verified): a REJOIN code whose
 *                           consent names this caller's uid. One transaction: membership ACTIVE on both edges,
 *                           code consumed, consent linked. Every failure is SETUP_CODE_INVALID and counts.
 *   children.setAgeGroup    guardian, recent sign-in: 11-12 -> 13-17 only (spec r3 §3.7.3).
 *   children.release        guardian, recent sign-in: the guardian's step of the two-party release (TEEN only).
 *   account.confirmAdult    the young adult's step: the neutral date-of-birth screen in their own session.
 *   account.requestAdulthood  the self path without parental cooperation (RD-6): a waiting period in which the
 *                           guardian can object; an objection or an absent guardian routes to the support path,
 *                           so a guardian can delay the release but never veto it indefinitely.
 *   children.objectAdulthood  guardian, recent sign-in: object during the waiting period (-> SUPPORT_REVIEW).
 *
 * LEGALLY DEPENDENT, DISABLED IN PRODUCTION (persistence/childRecords.ts, FORGE-pinned): the two-party release
 * (ADULTHOOD_RELEASE_ENABLED, L-11) and the self path (ADULTHOOD_SELF_RELEASE_ENABLED, L-11, RD-2). While a flag
 * is off its commands refuse with ADULTHOOD_RELEASE_UNAVAILABLE before reading or writing anything.
 * Re-invitation is a foundation: it is always on, but it needs an enabled consent method, and production
 * enables none (NO_CONSENT_METHODS), so in production it refuses with CONSENT_METHOD_UNAVAILABLE.
 *
 * The date of birth is used only for the verdict inside the request: never stored, logged or returned. A
 * refusal stores nothing about it; only the per-account attempt counter (publicThrottles) changes.
 */
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import type { DocumentSnapshot, Transaction } from "firebase-admin/firestore";
import { successEnvelope } from "../contract/envelope.js";
import type { SuccessEnvelope } from "../contract/envelope.js";
import { DomainError } from "../contract/errors.js";
import { parseChildRefRequest, parseChildReinviteRequest, parseChildRejoinRequest, parseChildSetAgeGroupRequest, parseDateOfBirthRequest } from "../contract/validate.js";
import { ageVerdict } from "../domain/ageScreen.js";
import { assertNotChildAccount, isChildBand } from "../domain/ageBand.js";
import { toRfc3339 } from "../domain/clock.js";
import { isRecentAuth } from "../domain/confirmation.js";
import { assertAccountNotDeleted, deletionRecordRef, REDACTED_UID } from "../persistence/accountDeletion.js";
import {
  ADULTHOOD_WAITING_PERIOD_MS,
  CHILD_GROUP_MIN_RELEASE_MS,
  CONSENT_POLICY_VERSION,
  IMMEDIATE_METHODS,
  PENDING_CONSENT_TTL_MS,
  PRODUCTION_CHILD_FEATURES,
  PUBLIC_LIMITS,
  RELEASE_REQUEST_TTL_MS,
  SETUP_CODE_MAX_FAILURES,
  SETUP_CODE_TTL_MS,
  consumePublicQuota,
  purposeOf,
  setupCodeHash,
  throttleKey,
} from "../persistence/childRecords.js";
import type { ChildFeatures } from "../persistence/childRecords.js";
import { familyLifecycleFrom } from "../persistence/lifecycleStore.js";
import { idempotencyKey, requestHash } from "../persistence/idempotency.js";
import { SCHEMA_VERSION, paths } from "../persistence/paths.js";
import type { ChildrenDeps } from "./children.js";
import { joinableForRejoin, newCodeDoc, reinvitable } from "./children.js";
import type { Actor } from "./familiesCreate.js";
import { gateMemberMutation, idempotencyRecord, newInviteCode, requireVerifiedEmail } from "./familySync.js";
import { MAX_TRANSACTION_ATTEMPTS } from "./lifecycleCommon.js";

const tsMillis = (v: unknown): number | null => (v instanceof Timestamp ? v.toMillis() : null);
const LIVE = ["ACTIVE", "PENDING_VERIFICATION"];

export function featuresOf(deps: { readonly features?: ChildFeatures }): ChildFeatures {
  return deps.features ?? PRODUCTION_CHILD_FEATURES;
}

function storedReplay<T>(idem: DocumentSnapshot | undefined, command: string, hash: string): SuccessEnvelope<T> | null {
  if (!idem?.exists) return null;
  if (idem.get("command") !== command || idem.get("requestHash") !== hash) throw new DomainError("IDEMPOTENCY_KEY_REUSED");
  return JSON.parse(idem.get("responseJson") as string) as SuccessEnvelope<T>;
}

function requireRecent(actor: Actor, nowMillis: number): void {
  if (!isRecentAuth(actor.authTimeSeconds, nowMillis)) throw new DomainError("RECENT_SIGN_IN_REQUIRED");
}

/**
 * The guardian's view of one child, read inside the caller's transaction: the consent (by childRef) must be
 * this guardian's and name a child account that still exists, is a child account, and names this guardian.
 * Anything else is CHILD_NOT_FOUND, whatever the reason (nothing is disclosed).
 */
async function guardianChild(tx: Transaction, deps: ChildrenDeps, guardianUid: string, childRef: string) {
  const { db } = deps;
  const consent = await tx.get(db.doc(paths.consent(childRef)));
  const childUid = consent.get("childUid");
  if (!consent.exists || consent.get("guardianUid") !== guardianUid || typeof childUid !== "string" || childUid === REDACTED_UID) throw new DomainError("CHILD_NOT_FOUND");
  const user = await tx.get(db.doc(paths.user(childUid)));
  if (!user.exists || !isChildBand(user.get("ageBand")) || user.get("guardianUid") !== guardianUid || user.get("accountDeletionRequestedAt") != null) throw new DomainError("CHILD_NOT_FOUND");
  return { consent, user, childUid };
}

// ---------------------------------------------------------------------------------------------
// children.reinvite (spec r7 §11.1, criterion 22)
// ---------------------------------------------------------------------------------------------

export interface ReinviteData {
  readonly childRef: string;
  readonly consentState: "GRANTED" | "PENDING_VERIFICATION";
  /** The rejoin code, shown once to the parent. A committed replay returns null. */
  readonly code: string | null;
  readonly codeExpiresAt: string | null;
}

export function childrenReinviteHandler(deps: ChildrenDeps) {
  const command = "children.reinvite";
  return async (actor: Actor, data: unknown): Promise<SuccessEnvelope<ReinviteData>> => {
    requireVerifiedEmail(actor);
    const { request, raw } = parseChildReinviteRequest(data);
    requireRecent(actor, deps.clock.nowMillis());
    const hash = requestHash(command, raw);
    const { db } = deps;
    const priorRef = db.doc(paths.consent(request.childRef));
    return db.runTransaction(
      async (tx) => {
        const nowMillis = deps.clock.nowMillis();
        const gate = await gateMemberMutation<ReinviteData>(db, tx, actor, command, hash, request, [db.doc(paths.user(actor.uid)), priorRef], nowMillis);
        if (gate.kind === "REPLAY") return gate.response;
        if (gate.family.ownerUid !== actor.uid || gate.member.get("role") !== "OWNER") throw new DomainError("OWNER_REQUIRED");
        assertNotChildAccount(gate.extra[0]?.data());
        const prior = gate.extra[1];
        const childUid = prior?.get("childUid");
        if (!prior?.exists || typeof childUid !== "string" || childUid === REDACTED_UID) throw new DomainError("CHILD_NOT_FOUND");
        const [childUser, record] = await tx.getAll(db.doc(paths.user(childUid)), deletionRecordRef(db, childUid));
        const edges = (await tx.get(db.collection(paths.userMemberships(childUid)))).docs;
        // The same guardian-child relationship, the account still exists, and it is in no family now.
        if (record?.exists || !reinvitable(prior, childUser, edges, actor.uid)) throw new DomainError("CHILD_NOT_FOUND");
        const band = childUser!.get("ageBand");
        if (!isChildBand(band)) throw new DomainError("CHILD_NOT_FOUND");
        // Consent for the new invitation follows the approved method for the CURRENT age group (L-1, L-6).
        const method = deps.consent.methodFor(band);
        if (!deps.consent.enabled.has(method)) throw new DomainError("CONSENT_METHOD_UNAVAILABLE");

        const consentRef = db.collection(paths.consentsCollection).doc();
        const granted = IMMEDIATE_METHODS.has(method);
        const code = granted ? (deps.codeSource ?? newInviteCode)() : null;
        const now = Timestamp.fromMillis(nowMillis);
        tx.create(consentRef, {
          guardianUid: actor.uid,
          familyId: request.familyId,
          familyEpoch: gate.family.familyEpoch,
          ageBand: band,
          childDisplayName: prior.get("childDisplayName") ?? childUser!.get("displayName") ?? null,
          // The account is bound by uid, not by email: a rejoin consent keeps no email hash.
          emailHash: null,
          method,
          state: granted ? "GRANTED" : "PENDING_VERIFICATION",
          policyVersion: CONSENT_POLICY_VERSION,
          evidenceRef: granted ? "IN_APP_DECLARATION" : null,
          createdAt: now,
          expiresAt: granted ? null : Timestamp.fromMillis(nowMillis + PENDING_CONSENT_TTL_MS),
          grantedAt: granted ? now : null,
          withdrawnAt: null,
          childUid,
          purpose: "REJOIN",
          priorConsentId: priorRef.id,
          rejoinedAt: null,
          activeCodeHash: code !== null ? setupCodeHash(code) : null,
          schemaVersion: SCHEMA_VERSION,
        });
        if (code !== null) tx.create(db.doc(paths.childSetupCode(setupCodeHash(code))), newCodeDoc(consentRef.id, request.familyId, actor.uid, nowMillis, { childUid }));
        // The old consent is history. A GRANTED one (membership removed) is closed so only one consent is live.
        tx.update(priorRef, {
          supersededBy: consentRef.id,
          ...(prior.get("state") === "GRANTED" ? { state: "WITHDRAWN", withdrawnAt: now } : {}),
        });
        const base = {
          childRef: consentRef.id,
          consentState: granted ? ("GRANTED" as const) : ("PENDING_VERIFICATION" as const),
          codeExpiresAt: code !== null ? toRfc3339(nowMillis + SETUP_CODE_TTL_MS) : null,
        };
        tx.set(gate.idemRef, idempotencyRecord(actor, command, request.opId, hash, successEnvelope(request.opId, toRfc3339(nowMillis), { ...base, code: null }), nowMillis));
        return successEnvelope(request.opId, toRfc3339(nowMillis), { ...base, code });
      },
      { maxAttempts: MAX_TRANSACTION_ATTEMPTS },
    );
  };
}

// ---------------------------------------------------------------------------------------------
// children.rejoin (spec r7 §11.1, criteria 23-26)
// ---------------------------------------------------------------------------------------------

export interface RejoinData {
  readonly familyId: string;
  readonly familyEpoch: number;
  readonly state: "ACTIVE";
}

type RejoinResult = { readonly kind: "FAIL" } | { readonly kind: "OK"; readonly response: SuccessEnvelope<RejoinData> };

export function childrenRejoinHandler(deps: ChildrenDeps) {
  const command = "children.rejoin";
  return async (actor: Actor, data: unknown): Promise<SuccessEnvelope<RejoinData>> => {
    const { request, raw } = parseChildRejoinRequest(data);
    // Only the account holder, signed in with a verified email, can rejoin (criterion 23).
    requireVerifiedEmail(actor);
    const hash = requestHash(command, raw);
    const { db } = deps;
    const codeRef = db.doc(paths.childSetupCode(setupCodeHash(request.code)));
    const idemRef = db.doc(paths.idempotency(idempotencyKey(actor.uid, request.opId)));
    const result: RejoinResult = await db.runTransaction(
      async (tx): Promise<RejoinResult> => {
        const nowMillis = deps.clock.nowMillis();
        const [idem, code, user] = await tx.getAll(idemRef, codeRef, db.doc(paths.user(actor.uid)));
        const replay = storedReplay<RejoinData>(idem, command, hash);
        if (replay !== null) return { kind: "OK", response: replay };
        await assertAccountNotDeleted(tx, db, actor.uid);
        if (!code?.exists) return { kind: "FAIL" };
        const state = code.get("state");
        const failures = typeof code.get("failedAttempts") === "number" ? (code.get("failedAttempts") as number) : SETUP_CODE_MAX_FAILURES;
        if (state === "DEAD" || failures >= SETUP_CODE_MAX_FAILURES) return { kind: "FAIL" };
        const consentRef = db.doc(paths.consent(String(code.get("consentId"))));
        const familyId = String(code.get("familyId"));
        const [consent, family, guardianMember] = await tx.getAll(consentRef, db.doc(paths.family(familyId)), db.doc(paths.familyMember(familyId, String(code.get("guardianUid")))));
        const members = (await tx.get(db.collection(paths.familyMembers(familyId)))).docs;
        const edges = (await tx.get(db.collection(paths.userMemberships(actor.uid)))).docs;
        const fail = (): RejoinResult => {
          // Every failure on a known code counts, including a code presented by another account (criterion 23).
          tx.update(codeRef, { failedAttempts: failures + 1 });
          return { kind: "FAIL" };
        };
        // A SETUP code never binds an existing account (criterion 25).
        if (purposeOf(code.get("purpose")) !== "REJOIN" || state !== "ISSUED") return fail();
        const expires = tsMillis(code.get("expiresAt"));
        if (expires === null || nowMillis >= expires) return fail();
        if (!consent?.exists || purposeOf(consent.get("purpose")) !== "REJOIN" || consent.get("activeCodeHash") !== codeRef.id || consent.get("rejoinedAt") != null) return fail();
        // The consent names THIS account, and the code agrees: no adoption, no other account (criterion 23).
        if (consent.get("childUid") !== actor.uid || code.get("childUid") !== actor.uid) return fail();
        if (!user?.exists || !isChildBand(user.get("ageBand")) || user.get("guardianUid") !== consent.get("guardianUid")) return fail();
        if (user.get("accountDeletionRequestedAt") != null) return fail();
        if (edges.some((e) => LIVE.includes(String(e.get("state"))))) return fail();
        if (!family || !guardianMember || !joinableForRejoin({ consent, family, guardianMember, members, childUid: actor.uid, nowMillis })) return fail();

        const now = Timestamp.fromMillis(nowMillis);
        const edge = { role: "MEMBER", state: "ACTIVE", joinedAt: now };
        tx.set(db.doc(paths.familyMember(familyId, actor.uid)), edge);
        tx.set(db.doc(paths.userMembership(actor.uid, familyId)), edge);
        tx.update(codeRef, { state: "ACTIVE", consumedAt: now, claim: null });
        tx.update(consentRef, { rejoinedAt: now });
        // Firestore only: the users document follows the live consent. No Auth account is touched (criterion 24).
        tx.update(db.doc(paths.user(actor.uid)), { consentId: consentRef.id });
        const familyEpoch = familyLifecycleFrom(family)?.familyEpoch ?? 0;
        const response = successEnvelope(request.opId, toRfc3339(nowMillis), { familyId, familyEpoch, state: "ACTIVE" as const });
        tx.set(idemRef, idempotencyRecord(actor, command, request.opId, hash, response, nowMillis));
        return { kind: "OK", response };
      },
      { maxAttempts: MAX_TRANSACTION_ATTEMPTS },
    );
    if (result.kind === "FAIL") throw new DomainError("SETUP_CODE_INVALID");
    return result.response;
  };
}

// ---------------------------------------------------------------------------------------------
// children.setAgeGroup (spec r3 §3.7.3, criterion 36)
// ---------------------------------------------------------------------------------------------

export interface SetAgeGroupData {
  readonly childRef: string;
  readonly ageGroup: "TEEN_13_17";
}

export function childrenSetAgeGroupHandler(deps: ChildrenDeps) {
  const command = "children.setAgeGroup";
  return async (actor: Actor, data: unknown): Promise<SuccessEnvelope<SetAgeGroupData>> => {
    if (!featuresOf(deps).ageGroupChange) throw new DomainError("AGE_GROUP_CHANGE_UNAVAILABLE");
    requireVerifiedEmail(actor);
    const { request, raw } = parseChildSetAgeGroupRequest(data);
    requireRecent(actor, deps.clock.nowMillis());
    const hash = requestHash(command, raw);
    const { db } = deps;
    const idemRef = db.doc(paths.idempotency(idempotencyKey(actor.uid, request.opId)));
    return db.runTransaction(
      async (tx) => {
        const nowMillis = deps.clock.nowMillis();
        const idem = await tx.get(idemRef);
        const replay = storedReplay<SetAgeGroupData>(idem, command, hash);
        if (replay !== null) return replay;
        const { consent, user } = await guardianChild(tx, deps, actor.uid, request.childRef);
        if (consent.get("state") !== "GRANTED" || consent.get("supersededBy") != null) throw new DomainError("CONSENT_NOT_GRANTED");
        // 11-12 -> 13-17 only; a teen never moves back, and nothing moves straight to adult (spec r3 §3.7.3).
        if (user.get("ageBand") !== "CHILD_11_12" || consent.get("ageBand") !== "CHILD_11_12") throw new DomainError("AGE_GROUP_CHANGE_REFUSED");
        // CM-S4-01: only on the live consent of a child who is an ACTIVE member now. A child whose family ended,
        // whose access was removed or who has not yet rejoined is under the under-13 retention cascade; changing
        // the group would move them out of it.
        const edges = await tx.get(db.collection(paths.userMemberships(user.id)));
        if (user.get("consentId") !== consent.id || !edges.docs.some((e) => e.get("state") === "ACTIVE")) throw new DomainError("AGE_GROUP_CHANGE_REFUSED");
        const now = Timestamp.fromMillis(nowMillis);
        tx.update(user.ref, {
          ageBand: "TEEN_13_17",
          ageBandSetAt: now,
          // The 5-year guard of the release counts from when the 11-12 group was first set.
          childGroupSetAt: user.get("childGroupSetAt") ?? user.get("ageBandSetAt") ?? consent.get("createdAt") ?? now,
        });
        tx.update(consent.ref, { ageBand: "TEEN_13_17", ageBandChangedAt: now });
        const response = successEnvelope(request.opId, toRfc3339(nowMillis), { childRef: consent.id, ageGroup: "TEEN_13_17" as const });
        tx.set(idemRef, idempotencyRecord(actor, command, request.opId, hash, response, nowMillis));
        return response;
      },
      { maxAttempts: MAX_TRANSACTION_ATTEMPTS },
    );
  };
}

// ---------------------------------------------------------------------------------------------
// Release to adulthood (spec r3 §3.7.3, r7 §11.3, criteria 32-35)
// ---------------------------------------------------------------------------------------------

/** The 5-year guard: an account that was ever 11-12 is not released before 5 years after that group was set. */
function guardPasses(user: DocumentSnapshot, nowMillis: number): boolean {
  if (user.get("ageBand") !== "TEEN_13_17") return false;
  const childGroupSetAt = user.get("childGroupSetAt");
  if (childGroupSetAt === undefined || childGroupSetAt === null) return true;
  const at = tsMillis(childGroupSetAt);
  return at !== null && nowMillis >= at + CHILD_GROUP_MIN_RELEASE_MS;
}

/**
 * The release itself, inside the caller's transaction (after all reads): an ordinary adult account. Restrictions
 * are lifted because they key on `ageBand`; `guardianUid`, `consentId` and the release bookkeeping go; the family
 * membership is unchanged; nothing about a date of birth is written (criterion 34).
 */
/** CM-S4-02: the recorded basis of a release; no value claims independent verification. */
export const ADULTHOOD_BASIS = Object.freeze({
  TWO_PARTY: "GUARDIAN_AND_SELF_DECLARED",
  SELF: "SELF_DECLARED_UNCONTESTED",
  SUPPORT: "SUPPORT_REVIEWED",
} as const);

function writeRelease(tx: Transaction, user: DocumentSnapshot, consent: DocumentSnapshot | null, nowMillis: number, how: "TWO_PARTY" | "SELF" | "SUPPORT", evidenceRef: string | null = null): void {
  const now = Timestamp.fromMillis(nowMillis);
  tx.update(user.ref, {
    ageBand: "ADULT",
    attestedAt: now,
    ageBandSetAt: now,
    guardianUid: FieldValue.delete(),
    consentId: FieldValue.delete(),
    childGroupSetAt: FieldValue.delete(),
    adulthoodRequest: FieldValue.delete(),
    // CM-S4-02: how the release happened. None of these is independently verified adulthood: SELF rests on the
    // young adult's own date of birth and an uncontested waiting period.
    adulthoodBasis: ADULTHOOD_BASIS[how],
    // Slice 5 (T-3): a support release names the operator's verification record (restricted storage), never its content.
    ...(how === "SUPPORT" ? { adulthoodEvidenceRef: evidenceRef } : {}),
  });
  if (consent?.exists && consent.get("state") === "GRANTED") tx.update(consent.ref, { state: "RELEASED", releasedAt: now, releasedBy: how });
}

export interface ReleaseData {
  readonly childRef: string;
  readonly state: "RELEASE_PENDING";
  readonly expiresAt: string;
}

export function childrenReleaseHandler(deps: ChildrenDeps) {
  const command = "children.release";
  return async (actor: Actor, data: unknown): Promise<SuccessEnvelope<ReleaseData>> => {
    if (!featuresOf(deps).adulthoodRelease) throw new DomainError("ADULTHOOD_RELEASE_UNAVAILABLE");
    requireVerifiedEmail(actor);
    const { request, raw } = parseChildRefRequest(data);
    requireRecent(actor, deps.clock.nowMillis());
    const hash = requestHash(command, raw);
    const { db } = deps;
    const idemRef = db.doc(paths.idempotency(idempotencyKey(actor.uid, request.opId)));
    return db.runTransaction(
      async (tx) => {
        const nowMillis = deps.clock.nowMillis();
        const replay = storedReplay<ReleaseData>(await tx.get(idemRef), command, hash);
        if (replay !== null) return replay;
        const { consent, user } = await guardianChild(tx, deps, actor.uid, request.childRef);
        if (consent.get("state") !== "GRANTED" || user.get("consentId") !== consent.id) throw new DomainError("RELEASE_REFUSED");
        // CHILD_11_12 can never be released (criterion 33); the 5-year guard applies to former 11-12 accounts.
        if (!guardPasses(user, nowMillis)) throw new DomainError("RELEASE_REFUSED");
        const expiresAt = nowMillis + RELEASE_REQUEST_TTL_MS;
        tx.update(consent.ref, { releaseRequestedAt: Timestamp.fromMillis(nowMillis), releaseRequestExpiresAt: Timestamp.fromMillis(expiresAt) });
        const response = successEnvelope(request.opId, toRfc3339(nowMillis), { childRef: consent.id, state: "RELEASE_PENDING" as const, expiresAt: toRfc3339(expiresAt) });
        tx.set(idemRef, idempotencyRecord(actor, command, request.opId, hash, response, nowMillis));
        return response;
      },
      { maxAttempts: MAX_TRANSACTION_ATTEMPTS },
    );
  };
}

/** Count one date-of-birth attempt for this account (before the verdict, so refusals count too). */
async function countAttempt(deps: ChildrenDeps, uid: string): Promise<void> {
  await consumePublicQuota(deps.db, deps.clock.nowMillis(), [{ key: throttleKey("adulthood-account", uid), limit: PUBLIC_LIMITS.adulthoodPerAccount }]);
}

export interface ConfirmAdultData {
  readonly ageBand: "ADULT";
}

export function accountConfirmAdultHandler(deps: ChildrenDeps) {
  return async (actor: Actor, data: unknown): Promise<SuccessEnvelope<ConfirmAdultData>> => {
    if (!featuresOf(deps).adulthoodRelease) throw new DomainError("ADULTHOOD_RELEASE_UNAVAILABLE");
    requireVerifiedEmail(actor);
    const request = parseDateOfBirthRequest(data);
    await countAttempt(deps, actor.uid);
    // The verdict only. Nothing about the date is stored, whatever the answer (criterion 33).
    if (ageVerdict(request.dateOfBirth, deps.clock.nowMillis()) !== "ADULT") throw new DomainError("RELEASE_REFUSED");
    const { db } = deps;
    return db.runTransaction(
      async (tx) => {
        const nowMillis = deps.clock.nowMillis();
        await assertAccountNotDeleted(tx, db, actor.uid);
        const user = await tx.get(db.doc(paths.user(actor.uid)));
        const consentId = user.get("consentId");
        if (!user.exists || typeof consentId !== "string") throw new DomainError("RELEASE_REFUSED");
        const consent = await tx.get(db.doc(paths.consent(consentId)));
        // Both parties: the guardian's unexpired step on THIS account's live consent, by the guardian it names.
        const expires = tsMillis(consent.get("releaseRequestExpiresAt"));
        if (!consent.exists || consent.get("state") !== "GRANTED" || consent.get("childUid") !== actor.uid || consent.get("guardianUid") !== user.get("guardianUid")) throw new DomainError("RELEASE_REFUSED");
        if (tsMillis(consent.get("releaseRequestedAt")) === null || expires === null || nowMillis >= expires) throw new DomainError("RELEASE_REFUSED");
        if (!guardPasses(user, nowMillis)) throw new DomainError("RELEASE_REFUSED");
        writeRelease(tx, user, consent, nowMillis, "TWO_PARTY");
        return successEnvelope(request.opId, toRfc3339(nowMillis), { ageBand: "ADULT" as const });
      },
      { maxAttempts: MAX_TRANSACTION_ATTEMPTS },
    );
  };
}

export interface AdulthoodRequestData {
  readonly state: "PENDING" | "SUPPORT_REVIEW";
  readonly completesAt: string | null;
}

/** The self path (RD-6): the teen alone, then a waiting period in which the guardian may object. */
export function accountRequestAdulthoodHandler(deps: ChildrenDeps) {
  return async (actor: Actor, data: unknown): Promise<SuccessEnvelope<AdulthoodRequestData>> => {
    if (!featuresOf(deps).adulthoodSelfRelease) throw new DomainError("ADULTHOOD_RELEASE_UNAVAILABLE");
    requireVerifiedEmail(actor);
    const request = parseDateOfBirthRequest(data);
    await countAttempt(deps, actor.uid);
    if (ageVerdict(request.dateOfBirth, deps.clock.nowMillis()) !== "ADULT") throw new DomainError("RELEASE_REFUSED");
    const { db } = deps;
    return db.runTransaction(
      async (tx) => {
        const nowMillis = deps.clock.nowMillis();
        await assertAccountNotDeleted(tx, db, actor.uid);
        const user = await tx.get(db.doc(paths.user(actor.uid)));
        if (!user.exists || !guardPasses(user, nowMillis)) throw new DomainError("RELEASE_REFUSED");
        const existing = user.get("adulthoodRequest") as { state?: unknown; completesAt?: unknown } | undefined;
        if (existing?.state === "PENDING" || existing?.state === "SUPPORT_REVIEW") {
          const at = tsMillis(existing.completesAt);
          return successEnvelope(request.opId, toRfc3339(nowMillis), { state: existing.state, completesAt: existing.state === "PENDING" && at !== null ? toRfc3339(at) : null });
        }
        // No guardian who could object (deleted guardian: redacted uid): straight to the support path.
        const guardianUid = user.get("guardianUid");
        const guardian = typeof guardianUid === "string" && guardianUid !== REDACTED_UID ? await tx.get(db.doc(paths.user(guardianUid))) : null;
        const noGuardian = guardian === null || !guardian.exists;
        const completesAt = nowMillis + ADULTHOOD_WAITING_PERIOD_MS;
        tx.update(user.ref, {
          adulthoodRequest: {
            state: noGuardian ? "SUPPORT_REVIEW" : "PENDING",
            requestedAt: Timestamp.fromMillis(nowMillis),
            completesAt: noGuardian ? null : Timestamp.fromMillis(completesAt),
            objectedAt: null,
            reason: noGuardian ? "NO_GUARDIAN" : null,
          },
        });
        return successEnvelope(request.opId, toRfc3339(nowMillis), noGuardian ? { state: "SUPPORT_REVIEW" as const, completesAt: null } : { state: "PENDING" as const, completesAt: toRfc3339(completesAt) });
      },
      { maxAttempts: MAX_TRANSACTION_ATTEMPTS },
    );
  };
}

export interface ObjectionData {
  readonly childRef: string;
  readonly adulthoodRequest: "SUPPORT_REVIEW";
}

/**
 * The guardian objects during the waiting period. This does NOT refuse the release: it routes the request to
 * the support path (operator verification under D-DEL-2), so an objection can never be an indefinite veto.
 */
export function childrenObjectAdulthoodHandler(deps: ChildrenDeps) {
  const command = "children.objectAdulthood";
  return async (actor: Actor, data: unknown): Promise<SuccessEnvelope<ObjectionData>> => {
    if (!featuresOf(deps).adulthoodSelfRelease) throw new DomainError("ADULTHOOD_RELEASE_UNAVAILABLE");
    requireVerifiedEmail(actor);
    const { request, raw } = parseChildRefRequest(data);
    requireRecent(actor, deps.clock.nowMillis());
    const hash = requestHash(command, raw);
    const { db } = deps;
    const idemRef = db.doc(paths.idempotency(idempotencyKey(actor.uid, request.opId)));
    return db.runTransaction(
      async (tx) => {
        const nowMillis = deps.clock.nowMillis();
        const replay = storedReplay<ObjectionData>(await tx.get(idemRef), command, hash);
        if (replay !== null) return replay;
        const { consent, user } = await guardianChild(tx, deps, actor.uid, request.childRef);
        const req = user.get("adulthoodRequest") as { state?: unknown; completesAt?: unknown } | undefined;
        const at = tsMillis(req?.completesAt);
        if (req?.state !== "PENDING" || at === null || nowMillis >= at) throw new DomainError("RELEASE_REFUSED");
        // completesAt goes: a request with support is never selected by the completion worker again (MR-RT-1).
        tx.update(user.ref, { "adulthoodRequest.state": "SUPPORT_REVIEW", "adulthoodRequest.completesAt": null, "adulthoodRequest.objectedAt": Timestamp.fromMillis(nowMillis), "adulthoodRequest.reason": "GUARDIAN_OBJECTED" });
        const response = successEnvelope(request.opId, toRfc3339(nowMillis), { childRef: consent.id, adulthoodRequest: "SUPPORT_REVIEW" as const });
        tx.set(idemRef, idempotencyRecord(actor, command, request.opId, hash, response, nowMillis));
        return response;
      },
      { maxAttempts: MAX_TRANSACTION_ATTEMPTS },
    );
  };
}

// ---------------------------------------------------------------------------------------------
// Completion worker and support resolution (self path; disabled with ADULTHOOD_SELF_RELEASE_ENABLED)
// ---------------------------------------------------------------------------------------------

export interface AdulthoodWorkReport {
  readonly selected: number;
  readonly released: number;
  readonly toSupport: number;
  readonly skipped: number;
}

/**
 * Releases every PENDING request whose waiting period has ended without an objection. A guardian who no longer
 * exists routes it to support instead. Typed range query (only Timestamp `completesAt` is selected), revalidated
 * in a transaction that also checks the document's update time. Counts only.
 */
export async function completeAdulthoodRequests(deps: Pick<ChildrenDeps, "db" | "clock" | "features">, limit = 25): Promise<AdulthoodWorkReport> {
  const empty = { selected: 0, released: 0, toSupport: 0, skipped: 0 };
  if (!featuresOf(deps).adulthoodSelfRelease) return empty;
  const { db } = deps;
  const nowMillis = deps.clock.nowMillis();
  const candidates = await db.collection(paths.usersCollection).where("adulthoodRequest.completesAt", "<=", Timestamp.fromMillis(nowMillis)).limit(limit).get();
  let released = 0;
  let toSupport = 0;
  let skipped = 0;
  for (const d of candidates.docs) {
    const outcome = await db.runTransaction(async (tx) => {
      const user = await tx.get(d.ref);
      if (!user.exists || user.updateTime?.toMillis() !== d.updateTime.toMillis()) return "SKIPPED";
      const req = user.get("adulthoodRequest") as { state?: unknown; completesAt?: unknown } | undefined;
      const at = tsMillis(req?.completesAt);
      const now = deps.clock.nowMillis();
      if (at === null || now < at) return "SKIPPED"; // a concurrent change; selected again next tick only if still due
      // D-S5-9 (CM-WPA-SLICE5-REVIEW-01): a due request this worker cannot complete leaves its selection, so it can
      // never hold the page: a non-teen's request no longer applies; a teen's goes to support review.
      if (user.get("ageBand") !== "TEEN_13_17") {
        tx.update(user.ref, { adulthoodRequest: FieldValue.delete() });
        return "SKIPPED";
      }
      if (req?.state !== "PENDING" || !guardPasses(user, now)) {
        tx.update(user.ref, { "adulthoodRequest.state": "SUPPORT_REVIEW", "adulthoodRequest.completesAt": null, "adulthoodRequest.reason": "NOT_COMPLETABLE" });
        return "SUPPORT";
      }
      const guardianUid = user.get("guardianUid");
      const guardian = typeof guardianUid === "string" && guardianUid !== REDACTED_UID ? await tx.get(db.doc(paths.user(guardianUid))) : null;
      const consentId = user.get("consentId");
      const consent = typeof consentId === "string" ? await tx.get(db.doc(paths.consent(consentId))) : null;
      if (guardian === null || !guardian.exists) {
        tx.update(user.ref, { "adulthoodRequest.state": "SUPPORT_REVIEW", "adulthoodRequest.completesAt": null, "adulthoodRequest.reason": "NO_GUARDIAN" });
        return "SUPPORT";
      }
      writeRelease(tx, user, consent, now, "SELF");
      return "RELEASED";
    });
    if (outcome === "RELEASED") released += 1;
    else if (outcome === "SUPPORT") toSupport += 1;
    else skipped += 1;
  }
  return { selected: candidates.size, released, toSupport, skipped };
}

export type SupportDecision = "RELEASE" | "DECLINE";
/** The opaque operator reference format shared with ops/recordConsent.ts. */
export const EVIDENCE_REF = /^[A-Za-z0-9_-]{8,64}$/;
export type SupportOutcome = "RELEASED" | "DECLINED" | "NOT_IN_REVIEW" | "UNAVAILABLE";

/**
 * Operator resolution of a SUPPORT_REVIEW request, after verification outside the app (D-DEL-2). RELEASE applies
 * the same release; DECLINE clears the request (the teen may ask again). Never stores the date of birth or the
 * operator's evidence here (the evidence stays in restricted storage, as recordConsent).
 */
export async function resolveAdulthoodSupport(
  deps: Pick<ChildrenDeps, "db" | "clock" | "features">,
  uid: string,
  decision: SupportDecision,
  evidenceRef: string,
  operationId: string | null = null,
  /** CM-WPA-OPS-01: called before any write is queued, in every transaction attempt. */
  onWriteQueued: (() => void) | null = null,
): Promise<SupportOutcome> {
  if (!featuresOf(deps).adulthoodSelfRelease) return "UNAVAILABLE";
  // CM-S4-02 / Slice 5: a support decision always rests on the operator's own verification record, never on the
  // self-declared date of birth or the elapsed waiting period alone.
  if (!EVIDENCE_REF.test(evidenceRef)) throw new Error("evidenceRef must be an opaque reference (8-64 of A-Z a-z 0-9 _ -)");
  const { db } = deps;
  return db.runTransaction(async (tx) => {
    const user = await tx.get(db.doc(paths.user(uid)));
    const req = user.get("adulthoodRequest") as { state?: unknown } | undefined;
    if (!user.exists || req?.state !== "SUPPORT_REVIEW" || user.get("ageBand") !== "TEEN_13_17") return "NOT_IN_REVIEW";
    const consentId = user.get("consentId");
    const consent = typeof consentId === "string" ? await tx.get(db.doc(paths.consent(consentId))) : null;
    const now = deps.clock.nowMillis();
    // CM-S5-01: the operator tool's journal id goes with the decision, so the tool can read back its own write.
    const op = operationId !== null ? { adulthoodOperationId: operationId } : {};
    onWriteQueued?.();
    if (decision === "DECLINE" || !guardPasses(user, now)) {
      tx.update(user.ref, { adulthoodRequest: FieldValue.delete(), ...op });
      return "DECLINED";
    }
    writeRelease(tx, user, consent, now, "SUPPORT", evidenceRef);
    if (operationId !== null) tx.update(user.ref, op);
    return "RELEASED";
  });
}
