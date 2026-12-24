/**
 * Domain error codes (API v0.4 §8; Slice 3 additions below) and their callable transport mapping.
 *
 * Canonical codes follow GAI's W-01 mapping table. `retryable` means "the identical
 * request (same opId and payload) may succeed later without user action"; values are
 * derived from the ratified contract where it speaks and are flagged for CipherMuse
 * confirmation in the Slice 1 report where it does not.
 */
import type { FunctionsErrorCode } from "firebase-functions/v2/https";

export type DomainErrorCode =
  | "UNAUTHENTICATED"
  | "EMAIL_VERIFICATION_REQUIRED"
  | "OWNER_ALREADY_HAS_FAMILY"
  | "IDEMPOTENCY_KEY_REUSED"
  | "VALIDATION_FAILED"
  | "API_VERSION_UNSUPPORTED"
  | "RATE_LIMITED"
  | "INTERNAL"
  // WP-03 Slice 3 lifecycle (API v0.4 §6 list, D44/D47 addendum, A2 candidate §A2.6).
  | "NOT_FOUND"
  | "OWNER_REQUIRED"
  | "STALE_EPOCH_REJECTED"
  | "CONFIRMATION_REQUIRED"
  | "CONFIRMATION_EXPIRED"
  | "UNENTITLED_AWAITING_PAYMENT"
  | "FAMILY_CLOSURE_PENDING"
  | "FAMILY_CLOSING"
  | "FAMILY_DELETION_PENDING"
  | "FAMILY_NOT_CLOSED"
  | "CLOSURE_CANCELLATION_IN_PROGRESS"
  | "CLOSURE_RECOVERY_EXPIRED"
  | "RECOVERY_ALREADY_WAIVED"
  | "CLOSURE_NOT_ELIGIBLE_FOR_WAIVER"
  | "RESERVATION_EXPIRED"
  // BC-FAMILY-SYNC-01 (Sync Contract Rev 2; emulator-only milestone).
  | "MEMBERSHIP_REVOKED"
  | "READ_ONLY"
  | "ITEM_NOT_FOUND"
  | "ITEM_DELETED"
  | "ITEM_ID_CONFLICT"
  | "UNDO_CONFLICT"
  // BC-UX-01 contract amendment: items.delete with ifChecked on an item that is no longer checked.
  | "ITEM_NOT_PURCHASED"
  | "OPERATION_EXPIRED"
  | "INVITE_INVALID"
  | "ALREADY_MEMBER"
  | "FAMILY_FULL"
  // BC-PLAY-READY-01 R2 (A3-PLAY R2 amendment).
  | "OWNER_CANNOT_LEAVE"
  | "MEMBER_NOT_FOUND"
  | "CANNOT_REMOVE_OWNER"
  | "RECENT_SIGN_IN_REQUIRED"
  | "ACCOUNT_DELETION_BLOCKED"
  // BC-ELIG-01 (A3-PLAY ELIG amendment): an ineligible create while billing is not offered.
  | "SUBSCRIPTION_REQUIRED"
  // BC-ELIG-03 (D-ELIG-3): invites.accept into a family whose access mode is READ_ONLY.
  | "INVITE_FAMILY_READ_ONLY"
  // WP-A family participation Slice 1 (spec r3).
  | "AGE_REQUIREMENT_NOT_MET"
  | "CHILD_ACCOUNT_RESTRICTED"
  | "CONSENT_METHOD_UNAVAILABLE"
  | "SETUP_CODE_INVALID"
  | "CHILD_NOT_FOUND"
  | "CONSENT_NOT_GRANTED"
  // WP-A family participation Slice 4 (spec r7 §11).
  | "PARENTAL_ACCESS_UNAVAILABLE"
  | "ADULTHOOD_RELEASE_UNAVAILABLE"
  | "RELEASE_REFUSED"
  | "AGE_GROUP_CHANGE_REFUSED"
  | "AGE_GROUP_CHANGE_UNAVAILABLE"
  // WP-A Slice 5 reconciliation (CM-S5-02).
  | "SUPPORT_EXPORT_UNAVAILABLE";

interface ErrorSpec {
  readonly canonical: FunctionsErrorCode;
  readonly retryable: boolean;
  /** Fixed, non-sensitive transport message. Clients must use details.error.code instead. */
  readonly message: string;
}

export const ERROR_SPECS: Readonly<Record<DomainErrorCode, ErrorSpec>> = {
  // Requires a new sign-in; the same request cannot succeed unchanged.
  UNAUTHENTICATED: { canonical: "unauthenticated", retryable: false, message: "Authentication required." },
  // Matrix: "No family or trial claim". Requires user action (verify, refresh token).
  EMAIL_VERIFICATION_REQUIRED: {
    canonical: "failed-precondition",
    retryable: false,
    message: "Email verification required.",
  },
  // D42: permanent while the owned family or reservation is unreleased (PL-2).
  OWNER_ALREADY_HAS_FAMILY: {
    canonical: "failed-precondition",
    retryable: false,
    message: "Caller already owns a family.",
  },
  // API §5: replay with changed payload; the request itself is wrong.
  IDEMPOTENCY_KEY_REUSED: { canonical: "invalid-argument", retryable: false, message: "Operation ID reused." },
  VALIDATION_FAILED: { canonical: "invalid-argument", retryable: false, message: "Request validation failed." },
  // Matrix: "None; queue retained for upgrade". Not retryable until the client upgrades.
  API_VERSION_UNSUPPORTED: { canonical: "invalid-argument", retryable: false, message: "API version unsupported." },
  // Reserved; not raised in Slice 1. Backoff retry is the intended client behavior.
  RATE_LIMITED: { canonical: "resource-exhausted", retryable: true, message: "Rate limited." },
  // Matrix: outages retry the identical opId/payload; idempotency prevents duplicate effects.
  INTERNAL: { canonical: "internal", retryable: true, message: "Internal error." },

  // --- WP-03 Slice 3 (Substage 3A). Transport mappings are CODI proposals for GAI D4 and
  // CipherMuse A2 confirmation; the ratified matrix leaves them open (W-01/W-02). ---
  // W-02 step 5. Same response whatever the reason, so no family state is disclosed.
  NOT_FOUND: { canonical: "not-found", retryable: false, message: "Family not found." },
  OWNER_REQUIRED: { canonical: "permission-denied", retryable: false, message: "Family owner required." },
  // D43: the old work is quarantined; the client refreshes its session instead of retrying.
  STALE_EPOCH_REJECTED: { canonical: "failed-precondition", retryable: false, message: "Family epoch is stale." },
  // A fresh online confirmation is needed (user action), so the identical request cannot succeed.
  CONFIRMATION_REQUIRED: { canonical: "failed-precondition", retryable: false, message: "Confirmation required." },
  CONFIRMATION_EXPIRED: { canonical: "failed-precondition", retryable: false, message: "Confirmation expired." },
  // INV-05: a reservation follows its own contract; it is not closable as an ACTIVE family.
  UNENTITLED_AWAITING_PAYMENT: {
    canonical: "failed-precondition",
    retryable: false,
    message: "Family is awaiting payment.",
  },
  FAMILY_CLOSURE_PENDING: { canonical: "failed-precondition", retryable: false, message: "Family closure pending." },
  FAMILY_CLOSING: { canonical: "failed-precondition", retryable: false, message: "Family is closing." },
  FAMILY_DELETION_PENDING: { canonical: "failed-precondition", retryable: false, message: "Family deletion pending." },
  // PROVISIONAL (not in the R-04 §6 list): families.restore on a family that was never closed.
  FAMILY_NOT_CLOSED: { canonical: "failed-precondition", retryable: false, message: "Family is not closed." },
  // D44: the client shows processing status; no automatic retry (A2 §A2.6).
  CLOSURE_CANCELLATION_IN_PROGRESS: {
    canonical: "failed-precondition",
    retryable: false,
    message: "Closure cancellation in progress.",
  },
  CLOSURE_RECOVERY_EXPIRED: { canonical: "failed-precondition", retryable: false, message: "Recovery period expired." },
  RECOVERY_ALREADY_WAIVED: { canonical: "failed-precondition", retryable: false, message: "Recovery already waived." },
  CLOSURE_NOT_ELIGIBLE_FOR_WAIVER: {
    canonical: "failed-precondition",
    retryable: false,
    message: "Family is not eligible for waiver.",
  },
  // D46 / A2 §A2.6: no new checkout after the 24-hour TTL. Not raised by a callable in 3A
  // (no checkout endpoint exists); domain rule only (domain/reservation.ts).
  RESERVATION_EXPIRED: { canonical: "failed-precondition", retryable: false, message: "Reservation expired." },

  // --- BC-FAMILY-SYNC-01 (Sync Contract Rev 2). Transport mappings are CODI proposals for GAI D4. ---
  // The caller's membership edge exists but is no longer ACTIVE (removed, or revoked by a restore).
  MEMBERSHIP_REVOKED: { canonical: "permission-denied", retryable: false, message: "Membership revoked." },
  // Invariant 4: an expired entitlement leaves members read-only.
  READ_ONLY: { canonical: "failed-precondition", retryable: false, message: "Family is read-only." },
  ITEM_NOT_FOUND: { canonical: "not-found", retryable: false, message: "Item not found." },
  // API v0.4 items.edit: a deleted item is never resurrected by an edit.
  ITEM_DELETED: { canonical: "failed-precondition", retryable: false, message: "Item was deleted." },
  // items.add with a client itemId that already names a different item.
  ITEM_ID_CONFLICT: { canonical: "already-exists", retryable: false, message: "Item ID already in use." },
  // API v0.4 items.undoDelete: "conflicting undo rejected".
  UNDO_CONFLICT: { canonical: "failed-precondition", retryable: false, message: "Undo no longer applies." },
  // BC-UX-01: a conditional delete (Clear purchased items) found the item no longer checked; it is kept.
  ITEM_NOT_PURCHASED: { canonical: "failed-precondition", retryable: false, message: "Item is no longer purchased; it was kept." },
  // BC-RET-01 (Operation Packraft): an item operation 21 days old or more that never committed. Terminal.
  OPERATION_EXPIRED: { canonical: "failed-precondition", retryable: false, message: "This offline change is too old and was not applied." },
  // One code for unknown, expired, consumed or stale invites, so the code cannot be probed.
  INVITE_INVALID: { canonical: "not-found", retryable: false, message: "Invite is not valid." },
  ALREADY_MEMBER: { canonical: "failed-precondition", retryable: false, message: "Already a family member." },
  // API v0.4 invites.accept: capacity max six (subject to billing).
  FAMILY_FULL: { canonical: "failed-precondition", retryable: false, message: "Family is full." },
  // R2 members.leave: the owner ends a family only by deleting their account (or families.close).
  OWNER_CANNOT_LEAVE: { canonical: "failed-precondition", retryable: false, message: "The owner cannot leave the family." },
  // R2 members.remove: the memberRef names no ACTIVE member of this family (the owner already sees the list).
  MEMBER_NOT_FOUND: { canonical: "not-found", retryable: false, message: "Member not found." },
  CANNOT_REMOVE_OWNER: { canonical: "failed-precondition", retryable: false, message: "The owner cannot be removed." },
  // R2 account.delete: the ID token must come from a sign-in within the last 5 minutes.
  RECENT_SIGN_IN_REQUIRED: { canonical: "failed-precondition", retryable: false, message: "Sign in again to continue." },
  // R2 account.delete: an owned family has a paid or unresolved billing obligation; nothing was changed.
  ACCOUNT_DELETION_BLOCKED: { canonical: "failed-precondition", retryable: false, message: "Account deletion is blocked." },
  SUBSCRIPTION_REQUIRED: { canonical: "failed-precondition", retryable: false, message: "A subscription is required." },
  // BC-ELIG-03 §6: a valid invite into a READ_ONLY family. Nothing is written; details stay empty.
  INVITE_FAMILY_READ_ONLY: { canonical: "failed-precondition", retryable: false, message: "Family is read-only." },

  // --- WP-A family participation Slice 1 (spec r3). Transport mappings are CODI proposals for GAI D4. ---
  // account.register: the neutral age screen found the person under 18. Nothing was stored.
  AGE_REQUIREMENT_NOT_MET: { canonical: "failed-precondition", retryable: false, message: "Ask your parent to invite you." },
  // A child account may not run this command (families.create, invites.accept, members.leave, ...).
  CHILD_ACCOUNT_RESTRICTED: { canonical: "permission-denied", retryable: false, message: "Not available for this account." },
  // children.invite: no consent method approved for this age group is enabled (fail closed; legal L-1/L-6).
  CONSENT_METHOD_UNAVAILABLE: { canonical: "failed-precondition", retryable: false, message: "Child accounts are not available yet." },
  // children.redeem: one answer for every failure (unknown, expired, locked, wrong email, conflict, lease).
  SETUP_CODE_INVALID: { canonical: "not-found", retryable: false, message: "This code can't be used." },
  // Guardian commands: the childRef names no child of this guardian.
  CHILD_NOT_FOUND: { canonical: "not-found", retryable: false, message: "Child not found." },
  // children.issueCode: the consent is not (or no longer) GRANTED; a pending one may still be verified.
  CONSENT_NOT_GRANTED: { canonical: "failed-precondition", retryable: false, message: "Consent is not granted." },

  // --- WP-A Slice 4 (spec r7 §11). Legally dependent features answer with a fixed code while disabled. ---
  // children.get / children.export while PARENTAL_ACCESS_ENABLED is false (legal L-10). Nothing is read or written.
  PARENTAL_ACCESS_UNAVAILABLE: { canonical: "failed-precondition", retryable: false, message: "Not available yet." },
  // children.requestSupportExport while PARENTAL_EXPORT_SUPPORT_ENABLED is false (legal L-10; CM-S5-02). Nothing is read or written.
  SUPPORT_EXPORT_UNAVAILABLE: { canonical: "failed-precondition", retryable: false, message: "Not available yet." },
  // The adulthood release paths while their flag is false (legal L-11). Nothing is read or written.
  ADULTHOOD_RELEASE_UNAVAILABLE: { canonical: "failed-precondition", retryable: false, message: "Not available yet." },
  // One answer for every refused release (no guardian step, under 18, wrong age group, 5-year guard).
  RELEASE_REFUSED: { canonical: "failed-precondition", retryable: false, message: "This can't be completed." },
  // children.setAgeGroup: only 11-12 to 13-17, on a child of this guardian.
  AGE_GROUP_CHANGE_REFUSED: { canonical: "failed-precondition", retryable: false, message: "This can't be changed." },
  // children.setAgeGroup while AGE_GROUP_CHANGE_ENABLED is false (CM-S4-01). Nothing is read or written.
  AGE_GROUP_CHANGE_UNAVAILABLE: { canonical: "failed-precondition", retryable: false, message: "Not available yet." },
};

export class DomainError extends Error {
  constructor(
    readonly code: DomainErrorCode,
    readonly details: Readonly<Record<string, string | number | boolean>> = {},
  ) {
    super(code);
    this.name = "DomainError";
  }
}
