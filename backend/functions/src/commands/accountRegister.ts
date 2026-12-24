/**
 * account.register (WP-A family participation Slice 1; spec r3 §3.5). UNAUTHENTICATED: it creates the
 * account, so nobody is signed in yet. App Check enforced like every callable.
 * `{apiVersion, opId, dateOfBirth, email, password}`.
 *
 * Every Firebase Auth account is created by the server (client sign-up is turned off in the hosted
 * project at deployment; TB-1 PASS on a temporary project, 2026-12-21). Order:
 *   1. schema (a failure names only the field; the date of birth and password are never echoed);
 *   2. the neutral age screen (domain/ageScreen.ts, UTC-12 rule). UNDER_18 is refused with
 *      AGE_REQUIREMENT_NOT_MET and NOTHING is stored: not the email, not a rate-limit record, not the date;
 *   3. rate limits per keyed email hash and per source address (adults only);
 *   4. write-ahead: `users/{uid}` with only `ageBand: ADULT` and `attestedAt`, under a fresh server uid;
 *   5. Admin createUser({uid, email, password, emailVerified: false});
 *   6. CREATED: done (the document is already complete). EMAIL_EXISTS or a createUser error: the write-ahead
 *      document is deleted and any existing account is left exactly as it was.
 *
 * Interrupted registration (CM-WPA-SLICE1-REVIEW-01, D8): a stop between 4 and 5 leaves a document under a
 * uid that has no Auth account and never will (fresh 168-bit uid; never returned). It holds no email, name,
 * date or password, grants nothing, and is never read as an account (every command reads users/{uid} only
 * for a signed-in uid). The person simply registers again: a new uid, a new document, one account. A stop
 * after 5 leaves a complete registration. Deleting such inert documents is a retention sweep (RD-3), deferred.
 *
 * TB1-OBS-01 (OPEN; Firebase's own signUp still returns EMAIL_EXISTS): this callable adds no second oracle.
 * A new account and an existing email get the same response, `{state: "SUBMITTED"}`; the app then signs in
 * and Firebase's email enumeration protection answers both cases alike.
 *
 * The date of birth is used only for the verdict: never stored, logged or returned. The password goes only
 * to createUser. The failure log records only the command and the error (callable/adapter.ts).
 */
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import type { Firestore } from "firebase-admin/firestore";
import type { PublicContext } from "../callable/adapter.js";
import { successEnvelope } from "../contract/envelope.js";
import type { SuccessEnvelope } from "../contract/envelope.js";
import { DomainError } from "../contract/errors.js";
import { parseAccountRegisterRequest } from "../contract/validate.js";
import { ageVerdict } from "../domain/ageScreen.js";
import type { Clock } from "../domain/clock.js";
import { toRfc3339 } from "../domain/clock.js";
import type { KeyRing } from "../eligibility/keys.js";
import { PUBLIC_LIMITS, consumePublicQuota, emailHashOf, loadChildEmailKeys, newServerUid, throttleKey } from "../persistence/childRecords.js";
import type { ServerAuthPort } from "../persistence/childRecords.js";
import { SCHEMA_VERSION, paths } from "../persistence/paths.js";

export interface RegisterData {
  /** The same for a new account and an existing email (TB1-OBS-01: no second oracle). */
  readonly state: "SUBMITTED";
}

export interface RegisterDeps {
  readonly db: Firestore;
  readonly clock: Clock;
  readonly auth: ServerAuthPort;
  /** The dedicated child-email keyring (D1), for the keyed email hash of the rate limit. Required. */
  readonly childEmailKeys?: () => KeyRing;
  /** Test seam (D8): runs after the write-ahead document, before createUser. Never set in production. */
  readonly afterWriteAhead?: () => Promise<void>;
}

export function accountRegisterHandler(deps: RegisterDeps) {
  return async (ctx: PublicContext, data: unknown): Promise<SuccessEnvelope<RegisterData>> => {
    const request = parseAccountRegisterRequest(data);
    const nowMillis = deps.clock.nowMillis();
    const verdict = ageVerdict(request.dateOfBirth, nowMillis);
    if (verdict === "INVALID") throw new DomainError("VALIDATION_FAILED", { field: "dateOfBirth", reason: "NOT_PLAUSIBLE" });
    if (verdict === "UNDER_18") throw new DomainError("AGE_REQUIREMENT_NOT_MET"); // nothing stored
    const ring = loadChildEmailKeys(deps.childEmailKeys);

    await consumePublicQuota(deps.db, nowMillis, [
      { key: throttleKey("register-email", emailHashOf(ring, request.email)), limit: PUBLIC_LIMITS.registerPerEmail },
      ...(ctx.source !== null ? [{ key: throttleKey("register-source", ctx.source), limit: PUBLIC_LIMITS.registerPerSource }] : []),
    ]);

    const uid = newServerUid();
    const userRef = deps.db.doc(paths.user(uid));
    await userRef.create({
      ageBand: "ADULT",
      attestedAt: Timestamp.fromMillis(nowMillis),
      // WP-A Slice 4 (spec r7 §11.4, D8): marks the write-ahead until createUser succeeds, so the (disabled)
      // inertRegistrations category can find a document whose account was never created. No personal data.
      registeringUntil: Timestamp.fromMillis(nowMillis),
      schemaVersion: SCHEMA_VERSION,
    });
    await deps.afterWriteAhead?.();
    let outcome: Awaited<ReturnType<ServerAuthPort["create"]>>;
    try {
      outcome = await deps.auth.create({ uid, email: request.email, password: request.password });
    } catch (err) {
      await userRef.delete();
      throw err;
    }
    if (outcome !== "CREATED") {
      // EMAIL_EXISTS: the existing account is untouched; UID_EXISTS cannot happen for a fresh random uid.
      await userRef.delete();
      if (outcome !== "EMAIL_EXISTS") throw new DomainError("INTERNAL");
    } else {
      // The registration is complete: the marker goes (a stop before this is repaired by the sweep).
      await userRef.update({ registeringUntil: FieldValue.delete() });
    }
    return successEnvelope(request.opId, toRfc3339(deps.clock.nowMillis()), { state: "SUBMITTED" as const });
  };
}
