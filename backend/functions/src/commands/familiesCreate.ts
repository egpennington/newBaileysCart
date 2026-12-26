/**
 * families.create (API v0.4 §4). Precedence: authentication (adapter) -> request validation
 * -> verified email -> [transaction: idempotency replay/reuse -> owner limit -> trial or
 * reservation]. All records are written in one Firestore transaction.
 *
 * BC-ELIG-01 (A3-PLAY ELIG amendment): the trial needs eligibility (no account-level fact, no ledger,
 * no counting email record); a trial create records TRIAL_CONSUMED. An ineligible caller while billing
 * is not offered (every hosted family today) is refused with SUBSCRIPTION_REQUIRED and NOTHING is
 * written (D-Y2; fixes G-02: no more unpayable reservations).
 */
import { Timestamp } from "firebase-admin/firestore";
import { notOfferedBillingRecord } from "../billing/notOfferedProvider.js";
import type { DocumentReference, Firestore, Transaction } from "firebase-admin/firestore";
import { successEnvelope } from "../contract/envelope.js";
import type { SuccessEnvelope } from "../contract/envelope.js";
import { DomainError } from "../contract/errors.js";
import { parseCreateFamilyRequest } from "../contract/validate.js";
import type { Clock } from "../domain/clock.js";
import { toRfc3339 } from "../domain/clock.js";
import { decideCreate } from "../domain/createDecision.js";
import type { LifecycleState } from "../domain/family.js";
import { IDEMPOTENCY_RETENTION_MS, idempotencyKey, requestHash } from "../persistence/idempotency.js";
import { SCHEMA_VERSION, paths } from "../persistence/paths.js";
import { assertAccountNotDeleted } from "../persistence/accountDeletion.js";
import { assertNotChildAccount } from "../domain/ageBand.js";
import { loadEligibility, loadKeys, verifiedEmailOf } from "../persistence/eligibility.js";
import type { EligibilityDeps } from "../persistence/eligibility.js";

export const COMMAND = "families.create";
const MAX_TRANSACTION_ATTEMPTS = 10;

export interface Actor {
  readonly uid: string;
  readonly emailVerified: boolean;
  /**
   * ID-token `auth_time` (seconds), present only when the verified token carries a safe integer.
   * Read only by families.prepareLifecycleConfirmation (A2-D4 recent sign-in policy).
   */
  readonly authTimeSeconds?: number;
}

export interface CreateFamilyData {
  readonly familyId: string;
  readonly lifecycleState: LifecycleState;
  readonly familyEpoch: number;
  readonly displayName?: string;
  readonly trialStartedAt?: string;
  readonly trialEndsAt?: string;
  readonly reservationCreatedAt?: string;
  readonly reservationExpiresAt?: string;
}

/** Write steps, in order. Tests use `beforeWrite` to inject a failure part-way (rollback evidence). */
export type CreateWriteStep =
  | "family"
  | "billing"
  | "ownerMember"
  | "userOwnerClaim"
  | "reverseMembership"
  | "trialLedger"
  | "eligibility"
  | "idempotency";

export interface CreateDeps {
  readonly db: Firestore;
  readonly clock: Clock;
  readonly beforeWrite?: (step: CreateWriteStep) => void;
  /**
   * BC-ELIG-01: keys and the Auth record reader. Production wiring (index.ts) always provides it
   * (FORGE self-test); without it only account-level facts and the ledger are considered.
   */
  readonly eligibility?: EligibilityDeps;
  /** Billing purchase flow available (Billing milestone). Default false: an ineligible create is refused. */
  readonly billingOffered?: boolean;
}

export function familiesCreateHandler(deps: CreateDeps) {
  return async (actor: Actor, data: unknown): Promise<SuccessEnvelope<CreateFamilyData>> => {
    const { request, raw } = parseCreateFamilyRequest(data);
    if (!actor.emailVerified) throw new DomainError("EMAIL_VERIFICATION_REQUIRED");

    const hash = requestHash(COMMAND, raw);
    const db = deps.db;
    const idemRef = db.doc(paths.idempotency(idempotencyKey(actor.uid, request.opId)));
    const userRef = db.doc(paths.user(actor.uid));
    const ledgerRef = db.doc(paths.trialLedger(actor.uid));
    const ring = deps.eligibility ? loadKeys(deps.eligibility) : null;
    const email = deps.eligibility ? await verifiedEmailOf(deps.eligibility, actor.uid) : null;

    return db.runTransaction(
      async (tx: Transaction) => {
        await assertAccountNotDeleted(tx, db, actor.uid); // R2: no new data for an account being deleted
        const [idem, user, ledger] = await tx.getAll(idemRef, userRef, ledgerRef);
        assertNotChildAccount(user?.exists ? user.data() : undefined); // WP-A S1: owners are adults

        if (idem?.exists) {
          if (idem.get("command") === COMMAND && idem.get("requestHash") === hash) {
            return JSON.parse(idem.get("responseJson") as string) as SuccessEnvelope<CreateFamilyData>;
          }
          throw new DomainError("IDEMPOTENCY_KEY_REUSED");
        }

        const nowMillis = deps.clock.nowMillis();
        const eligibility = await loadEligibility(tx, db, ring, actor.uid, email, user, nowMillis);
        const decision = eligibility.decide(ledger?.exists === true);
        const outcome = decideCreate({
          emailVerified: actor.emailVerified,
          ownedFamilyId: (user?.get("ownedFamilyId") as string | undefined) ?? null,
          trialConsumed: !decision.eligible,
          nowMillis,
        });
        // D-Y2 / E-6: no purchase flow exists, so an ineligible create is refused before any write.
        if (outcome.kind === "RESERVATION" && deps.billingOffered !== true) throw new DomainError("SUBSCRIPTION_REQUIRED");
        if (outcome.kind === "TRIAL") eligibility.recordFact("trialConsumed");
        else eligibility.adoptCounting();

        const familyRef = db.collection(paths.familiesCollection).doc();
        const familyId = familyRef.id;
        const now = Timestamp.fromMillis(nowMillis);
        const displayName = request.payload.displayName;

        const responseData: CreateFamilyData =
          outcome.kind === "TRIAL"
            ? {
                familyId,
                lifecycleState: outcome.lifecycleState,
                familyEpoch: outcome.familyEpoch,
                ...(displayName !== undefined ? { displayName } : {}),
                trialStartedAt: toRfc3339(outcome.trialStartedAtMillis),
                trialEndsAt: toRfc3339(outcome.trialEndsAtMillis),
              }
            : {
                familyId,
                lifecycleState: outcome.lifecycleState,
                familyEpoch: outcome.familyEpoch,
                ...(displayName !== undefined ? { displayName } : {}),
                reservationCreatedAt: toRfc3339(outcome.reservationCreatedAtMillis),
                reservationExpiresAt: toRfc3339(outcome.reservationExpiresAtMillis),
              };
        const response = successEnvelope(request.opId, toRfc3339(nowMillis), responseData);

        const write = (step: CreateWriteStep, ref: DocumentReference, value: Record<string, unknown>) => {
          deps.beforeWrite?.(step);
          tx.set(ref, value);
        };

        write("family", familyRef, {
          ownerUid: actor.uid,
          lifecycleState: outcome.lifecycleState,
          familyEpoch: outcome.familyEpoch,
          createdAt: now,
          ...(displayName !== undefined ? { displayName } : {}),
          ...(outcome.kind === "TRIAL"
            ? {
                trialStartedAt: Timestamp.fromMillis(outcome.trialStartedAtMillis),
                trialEndsAt: Timestamp.fromMillis(outcome.trialEndsAtMillis),
              }
            : {
                reservationCreatedAt: Timestamp.fromMillis(outcome.reservationCreatedAtMillis),
                reservationExpiresAt: Timestamp.fromMillis(outcome.reservationExpiresAtMillis),
              }),
          schemaVersion: SCHEMA_VERSION,
        });
        // R4a (PL P4): an explicit "billing not offered" record. The hosted provider treats a missing
        // record as UNRESOLVED, so only families created with this record can be closed or deleted.
        write("billing", db.doc(paths.familyBilling(familyId)), notOfferedBillingRecord(now, SCHEMA_VERSION));
        write("ownerMember", db.doc(paths.familyMember(familyId, actor.uid)), {
          role: "OWNER",
          state: "ACTIVE",
          joinedAt: now,
        });
        write("userOwnerClaim", userRef, {
          ...(user?.exists ? user.data() : {}),
          ...eligibility.userFields(),
          ownedFamilyId: familyId,
          ownerClaimedAt: now,
          schemaVersion: SCHEMA_VERSION,
        });
        write("reverseMembership", db.doc(paths.userMembership(actor.uid, familyId)), {
          role: "OWNER",
          state: "ACTIVE",
          joinedAt: now,
        });
        if (outcome.kind === "TRIAL") {
          write("trialLedger", ledgerRef, { consumedAt: now, familyId, opId: request.opId });
        }
        deps.beforeWrite?.("eligibility");
        eligibility.writeRecords(tx, db);
        write("idempotency", idemRef, {
          actorUid: actor.uid,
          opId: request.opId,
          command: COMMAND,
          requestHash: hash,
          responseJson: JSON.stringify(response),
          committedAt: now,
          retainUntil: Timestamp.fromMillis(nowMillis + IDEMPOTENCY_RETENTION_MS),
        });
        return response;
      },
      { maxAttempts: MAX_TRANSACTION_ATTEMPTS },
    );
  };
}
