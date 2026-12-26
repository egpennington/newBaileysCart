/**
 * WP-A family participation Slice 1 (spec r3 §3.1, §3.3-§3.9): child accounts created by the server
 * after parental consent. Backend only; no Android, no hosted change, no email sender.
 *
 *   children.invite    guardian: the five inputs (name, authorized email, age group, guardian declaration,
 *                      consent step). Creates the consent record; when the consent method is immediate and
 *                      enabled, also a setup code shown once to the parent.
 *   children.issueCode guardian: a new setup code for a GRANTED, not yet redeemed consent; kills the old one.
 *   children.redeem    UNAUTHENTICATED (the child has no account yet): code + authorized email + password.
 *                      Claim (lease) -> Admin createUser (emailVerified false) -> membership
 *                      PENDING_VERIFICATION. Returns only `{state}`.
 *   children.activate  the child, signed in with a token whose email_verified is true: membership ACTIVE.
 *   children.list      guardian: their children (opaque childRef, name, age group, states).
 *   children.withdraw  guardian, recent sign-in: one revocation transaction, then refresh tokens revoked.
 *   children.delete    guardian, recent sign-in: withdrawal, then the existing account deletion on the
 *                      child's behalf (accountDelete.ts revocation, durable record, worker). Under-13 only
 *                      in Slice 1: a guardian's authority over a teen account is legal L-6.
 *
 * Consent methods: none is enabled in production (persistence/childRecords.ts NO_CONSENT_METHODS), so
 * children.invite refuses with CONSENT_METHOD_UNAVAILABLE and writes nothing until counsel approves a method.
 *
 * Legal-dependent behaviour NOT finalized here (PL CM-WPA-FAMILY-IMPL-01): automatic deletion of an
 * under-13 account on withdrawal or removal, retention sweeps (RD-3, RD-4, RD-8), adoption of an inert
 * account (L-4; redemption refuses on any existing account), parental export scope (L-10), and the
 * transition to adulthood (L-11). Each fails closed: no access, no new collection.
 */
import { Timestamp } from "firebase-admin/firestore";
import type { DocumentReference, DocumentSnapshot, Firestore, Transaction } from "firebase-admin/firestore";
import type { PublicContext } from "../callable/adapter.js";
import { successEnvelope } from "../contract/envelope.js";
import type { SuccessEnvelope } from "../contract/envelope.js";
import { DomainError } from "../contract/errors.js";
import {
  parseChildActivateRequest,
  parseChildInviteRequest,
  parseChildRedeemRequest,
  parseChildRefRequest,
  parseChildrenListRequest,
} from "../contract/validate.js";
import type { ChildAgeGroup } from "../contract/validate.js";
import { assertNotChildAccount, isChildBand } from "../domain/ageBand.js";
import type { ChildBand } from "../domain/ageBand.js";
import type { Clock } from "../domain/clock.js";
import { toRfc3339 } from "../domain/clock.js";
import { isRecentAuth } from "../domain/confirmation.js";
import { accessModeFor } from "../domain/family.js";
import { idempotencyKey, requestHash } from "../persistence/idempotency.js";
import {
  CONSENT_POLICY_VERSION,
  IMMEDIATE_METHODS,
  PENDING_CONSENT_TTL_MS,
  PUBLIC_LIMITS,
  REDEEM_LEASE_MS,
  SETUP_CODE_MAX_FAILURES,
  SETUP_CODE_TTL_MS,
  consumePublicQuota,
  emailHashOf,
  emailMatches,
  newServerUid,
  setupCodeHash,
  throttleKey,
} from "../persistence/childRecords.js";
import type { ChildFeatures, ConsentPolicy, ServerAuthPort, SetupCodePurpose } from "../persistence/childRecords.js";
import { purposeOf } from "../persistence/childRecords.js";
import { assertAccountNotDeleted } from "../persistence/accountDeletion.js";
import type { KeyRing } from "../eligibility/keys.js";
import { loadChildEmailKeys } from "../persistence/childRecords.js";
import { familyLifecycleFrom } from "../persistence/lifecycleStore.js";
import { SCHEMA_VERSION, paths } from "../persistence/paths.js";
import type { AccountDeleteDeps } from "./accountDelete.js";
import { REDACTED_UID, deletionRecordRef, pendingRecordDoc } from "../persistence/accountDeletion.js";
import type { DeletionStep } from "../persistence/accountDeletion.js";
import { processAccountDeletion } from "../workers/deletionWorkers.js";
import type { Actor } from "./familiesCreate.js";
import { FAMILY_MEMBER_CAPACITY, gateMemberMutation, idempotencyRecord, newInviteCode, requireVerifiedEmail } from "./familySync.js";
import { MAX_TRANSACTION_ATTEMPTS } from "./lifecycleCommon.js";

/** Slice 1: the bands whose account a guardian may delete. Teens await legal L-6 (PL: "not finalized"). */
export const GUARDIAN_DELETE_BANDS: ReadonlySet<ChildBand> = new Set(["CHILD_11_12"]);

export interface ChildrenDeps {
  readonly db: Firestore;
  readonly clock: Clock;
  /** Which consent methods are enabled. Production: NO_CONSENT_METHODS (index.ts; FORGE-pinned). */
  readonly consent: ConsentPolicy;
  /** The dedicated child-email keyring (D1). Required: without it every child command fails closed. */
  readonly childEmailKeys?: () => KeyRing;
  readonly auth: ServerAuthPort;
  /** The existing account-deletion worker's Auth port (children.delete). `provider` is kept for wiring parity. */
  readonly deletion?: Omit<AccountDeleteDeps, "db" | "clock">;
  /** Test seam: fails the deletion cleanup before a step (interruption recovery). Never set in production. */
  readonly deletionFailBefore?: (step: DeletionStep | "finalize") => void;
  /** Test seam: replaces the random setup code. Never set in production wiring (index.ts). */
  readonly codeSource?: () => string;
  /** Test seam: runs between the claim and createUser in children.redeem (fault injection). */
  readonly afterClaim?: () => Promise<void>;
  /** Test seam: runs between createUser and the commit transaction in children.redeem. */
  readonly afterCreate?: () => Promise<void>;
  /**
   * WP-A Slice 4: the legally dependent features. Omitted = PRODUCTION_CHILD_FEATURES (all off; index.ts
   * never sets it). Tests inject synthetic values only.
   */
  readonly features?: ChildFeatures;
}

function keyRing(deps: { readonly childEmailKeys?: () => KeyRing }): KeyRing {
  return loadChildEmailKeys(deps.childEmailKeys);
}

const tsMillis = (v: unknown): number | null => (v instanceof Timestamp ? v.toMillis() : null);

function storedReplay<T>(idem: DocumentSnapshot | undefined, command: string, hash: string): SuccessEnvelope<T> | null {
  if (!idem?.exists) return null;
  if (idem.get("command") !== command || idem.get("requestHash") !== hash) throw new DomainError("IDEMPOTENCY_KEY_REUSED");
  return JSON.parse(idem.get("responseJson") as string) as SuccessEnvelope<T>;
}

export function newCodeDoc(consentId: string, familyId: string, guardianUid: string, nowMillis: number, rejoin?: { readonly childUid: string }) {
  return {
    consentId,
    familyId,
    guardianUid,
    // Slice 4: a REJOIN code names the existing child account from the start (children.rejoin), so the
    // child's deletion scrub kills it too; a SETUP code learns its childUid at redemption.
    purpose: (rejoin !== undefined ? "REJOIN" : "SETUP") as SetupCodePurpose,
    state: "ISSUED",
    deadReason: null,
    failedAttempts: 0,
    claim: null,
    childUid: rejoin?.childUid ?? null,
    createdAt: Timestamp.fromMillis(nowMillis),
    expiresAt: Timestamp.fromMillis(nowMillis + SETUP_CODE_TTL_MS),
    schemaVersion: SCHEMA_VERSION,
  };
}

/**
 * The family checks shared by redemption and activation (spec r3 §3.6 "Bound to the child and the family"):
 * consent GRANTED, the guardian still the family's owner with an ACTIVE membership, the family ACTIVE and
 * READ_WRITE (D-ELIG-3), the familyEpoch unchanged since the invitation, and room in the family.
 * Returns false instead of throwing, so the caller can give its single generic answer.
 */
function joinable(input: {
  readonly consent: DocumentSnapshot;
  readonly family: DocumentSnapshot;
  readonly guardianMember: DocumentSnapshot;
  readonly members: readonly DocumentSnapshot[];
  readonly childUid: string | null;
  readonly nowMillis: number;
}): boolean {
  const { consent, nowMillis } = input;
  if (!consent.exists || consent.get("state") !== "GRANTED") return false;
  const family = familyLifecycleFrom(input.family);
  if (family === null || family.lifecycleState !== "ACTIVE") return false;
  if (family.ownerUid !== consent.get("guardianUid") || family.familyEpoch !== consent.get("familyEpoch")) return false;
  if (!input.guardianMember.exists || input.guardianMember.get("state") !== "ACTIVE" || input.guardianMember.get("role") !== "OWNER") return false;
  const access = accessModeFor({ lifecycleState: family.lifecycleState, trialEndsAtMillis: tsMillis(input.family.get("trialEndsAt")) }, nowMillis);
  if (access !== "READ_WRITE") return false;
  const occupied = input.members.filter((m) => m.id !== input.childUid && ["ACTIVE", "PENDING_VERIFICATION"].includes(String(m.get("state")))).length;
  return occupied < FAMILY_MEMBER_CAPACITY;
}

/** Slice 4: children.rejoin applies exactly the same family checks (spec r7 §11.1 "the family checks of §3.6"). */
export const joinableForRejoin = joinable;

// ---------------------------------------------------------------------------------------------
// children.invite
// ---------------------------------------------------------------------------------------------

export interface ChildInviteData {
  readonly childRef: string;
  readonly consentState: "GRANTED" | "PENDING_VERIFICATION";
  /** Shown once to the parent. A committed replay returns null (as invites.create). */
  readonly code: string | null;
  readonly codeExpiresAt: string | null;
}

export function childrenInviteHandler(deps: ChildrenDeps) {
  const command = "children.invite";
  return async (actor: Actor, data: unknown): Promise<SuccessEnvelope<ChildInviteData>> => {
    requireVerifiedEmail(actor);
    const { request, raw } = parseChildInviteRequest(data);
    const hash = requestHash(command, raw);
    const band: ChildAgeGroup = request.ageGroup;
    const method = deps.consent.methodFor(band);
    // Fail closed before anything is read or written: no unapproved consent method is ever used.
    if (!deps.consent.enabled.has(method)) throw new DomainError("CONSENT_METHOD_UNAVAILABLE");
    const ring = keyRing(deps);
    const { db } = deps;

    return db.runTransaction(
      async (tx) => {
        const nowMillis = deps.clock.nowMillis();
        const gate = await gateMemberMutation<ChildInviteData>(db, tx, actor, command, hash, request, [db.doc(paths.user(actor.uid))], nowMillis);
        if (gate.kind === "REPLAY") return gate.response;
        if (gate.family.ownerUid !== actor.uid || gate.member.get("role") !== "OWNER") throw new DomainError("OWNER_REQUIRED");
        assertNotChildAccount(gate.extra[0]?.data());

        const consentRef = db.collection(paths.consentsCollection).doc();
        const granted = IMMEDIATE_METHODS.has(method);
        const code = granted ? (deps.codeSource ?? newInviteCode)() : null;
        const now = Timestamp.fromMillis(nowMillis);
        tx.create(consentRef, {
          guardianUid: actor.uid,
          familyId: request.familyId,
          familyEpoch: gate.family.familyEpoch,
          ageBand: band,
          childDisplayName: request.childName,
          emailHash: emailHashOf(ring, request.email),
          method,
          state: granted ? "GRANTED" : "PENDING_VERIFICATION",
          policyVersion: CONSENT_POLICY_VERSION,
          evidenceRef: granted ? "IN_APP_DECLARATION" : null,
          createdAt: now,
          expiresAt: granted ? null : Timestamp.fromMillis(nowMillis + PENDING_CONSENT_TTL_MS),
          grantedAt: granted ? now : null,
          withdrawnAt: null,
          childUid: null,
          activeCodeHash: code !== null ? setupCodeHash(code) : null,
          schemaVersion: SCHEMA_VERSION,
        });
        if (code !== null) tx.create(db.doc(paths.childSetupCode(setupCodeHash(code))), newCodeDoc(consentRef.id, request.familyId, actor.uid, nowMillis));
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
// children.issueCode (reissue)
// ---------------------------------------------------------------------------------------------

export interface IssueCodeData {
  readonly childRef: string;
  readonly code: string | null;
  readonly codeExpiresAt: string;
}

export function childrenIssueCodeHandler(deps: ChildrenDeps) {
  const command = "children.issueCode";
  return async (actor: Actor, data: unknown): Promise<SuccessEnvelope<IssueCodeData>> => {
    requireVerifiedEmail(actor);
    const { request, raw } = parseChildRefRequest(data);
    const hash = requestHash(command, raw);
    const { db } = deps;
    const idemRef = db.doc(paths.idempotency(idempotencyKey(actor.uid, request.opId)));
    const consentRef = db.doc(paths.consent(request.childRef));

    return db.runTransaction(
      async (tx) => {
        const nowMillis = deps.clock.nowMillis();
        const [idem, consent] = await tx.getAll(idemRef, consentRef);
        if (!consent?.exists || consent.get("guardianUid") !== actor.uid) throw new DomainError("CHILD_NOT_FOUND");
        const replay = storedReplay<IssueCodeData>(idem, command, hash);
        if (replay !== null) return replay;
        if (consent.get("state") !== "GRANTED") throw new DomainError("CONSENT_NOT_GRANTED");
        // Slice 4: a REJOIN consent names the child from the start; it is "used" once the child has rejoined.
        const purpose = purposeOf(consent.get("purpose"));
        if (purpose === "MALFORMED") throw new DomainError("INTERNAL");
        const rejoinChild = purpose === "REJOIN" ? consent.get("childUid") : null;
        if (purpose === "REJOIN" ? typeof rejoinChild !== "string" || consent.get("rejoinedAt") != null : consent.get("childUid") !== null) throw new DomainError("ALREADY_MEMBER");
        const familyId = consent.get("familyId") as string;
        const oldHash = consent.get("activeCodeHash");
        const [familySnap, me, old] = await tx.getAll(
          db.doc(paths.family(familyId)),
          db.doc(paths.familyMember(familyId, actor.uid)),
          db.doc(paths.childSetupCode(typeof oldHash === "string" ? oldHash : "none")),
        );
        const family = familyLifecycleFrom(familySnap);
        if (family === null || !me?.exists) throw new DomainError("NOT_FOUND");
        if (me.get("state") !== "ACTIVE") throw new DomainError("MEMBERSHIP_REVOKED");
        if (family.ownerUid !== actor.uid) throw new DomainError("OWNER_REQUIRED");
        if (family.familyEpoch !== consent.get("familyEpoch")) throw new DomainError("STALE_EPOCH_REJECTED");
        if (family.lifecycleState !== "ACTIVE") throw new DomainError("NOT_FOUND");

        const code = (deps.codeSource ?? newInviteCode)();
        const codeHash = setupCodeHash(code);
        if (old?.exists && old.get("state") !== "DEAD") tx.update(old.ref, { state: "DEAD", deadReason: "REISSUED", claim: null });
        tx.create(db.doc(paths.childSetupCode(codeHash)), newCodeDoc(consentRef.id, familyId, actor.uid, nowMillis, typeof rejoinChild === "string" ? { childUid: rejoinChild } : undefined));
        tx.update(consentRef, { activeCodeHash: codeHash });
        const base = { childRef: consentRef.id, codeExpiresAt: toRfc3339(nowMillis + SETUP_CODE_TTL_MS) };
        tx.set(idemRef, idempotencyRecord(actor, command, request.opId, hash, successEnvelope(request.opId, toRfc3339(nowMillis), { ...base, code: null }), nowMillis));
        return successEnvelope(request.opId, toRfc3339(nowMillis), { ...base, code });
      },
      { maxAttempts: MAX_TRANSACTION_ATTEMPTS },
    );
  };
}

// ---------------------------------------------------------------------------------------------
// children.redeem (unauthenticated)
// ---------------------------------------------------------------------------------------------

export interface RedeemData {
  readonly state: "PENDING_VERIFICATION";
}

type ClaimResult =
  | { readonly kind: "FAIL" } // counted (or not) and committed; answer SETUP_CODE_INVALID
  | { readonly kind: "DONE" } // the same opId already finished: replay
  | { readonly kind: "CLAIMED"; readonly uid: string; readonly consentId: string };

export function childrenRedeemHandler(deps: ChildrenDeps) {
  const { db } = deps;
  const invalid = () => new DomainError("SETUP_CODE_INVALID");

  /** Release a claim this opId holds (no failure counted): used when the redemption cannot finish. */
  async function release(codeRef: DocumentReference, opId: string, uid: string): Promise<void> {
    await db.runTransaction(async (tx) => {
      const code = await tx.get(codeRef);
      const claim = code.get("claim") as { opId?: unknown; uid?: unknown } | null | undefined;
      if (code.exists && code.get("state") === "CLAIMED" && claim?.opId === opId && claim.uid === uid) tx.update(codeRef, { state: "ISSUED", claim: null });
    });
  }

  /**
   * CM-WPA-SLICE1-REVIEW-01 (race cleanup): may the Auth account at `uid` be deleted as this claim's orphan?
   * Only if ALL hold: the uid is the claim's server-generated uid; the account's email matches the claim's
   * keyed email hash; it was created at or after the claim (allowing 5 s of clock skew); and nothing was ever
   * committed for it (no users document, no membership edge). A pre-existing or unrelated account fails at
   * least one condition and is never deleted. An email conflict never reaches here: createUser refused it,
   * so no account was created under the claim's uid.
   */
  async function orphanOfClaim(uid: string, claim: { readonly emailHash?: unknown; readonly claimedAt?: unknown }, ring: ReturnType<typeof keyRing>): Promise<"ABSENT" | "ORPHAN" | "NOT_OURS"> {
    const acct = await deps.auth.lookup(uid);
    if (acct === null) return "ABSENT";
    const claimedAt = tsMillis(claim.claimedAt);
    if (claimedAt === null || acct.createdAtMillis < claimedAt - 5_000 || !emailMatches(ring, claim.emailHash, acct.email)) return "NOT_OURS";
    if ((await db.doc(paths.user(uid)).get()).exists) return "NOT_OURS";
    if (!(await db.collection(paths.userMemberships(uid)).limit(1).get()).empty) return "NOT_OURS";
    return "ORPHAN";
  }

  /**
   * Spec r3 §3.6 lease expiry: a claim held by another opId whose lease has passed. If the claimant's
   * account was never created, the claim is simply released. If it was created (another person chose
   * that password) but never committed, that orphan is deleted and only then released: it is never
   * activated for a different claimant. If an account exists under the claim's uid that is NOT provably
   * this claim's orphan, nothing is deleted and the claim stays (fail closed; the parent can reissue).
   */
  async function recoverExpiredClaim(codeRef: DocumentReference, nowMillis: number, ring: ReturnType<typeof keyRing>): Promise<void> {
    const code = await codeRef.get();
    const claim = code.get("claim") as { opId?: unknown; uid?: unknown; leaseUntil?: unknown; emailHash?: unknown; claimedAt?: unknown } | null | undefined;
    if (!code.exists || code.get("state") !== "CLAIMED" || typeof claim?.uid !== "string") return;
    const lease = tsMillis(claim.leaseUntil);
    if (lease === null || nowMillis < lease) return;
    const orphanUid = claim.uid;
    const verdict = await orphanOfClaim(orphanUid, claim, ring);
    if (verdict === "NOT_OURS") return;
    if (verdict === "ORPHAN") await deps.auth.remove(orphanUid);
    await db.runTransaction(async (tx) => {
      const again = await tx.get(codeRef);
      const c = again.get("claim") as { uid?: unknown } | null | undefined;
      if (again.exists && again.get("state") === "CLAIMED" && c?.uid === orphanUid) tx.update(codeRef, { state: "ISSUED", claim: null });
    });
  }

  return async (ctx: PublicContext, data: unknown): Promise<SuccessEnvelope<RedeemData>> => {
    const request = parseChildRedeemRequest(data);
    const ring = keyRing(deps);
    const emailHash = emailHashOf(ring, request.email);
    await consumePublicQuota(db, deps.clock.nowMillis(), [
      { key: throttleKey("redeem-email", emailHash), limit: PUBLIC_LIMITS.redeemPerEmail },
      ...(ctx.source !== null ? [{ key: throttleKey("redeem-source", ctx.source), limit: PUBLIC_LIMITS.redeemPerSource }] : []),
    ]);
    const codeRef = db.doc(paths.childSetupCode(setupCodeHash(request.code)));
    const answer = () => successEnvelope(request.opId, toRfc3339(deps.clock.nowMillis()), { state: "PENDING_VERIFICATION" as const });
    await recoverExpiredClaim(codeRef, deps.clock.nowMillis(), ring);

    // ---- 1. claim (write-ahead: opId, keyed email hash, pre-generated uid, lease; never a credential) ----
    const claimed: ClaimResult = await db.runTransaction(
      async (tx: Transaction): Promise<ClaimResult> => {
        const nowMillis = deps.clock.nowMillis();
        const code = await tx.get(codeRef);
        if (!code.exists) return { kind: "FAIL" };
        const consentId = code.get("consentId") as string;
        const familyId = code.get("familyId") as string;
        const [consent, family, guardianMember] = await tx.getAll(
          db.doc(paths.consent(consentId)),
          db.doc(paths.family(familyId)),
          db.doc(paths.familyMember(familyId, String(code.get("guardianUid")))),
        );
        const members = (await tx.get(db.collection(paths.familyMembers(familyId)))).docs;
        const claim = code.get("claim") as { opId?: unknown; uid?: unknown; leaseUntil?: unknown } | null;
        const state = code.get("state");
        const failures = typeof code.get("failedAttempts") === "number" ? (code.get("failedAttempts") as number) : SETUP_CODE_MAX_FAILURES;
        const fail = (): ClaimResult => {
          // Every failure on a known code counts; the code locks at SETUP_CODE_MAX_FAILURES.
          if (state !== "DEAD") tx.update(codeRef, { failedAttempts: failures + 1 });
          return { kind: "FAIL" };
        };
        // Same opId that already committed: replay the answer, change nothing (no password change).
        if ((state === "PENDING_VERIFICATION" || state === "ACTIVE") && claim?.opId === request.opId && emailMatches(ring, consent?.get("emailHash"), request.email)) {
          return { kind: "DONE" };
        }
        if (state === "DEAD" || failures >= SETUP_CODE_MAX_FAILURES) return { kind: "FAIL" };
        // Slice 4 (criterion 25): a REJOIN code never creates an account; it is a counted failure here.
        if (purposeOf(code.get("purpose")) !== "SETUP") return fail();
        const expires = tsMillis(code.get("expiresAt"));
        if (expires === null || nowMillis >= expires) return fail();
        if (!consent?.exists || consent.get("activeCodeHash") !== codeRef.id || consent.get("childUid") !== null) return fail();
        if (!emailMatches(ring, consent.get("emailHash"), request.email)) return fail();
        if (!family || !guardianMember || !joinable({ consent, family, guardianMember, members, childUid: null, nowMillis })) return fail();
        if (state === "CLAIMED") {
          // Only the claimant's own opId may continue during the lease (spec r3 §3.6, CM-FAM-03).
          if (claim?.opId !== request.opId || typeof claim.uid !== "string") return fail();
          return { kind: "CLAIMED", uid: claim.uid, consentId };
        }
        if (state !== "ISSUED") return fail();
        const uid = newServerUid();
        tx.update(codeRef, {
          state: "CLAIMED",
          claim: { opId: request.opId, emailHash, uid, claimedAt: Timestamp.fromMillis(nowMillis), leaseUntil: Timestamp.fromMillis(nowMillis + REDEEM_LEASE_MS) },
        });
        return { kind: "CLAIMED", uid, consentId };
      },
      { maxAttempts: MAX_TRANSACTION_ATTEMPTS },
    );
    if (claimed.kind === "DONE") return answer();
    if (claimed.kind === "FAIL") throw invalid();
    await deps.afterClaim?.();

    // ---- 2. the account (Admin SDK; emailVerified false; the password is used here only) ----
    const outcome = await deps.auth.create({ uid: claimed.uid, email: request.email, password: request.password });
    if (outcome === "EMAIL_EXISTS") {
      // Spec r3 §3.3: a pre-existing account is never taken over or deleted. Adoption of an inert account
      // awaits legal L-4, so Slice 1 refuses every conflict; the code is not consumed.
      await release(codeRef, request.opId, claimed.uid);
      throw invalid();
    }
    if (outcome === "UID_EXISTS") {
      // D2 (CM-WPA-SLICE1-REVIEW-01): continue only if the existing account is provably the one this same
      // redemption created earlier (same email hash, created after the claim, nothing committed for it).
      // Anything else is not ours: nothing is changed or deleted, and the claim is released.
      const claimNow = (await codeRef.get()).get("claim") as { opId?: unknown; uid?: unknown; emailHash?: unknown; claimedAt?: unknown } | null;
      const ours = claimNow?.opId === request.opId && claimNow.uid === claimed.uid && (await orphanOfClaim(claimed.uid, claimNow, ring)) === "ORPHAN";
      if (!ours || (await deps.auth.emailOf(claimed.uid)) !== request.email) {
        await release(codeRef, request.opId, claimed.uid);
        throw invalid();
      }
    }
    await deps.afterCreate?.();

    // ---- 3. commit: child record, membership PENDING_VERIFICATION on both edges, code consumed ----
    const committed = await db.runTransaction(
      async (tx) => {
        const nowMillis = deps.clock.nowMillis();
        const code = await tx.get(codeRef);
        const claim = code.get("claim") as { opId?: unknown; uid?: unknown } | null;
        if (!code.exists || code.get("state") !== "CLAIMED" || claim?.opId !== request.opId || claim.uid !== claimed.uid) return false;
        const familyId = code.get("familyId") as string;
        const consentRef = db.doc(paths.consent(claimed.consentId));
        const [consent, family, guardianMember, userSnap] = await tx.getAll(
          consentRef,
          db.doc(paths.family(familyId)),
          db.doc(paths.familyMember(familyId, String(code.get("guardianUid")))),
          db.doc(paths.user(claimed.uid)),
        );
        const members = (await tx.get(db.collection(paths.familyMembers(familyId)))).docs;
        if (!consent || !family || !guardianMember || userSnap?.exists) return false;
        if (consent.get("activeCodeHash") !== codeRef.id || consent.get("childUid") !== null) return false;
        if (!joinable({ consent, family, guardianMember, members, childUid: null, nowMillis })) return false;
        const band = consent.get("ageBand");
        if (!isChildBand(band)) return false;
        const now = Timestamp.fromMillis(nowMillis);
        tx.create(db.doc(paths.user(claimed.uid)), {
          ageBand: band,
          ageBandSetAt: consent.get("createdAt") ?? now,
          guardianUid: consent.get("guardianUid"),
          consentId: consentRef.id,
          displayName: consent.get("childDisplayName"),
          schemaVersion: SCHEMA_VERSION,
        });
        const edge = { role: "MEMBER", state: "PENDING_VERIFICATION", joinedAt: now };
        tx.set(db.doc(paths.familyMember(familyId, claimed.uid)), edge);
        tx.set(db.doc(paths.userMembership(claimed.uid, familyId)), edge);
        tx.update(codeRef, { state: "PENDING_VERIFICATION", childUid: claimed.uid, consumedAt: now });
        tx.update(consentRef, { childUid: claimed.uid });
        return true;
      },
      { maxAttempts: MAX_TRANSACTION_ATTEMPTS },
    );
    if (!committed) {
      // The family or consent changed under us. The account under the claim's uid is deleted only if it is
      // provably this redemption's orphan (orphanOfClaim); the claim is then released.
      const claimNow = (await codeRef.get()).get("claim") as { opId?: unknown; uid?: unknown; emailHash?: unknown; claimedAt?: unknown } | null;
      if (claimNow?.opId === request.opId && claimNow.uid === claimed.uid && (await orphanOfClaim(claimed.uid, claimNow, ring)) === "ORPHAN") {
        await deps.auth.remove(claimed.uid);
      }
      await release(codeRef, request.opId, claimed.uid);
      throw invalid();
    }
    return answer();
  };
}

// ---------------------------------------------------------------------------------------------
// children.activate
// ---------------------------------------------------------------------------------------------

export interface ActivateData {
  readonly familyId: string;
  readonly familyEpoch: number;
  readonly state: "ACTIVE";
}

export function childrenActivateHandler(deps: ChildrenDeps) {
  return async (actor: Actor, data: unknown): Promise<SuccessEnvelope<ActivateData>> => {
    const request = parseChildActivateRequest(data);
    // Spec r3 §3.4: only a token whose email_verified is true (the verification link) activates.
    requireVerifiedEmail(actor);
    const { db } = deps;
    return db.runTransaction(
      async (tx) => {
        const nowMillis = deps.clock.nowMillis();
        await assertAccountNotDeleted(tx, db, actor.uid);
        const user = await tx.get(db.doc(paths.user(actor.uid)));
        const consentId = user.get("consentId");
        if (!user.exists || !isChildBand(user.get("ageBand")) || typeof consentId !== "string") throw new DomainError("NOT_FOUND");
        const consent = await tx.get(db.doc(paths.consent(consentId)));
        if (!consent.exists || consent.get("childUid") !== actor.uid) throw new DomainError("NOT_FOUND");
        if (consent.get("state") !== "GRANTED") throw new DomainError("MEMBERSHIP_REVOKED");
        const familyId = consent.get("familyId") as string;
        const memberRef = db.doc(paths.familyMember(familyId, actor.uid));
        const edgeRef = db.doc(paths.userMembership(actor.uid, familyId));
        const codeHash = consent.get("activeCodeHash");
        const [family, guardianMember, member, edge, code] = await tx.getAll(
          db.doc(paths.family(familyId)),
          db.doc(paths.familyMember(familyId, String(consent.get("guardianUid")))),
          memberRef,
          edgeRef,
          db.doc(paths.childSetupCode(typeof codeHash === "string" ? codeHash : "none")),
        );
        const members = (await tx.get(db.collection(paths.familyMembers(familyId)))).docs;
        const familyEpoch = familyLifecycleFrom(family)?.familyEpoch ?? 0;
        const response = successEnvelope(request.opId, toRfc3339(nowMillis), { familyId, familyEpoch, state: "ACTIVE" as const });
        if (member?.get("state") === "ACTIVE") return response; // already active: idempotent
        if (member?.get("state") !== "PENDING_VERIFICATION") throw new DomainError("MEMBERSHIP_REVOKED");
        if (!family || !guardianMember || !joinable({ consent, family, guardianMember, members, childUid: actor.uid, nowMillis })) {
          throw new DomainError("MEMBERSHIP_REVOKED");
        }
        const now = Timestamp.fromMillis(nowMillis);
        tx.update(memberRef, { state: "ACTIVE", joinedAt: now });
        if (edge?.exists) tx.update(edgeRef, { state: "ACTIVE", joinedAt: now });
        if (code?.exists) tx.update(code.ref, { state: "ACTIVE" });
        // No trial-eligibility fact is ever recorded for a child account (spec r3 criterion 9).
        return response;
      },
      { maxAttempts: MAX_TRANSACTION_ATTEMPTS },
    );
  };
}

// ---------------------------------------------------------------------------------------------
// children.list
// ---------------------------------------------------------------------------------------------

/**
 * Slice 4 (spec r7 §11.1, criterion 22): may this consent be re-invited? Only when it is the newest consent
 * for the child, it names a child account that still exists as a child account of THIS guardian (no deletion
 * requested), the consent no longer gives access (WITHDRAWN or EXPIRED, or GRANTED but the membership was
 * removed), and the child is in no family now. children.reinvite applies the same rule inside its transaction.
 */
export function reinvitable(consent: DocumentSnapshot, childUser: DocumentSnapshot | undefined, edges: readonly DocumentSnapshot[], guardianUid: string): boolean {
  if (!consent.exists || consent.get("guardianUid") !== guardianUid || consent.get("supersededBy") != null) return false;
  const childUid = consent.get("childUid");
  if (typeof childUid !== "string" || childUid === REDACTED_UID) return false;
  if (!childUser?.exists || childUser.id !== childUid || !isChildBand(childUser.get("ageBand")) || childUser.get("guardianUid") !== guardianUid) return false;
  if (childUser.get("accountDeletionRequestedAt") != null) return false;
  if (edges.some((e) => ["ACTIVE", "PENDING_VERIFICATION"].includes(String(e.get("state"))))) return false;
  const state = consent.get("state");
  if (state === "WITHDRAWN" || state === "EXPIRED") return true;
  // GRANTED but no longer in its family (members.remove): the old consent gives nothing and is closed on reinvite.
  // A REJOIN consent whose code was never used is not "removed": the guardian reissues its code instead.
  if (state === "GRANTED") return purposeOf(consent.get("purpose")) === "SETUP" || consent.get("rejoinedAt") != null;
  return false;
}

export interface ChildSummary {
  readonly childRef: string;
  readonly childName: string | null;
  readonly ageGroup: string;
  readonly consentState: string;
  readonly membershipState: string | null;
  readonly codeState: string | null;
  /** Slice 4: the child's account still exists under this guardian and is in no family (children.reinvite). */
  readonly reinvitable: boolean;
  /** Slice 4: the self path's request, if any: PENDING (the guardian may object) or SUPPORT_REVIEW. */
  readonly adulthoodRequest: string | null;
  /** Slice 4: a re-invitation whose code the child has not used yet (the guardian may get a new code). */
  readonly awaitingRejoin: boolean;
}

export function childrenListHandler(deps: ChildrenDeps) {
  return async (actor: Actor, data: unknown): Promise<SuccessEnvelope<{ readonly children: readonly ChildSummary[] }>> => {
    requireVerifiedEmail(actor);
    const request = parseChildrenListRequest(data);
    const { db } = deps;
    return db.runTransaction(
      async (tx) => {
        const consents = (await tx.get(db.collection(paths.consentsCollection).where("guardianUid", "==", actor.uid))).docs;
        const children: ChildSummary[] = [];
        for (const c of consents) {
          // Slice 4: a consent replaced by a re-invitation is history; the newest consent represents the child.
          if (c.get("supersededBy") != null) continue;
          const childUid = c.get("childUid");
          const codeHash = c.get("activeCodeHash");
          const named = typeof childUid === "string" && childUid !== REDACTED_UID ? childUid : "none";
          const [member, code, childUser] = await tx.getAll(
            db.doc(paths.familyMember(String(c.get("familyId")), named)),
            db.doc(paths.childSetupCode(typeof codeHash === "string" ? codeHash : "none")),
            db.doc(paths.user(named)),
          );
          const edges = named !== "none" ? (await tx.get(db.collection(paths.userMemberships(named)))).docs : [];
          const request = childUser?.get("guardianUid") === actor.uid ? (childUser.get("adulthoodRequest") as { state?: unknown } | undefined) : undefined;
          children.push({
            reinvitable: reinvitable(c, childUser, edges, actor.uid),
            adulthoodRequest: typeof request?.state === "string" ? request.state : null,
            awaitingRejoin: c.get("state") === "GRANTED" && purposeOf(c.get("purpose")) === "REJOIN" && c.get("rejoinedAt") == null,
            childRef: c.id,
            childName: typeof c.get("childDisplayName") === "string" ? (c.get("childDisplayName") as string) : null,
            ageGroup: String(c.get("ageBand")),
            consentState: String(c.get("state")),
            membershipState: member?.exists ? String(member.get("state")) : null,
            codeState: code?.exists ? String(code.get("state")) : null,
          });
        }
        children.sort((a, b) => a.childRef.localeCompare(b.childRef));
        return successEnvelope(request.opId, toRfc3339(deps.clock.nowMillis()), { children });
      },
      { readOnly: true },
    );
  };
}

// ---------------------------------------------------------------------------------------------
// children.withdraw and children.delete
// ---------------------------------------------------------------------------------------------

export interface WithdrawData {
  readonly childRef: string;
  readonly consentState: "WITHDRAWN";
  /** children.delete only: the child account's deletion (NO_ACCOUNT when the code was never redeemed). */
  readonly deletion?: "COMPLETED" | "IN_PROGRESS" | "NO_ACCOUNT";
}

/**
 * Spec r3 §3.7.1 (CM-FAM-02): ONE transaction ends access. Consent WITHDRAWN, the live setup code DEAD, and
 * both membership edges REVOKED (endReason CONSENT_WITHDRAWN). List reads fail at commit (rules require an
 * ACTIVE member), and every family command fails because the gate checks membership before any replay.
 * Returns the child uid (if any) so the caller can revoke refresh tokens after the commit.
 */
async function revokeChild(
  deps: ChildrenDeps,
  actor: Actor,
  command: string,
  data: unknown,
  check: (consent: DocumentSnapshot) => void,
  deleteChild = false,
): Promise<{ readonly response: SuccessEnvelope<WithdrawData>; readonly childUid: string | null; readonly band: unknown }> {
  requireVerifiedEmail(actor);
  const { request, raw } = parseChildRefRequest(data);
  if (!isRecentAuth(actor.authTimeSeconds, deps.clock.nowMillis())) throw new DomainError("RECENT_SIGN_IN_REQUIRED");
  const hash = requestHash(command, raw);
  const { db } = deps;
  const idemRef = db.doc(paths.idempotency(idempotencyKey(actor.uid, request.opId)));
  const consentRef = db.doc(paths.consent(request.childRef));
  return db.runTransaction(
    async (tx) => {
      const nowMillis = deps.clock.nowMillis();
      const [idem, consent] = await tx.getAll(idemRef, consentRef);
      if (!consent?.exists || consent.get("guardianUid") !== actor.uid) throw new DomainError("CHILD_NOT_FOUND");
      const childUid = typeof consent.get("childUid") === "string" ? (consent.get("childUid") as string) : null;
      const band = consent.get("ageBand");
      const replay = storedReplay<WithdrawData>(idem, command, hash);
      if (replay !== null) return { response: replay, childUid, band };
      // Slice 4: a RELEASED consent belongs to an adult account; the former guardian has no authority over it.
      if (consent.get("state") === "RELEASED") throw new DomainError("CHILD_NOT_FOUND");
      check(consent);
      const familyId = String(consent.get("familyId"));
      const codeHash = consent.get("activeCodeHash");
      const [code, member, edge] = await tx.getAll(
        db.doc(paths.childSetupCode(typeof codeHash === "string" ? codeHash : "none")),
        db.doc(paths.familyMember(familyId, childUid ?? "none")),
        db.doc(paths.userMembership(childUid ?? "none", familyId)),
      );
      // children.delete (CM-WPA-SLICE1-REVIEW-01, D3): the durable deletion record is written in THIS
      // transaction, as account.delete does in its revocation transaction (spec r3 §3.7.1). Reads first.
      let deletion: (() => void) | null = null;
      if (deleteChild && childUid !== null) {
        const recordRef = deletionRecordRef(db, childUid);
        const [record, userSnap] = await tx.getAll(recordRef, db.doc(paths.user(childUid)));
        const edges = (await tx.get(db.collection(paths.userMemberships(childUid)))).docs;
        // A child account never owns a family (families.create refuses it); fail closed if one appears.
        if (typeof userSnap?.get("ownedFamilyId") === "string") throw new DomainError("INTERNAL");
        const others = edges.filter((e) => e.id !== familyId && ["ACTIVE", "PENDING_VERIFICATION"].includes(String(e.get("state"))));
        const otherMembers = others.length > 0 ? await tx.getAll(...others.map((e) => db.doc(paths.familyMember(e.id, childUid)))) : [];
        if (!record?.exists) {
          deletion = () => {
            const ts = Timestamp.fromMillis(nowMillis);
            const gone = { state: "REVOKED", endReason: "ACCOUNT_DELETED", revokedAt: ts };
            others.forEach((e, i) => {
              tx.update(e.ref, gone);
              if (otherMembers[i]?.exists) tx.update(otherMembers[i].ref, gone);
            });
            tx.set(db.doc(paths.user(childUid)), { ...(userSnap?.exists ? userSnap.data() : {}), accountDeletionRequestedAt: ts });
            tx.create(recordRef, pendingRecordDoc(childUid, edges.map((e) => e.id), null, nowMillis));
          };
        }
      }
      const now = Timestamp.fromMillis(nowMillis);
      if (consent.get("state") !== "WITHDRAWN") tx.update(consentRef, { state: "WITHDRAWN", withdrawnAt: now });
      if (code?.exists && code.get("state") !== "DEAD") tx.update(code.ref, { state: "DEAD", deadReason: "WITHDRAWN", claim: null });
      const ended = { state: "REVOKED", endReason: "CONSENT_WITHDRAWN", revokedAt: now };
      for (const m of [member, edge]) {
        if (childUid !== null && m?.exists && ["ACTIVE", "PENDING_VERIFICATION"].includes(String(m.get("state")))) tx.update(m.ref, ended);
      }
      deletion?.();
      const response = successEnvelope(request.opId, toRfc3339(nowMillis), { childRef: consentRef.id, consentState: "WITHDRAWN" as const });
      tx.set(idemRef, idempotencyRecord(actor, command, request.opId, hash, response, nowMillis));
      return { response, childUid, band };
    },
    { maxAttempts: MAX_TRANSACTION_ATTEMPTS },
  );
}

export function childrenWithdrawHandler(deps: ChildrenDeps) {
  return async (actor: Actor, data: unknown): Promise<SuccessEnvelope<WithdrawData>> => {
    const { response, childUid } = await revokeChild(deps, actor, "children.withdraw", data, () => undefined);
    // After the commit (and on every replay, so a failed revocation is retried by repeating the request).
    if (childUid !== null) await deps.auth.revokeSessions(childUid);
    return response;
  };
}

export function childrenDeleteHandler(deps: ChildrenDeps) {
  return async (actor: Actor, data: unknown): Promise<SuccessEnvelope<WithdrawData>> => {
    if (deps.deletion === undefined) throw new DomainError("INTERNAL");
    const { response, childUid } = await revokeChild(
      deps,
      actor,
      "children.delete",
      data,
      (consent) => {
        const band = consent.get("ageBand");
        if (!isChildBand(band) || !GUARDIAN_DELETE_BANDS.has(band)) throw new DomainError("CHILD_ACCOUNT_RESTRICTED");
      },
      true,
    );
    if (childUid === null) return { ...response, data: { ...response.data, deletion: "NO_ACCOUNT" } };
    // Access ended and the durable record exists (both committed above). Cleanup is the existing worker path,
    // exactly as account.delete's answer(): disable + revoke, delete data, delete Auth; a failure leaves the
    // record PENDING for scheduledDeletionWork, then FAILED_REVIEW (WP-D verify).
    await deps.auth.revokeSessions(childUid);
    const recordRef = deletionRecordRef(deps.db, childUid);
    let outcome: string;
    try {
      outcome = await processAccountDeletion({ db: deps.db, clock: deps.clock, auth: deps.deletion.auth, ...(deps.deletionFailBefore ? { failBefore: deps.deletionFailBefore } : {}) }, recordRef);
    } catch {
      outcome = "RETRY_SCHEDULED";
    }
    const done = outcome === "COMPLETED" || (await recordRef.get()).get("state") === "COMPLETED";
    return { ...response, data: { ...response.data, deletion: done ? "COMPLETED" : "IN_PROGRESS" } };
  };
}
