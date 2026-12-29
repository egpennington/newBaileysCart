/**
 * WP-A family participation Slice 1 (spec r3 §3.9 option B): the operator records verified parental
 * consent evidence against a PENDING_VERIFICATION consent. Method-agnostic core; the operator wrapper
 * (scripts/ops/record-consent.mjs, WP-D pattern) is added only once counsel approves a method (L-1).
 *
 * Fail closed:
 *   - the method must be enabled in the given policy (production: NO_CONSENT_METHODS, so this refuses);
 *   - the method must be the one the consent was created with, and not an immediate (in-app) method;
 *   - the consent must be PENDING_VERIFICATION and unexpired (RD-4: 7 days); an expired one becomes EXPIRED;
 *   - `evidenceRef` is an opaque operator reference (restricted-storage file id), never personal data.
 *   - `operationId` (Slice 5, CM-S5-01): the operator tool's journal id, written with every state change so the
 *     tool can read back whether its own write landed.
 *   - `onWriteQueued` (CM-WPA-OPS-01): called before any write is queued, in every transaction attempt, so the tool
 *     knows whether its call could have written anything at all.
 * Output names nothing: only the outcome.
 */
import type { Firestore } from "firebase-admin/firestore";
import { Timestamp } from "firebase-admin/firestore";
import type { Clock } from "../domain/clock.js";
import { IMMEDIATE_METHODS } from "../persistence/childRecords.js";
import type { ConsentMethod, ConsentPolicy } from "../persistence/childRecords.js";
import { paths } from "../persistence/paths.js";

const EVIDENCE_REF = /^[A-Za-z0-9_-]{8,64}$/;

export type RecordConsentOutcome = "GRANTED" | "ALREADY_GRANTED" | "EXPIRED" | "NOT_PENDING" | "METHOD_MISMATCH" | "METHOD_NOT_ENABLED" | "NO_CONSENT";

export async function recordConsentGrant(
  deps: { readonly db: Firestore; readonly clock: Clock; readonly consent: ConsentPolicy },
  consentId: string,
  method: ConsentMethod,
  evidenceRef: string,
  operationId: string | null = null,
  onWriteQueued: (() => void) | null = null,
): Promise<RecordConsentOutcome> {
  if (!EVIDENCE_REF.test(evidenceRef)) throw new Error("evidenceRef must be an opaque reference (8-64 of A-Z a-z 0-9 _ -)");
  if (!/^[A-Za-z0-9]{20}$/.test(consentId)) throw new Error("not a consent reference");
  if (!deps.consent.enabled.has(method) || IMMEDIATE_METHODS.has(method)) return "METHOD_NOT_ENABLED";
  const ref = deps.db.doc(paths.consent(consentId));
  return deps.db.runTransaction(async (tx) => {
    const nowMillis = deps.clock.nowMillis();
    const consent = await tx.get(ref);
    if (!consent.exists) return "NO_CONSENT";
    if (consent.get("method") !== method) return "METHOD_MISMATCH";
    const state = consent.get("state");
    if (state === "GRANTED") return "ALREADY_GRANTED";
    if (state !== "PENDING_VERIFICATION") return "NOT_PENDING";
    const expiresAt = consent.get("expiresAt");
    if (!(expiresAt instanceof Timestamp) || nowMillis >= expiresAt.toMillis()) {
      onWriteQueued?.();
      tx.update(ref, { state: "EXPIRED", ...(operationId !== null ? { operationId } : {}) });
      return "EXPIRED";
    }
    onWriteQueued?.();
    tx.update(ref, { state: "GRANTED", grantedAt: Timestamp.fromMillis(nowMillis), evidenceRef, expiresAt: null, ...(operationId !== null ? { operationId } : {}) });
    return "GRANTED";
  });
}
