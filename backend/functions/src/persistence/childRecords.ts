/**
 * WP-A family participation Slice 1 (spec r3 §3.4-§3.9): consent records, child setup codes, the Auth
 * operations the server-controlled registration needs, and the rate limits of the unauthenticated
 * callables (account.register, children.redeem).
 *
 * Nothing here ever stores a password, a token, a verification link, a date of birth or a plaintext
 * email address. Emails are held only as a keyed hash (the dedicated CHILD_EMAIL_HMAC_K1 keyring, D1).
 */
import { createHash, randomBytes } from "node:crypto";
import type { Firestore } from "firebase-admin/firestore";
import { Timestamp } from "firebase-admin/firestore";
import { DomainError } from "../contract/errors.js";
import { assertNotChildAccount } from "../domain/ageBand.js";
import type { ChildBand } from "../domain/ageBand.js";
import { childEmailHashFor } from "../eligibility/childEmailKeys.js";
import { EligibilityKeyUnavailableError } from "../eligibility/keys.js";
import type { KeyRing } from "../eligibility/keys.js";
import { paths } from "./paths.js";

// ---------------------------------------------------------------------------------------------
// Consent (spec r3 §3.9): method-agnostic, fail closed
// ---------------------------------------------------------------------------------------------

/**
 * - GUARDIAN_DECLARATION: the in-app declaration alone (proposed for teens; legal L-6).
 * - EMAIL_PLUS: option A, a code emailed to the parent's verified address (legal L-1/L-3; needs RD-2 sender).
 * - SIGNED_FORM: option B, a signed form recorded by the operator tool (legal L-1).
 */
export const CONSENT_METHODS = ["GUARDIAN_DECLARATION", "EMAIL_PLUS", "SIGNED_FORM"] as const;
export type ConsentMethod = (typeof CONSENT_METHODS)[number];
export type ConsentState = "PENDING_VERIFICATION" | "GRANTED" | "WITHDRAWN" | "EXPIRED";

/**
 * Which methods may be used. PRODUCTION HAS NONE ENABLED (index.ts passes NO_CONSENT_METHODS): no method
 * is approved by counsel yet, so children.invite refuses with CONSENT_METHOD_UNAVAILABLE and writes
 * nothing. Tests inject synthetic policies only (PL CM-WPA-FAMILY-IMPL-01). Pinned by a FORGE test.
 */
export interface ConsentPolicy {
  readonly enabled: ReadonlySet<ConsentMethod>;
  /** The method used for an age group (one per group; the in-app flow is identical for every method). */
  readonly methodFor: (band: ChildBand) => ConsentMethod;
}

export const NO_CONSENT_METHODS: ConsentPolicy = Object.freeze({
  enabled: new Set<ConsentMethod>(),
  methodFor: (band: ChildBand): ConsentMethod => (band === "TEEN_13_17" ? "GUARDIAN_DECLARATION" : "SIGNED_FORM"),
});

/**
 * WP-A Slice 2: the SYNTHETIC consent policy for the local Firebase Emulator Suite only. index.ts selects it
 * only when the runtime is the Functions emulator with a `demo-` project (DEMO_EMULATOR, the same gate as the
 * demo-only fake billing provider), so it can never apply to a deployed project. It lets the multi-emulator
 * journey exercise the real invitation flow. Not an approval of any method (legal L-1, L-3, L-6).
 */
export const DEMO_EMULATOR_SYNTHETIC_CONSENT: ConsentPolicy = Object.freeze({
  enabled: new Set<ConsentMethod>(["GUARDIAN_DECLARATION", "SIGNED_FORM"]),
  methodFor: NO_CONSENT_METHODS.methodFor,
});

/** Methods whose evidence is the in-app declaration itself, so consent is GRANTED at invitation. */
export const IMMEDIATE_METHODS: ReadonlySet<ConsentMethod> = new Set(["GUARDIAN_DECLARATION"]);

/**
 * The consent text version the guardian accepted. A placeholder until the legal pages are approved
 * (L-9); a GRANTED record always names the version it was granted under.
 */
export const CONSENT_POLICY_VERSION = "draft-2026-12-wp-a-s1";

const DAY_MS = 86_400_000;
/** RD-4 (PL 2026-12-22): a consent still PENDING_VERIFICATION after 7 days is EXPIRED. */
export const PENDING_CONSENT_TTL_MS = 7 * DAY_MS;
/** RD-4: an unredeemed setup code lives 48 hours (like invitations, INVITE_TTL_MS). */
export const SETUP_CODE_TTL_MS = 48 * 3_600_000;
/** Spec r3 §3.6: the claim lease, after which an unfinished redemption may be recovered. */
export const REDEEM_LEASE_MS = 10 * 60_000;
/** Spec r3 §3.6: failed redemptions of one code before it is locked (the parent can reissue). */
export const SETUP_CODE_MAX_FAILURES = 5;

/** The guardian's opaque reference to a child is the consent record's id (a Firestore auto-ID). */
export const consentRef = (db: Firestore, consentId: string) => db.doc(paths.consent(consentId));

// ---------------------------------------------------------------------------------------------
// Setup codes (spec r3 §3.6)
// ---------------------------------------------------------------------------------------------

export type SetupCodeState = "ISSUED" | "CLAIMED" | "PENDING_VERIFICATION" | "ACTIVE" | "DEAD";

/** Domain-separated from invitations (`invite:`), so setup codes and invitation codes never match. */
export function setupCodeHash(code: string): string {
  return createHash("sha256").update(`child-setup:${code}`, "utf8").digest("hex");
}

/** The keyed hash of an authorized email under the keyring's primary key. */
export function emailHashOf(ring: KeyRing, normalizedEmail: string): string {
  return childEmailHashFor(ring, ring.primary, normalizedEmail);
}

/** Compare against a stored hash using the key it was made with (rotation-safe; fails closed). */
export function emailMatches(ring: KeyRing, stored: unknown, normalizedEmail: string): boolean {
  if (typeof stored !== "string") return false;
  const keyId = stored.slice(0, Math.max(0, stored.indexOf(".")));
  if (!ring.keys.some((k) => k.id === keyId)) return false;
  return childEmailHashFor(ring, keyId, normalizedEmail) === stored;
}

/** The child-email keyring, or INTERNAL when it is missing or invalid (fail closed; never a fallback key). */
export function loadChildEmailKeys(source: (() => KeyRing) | undefined): KeyRing {
  if (source === undefined) throw new DomainError("INTERNAL");
  try {
    return source();
  } catch (err) {
    if (err instanceof EligibilityKeyUnavailableError) throw new DomainError("INTERNAL");
    throw err;
  }
}

/** A Firebase Auth uid generated by the server before the account exists (28 base62-like chars). */
export function newServerUid(): string {
  return randomBytes(21).toString("base64url").replace(/[-_]/g, "x");
}

// ---------------------------------------------------------------------------------------------
// Auth (port, so tests can inject failures; the real adapter is the Admin SDK)
// ---------------------------------------------------------------------------------------------

export type CreateUserOutcome = "CREATED" | "UID_EXISTS" | "EMAIL_EXISTS";

export interface ServerAuthPort {
  /** Create an account. Never changes an existing account. */
  create(input: { readonly uid: string; readonly email: string; readonly password: string }): Promise<CreateUserOutcome>;
  /** The account's email (normalized), or null when the uid has no account. */
  emailOf(uid: string): Promise<string | null>;
  /** The account's normalized email and creation time, or null when the uid has no account. */
  lookup(uid: string): Promise<{ readonly email: string; readonly createdAtMillis: number } | null>;
  /** Delete an account. A missing account is success. */
  remove(uid: string): Promise<void>;
  /** Revoke refresh tokens. A missing account is success. */
  revokeSessions(uid: string): Promise<void>;
  /** WP-A Slice 4 (children.export): the Auth record's personal facts, or null. A read only. */
  profile(uid: string): Promise<AuthProfile | null>;
}

export interface AuthProfile {
  readonly email: string;
  readonly emailVerified: boolean;
  readonly createdAt: string | null;
  readonly lastSignInAt: string | null;
}

interface AdminAuthLike {
  createUser(props: { uid: string; email: string; password: string; emailVerified: boolean }): Promise<unknown>;
  getUser(uid: string): Promise<{
    readonly email?: string | undefined;
    readonly emailVerified?: boolean | undefined;
    readonly metadata?: { readonly creationTime?: string | undefined; readonly lastSignInTime?: string | null | undefined };
  }>;
  deleteUser(uid: string): Promise<void>;
  revokeRefreshTokens(uid: string): Promise<void>;
}

const codeOf = (err: unknown) => (err as { code?: unknown })?.code;

export function firebaseServerAuthPort(auth: AdminAuthLike): ServerAuthPort {
  return {
    async create({ uid, email, password }) {
      try {
        // Spec r3 §3.4: never emailVerified on the server's say-so; the person proves the inbox.
        await auth.createUser({ uid, email, password, emailVerified: false });
        return "CREATED";
      } catch (err) {
        if (codeOf(err) === "auth/uid-already-exists") return "UID_EXISTS";
        if (codeOf(err) === "auth/email-already-exists") return "EMAIL_EXISTS";
        throw err;
      }
    },
    async emailOf(uid) {
      try {
        const u = await auth.getUser(uid);
        return typeof u.email === "string" ? u.email.trim().toLowerCase() : "";
      } catch (err) {
        if (codeOf(err) === "auth/user-not-found") return null;
        throw err;
      }
    },
    async lookup(uid) {
      try {
        const u = await auth.getUser(uid);
        const created = Date.parse(u.metadata?.creationTime ?? "");
        return { email: typeof u.email === "string" ? u.email.trim().toLowerCase() : "", createdAtMillis: Number.isFinite(created) ? created : 0 };
      } catch (err) {
        if (codeOf(err) === "auth/user-not-found") return null;
        throw err;
      }
    },
    async remove(uid) {
      try {
        await auth.deleteUser(uid);
      } catch (err) {
        if (codeOf(err) !== "auth/user-not-found") throw err;
      }
    },
    async revokeSessions(uid) {
      try {
        await auth.revokeRefreshTokens(uid);
      } catch (err) {
        if (codeOf(err) !== "auth/user-not-found") throw err;
      }
    },
    async profile(uid) {
      try {
        const u = await auth.getUser(uid);
        const iso = (v: string | null | undefined) => {
          const t = Date.parse(v ?? "");
          return Number.isFinite(t) ? new Date(t).toISOString() : null;
        };
        return {
          email: typeof u.email === "string" ? u.email.trim().toLowerCase() : "",
          emailVerified: u.emailVerified === true,
          createdAt: iso(u.metadata?.creationTime),
          lastSignInAt: iso(u.metadata?.lastSignInTime),
        };
      } catch (err) {
        if (codeOf(err) === "auth/user-not-found") return null;
        throw err;
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Rate limits for the unauthenticated callables (spec r3 §3.5, §3.6)
// ---------------------------------------------------------------------------------------------

export const PUBLIC_WINDOW_MS = 3_600_000;
export const PUBLIC_LIMITS = {
  /** account.register attempts per email address per hour. */
  registerPerEmail: 5,
  /** account.register attempts per source address per hour. */
  registerPerSource: 20,
  /** children.redeem attempts per email address per hour. */
  redeemPerEmail: 10,
  /** children.redeem attempts per source address per hour. */
  redeemPerSource: 20,
  /** WP-A Slice 4: date-of-birth attempts (account.confirmAdult, account.requestAdulthood) per account per hour. */
  adulthoodPerAccount: 5,
} as const;

/** The document id of a rate-limit window: a hash, never the raw email or address. */
export function throttleKey(kind: string, value: string): string {
  return createHash("sha256").update(`bc-public-throttle:v1:${kind}:${value}`, "utf8").digest("hex");
}

/**
 * Count one attempt against each key and refuse (RATE_LIMITED) once any key has reached its limit within
 * the window. Its own transaction, committed before the command runs, so failed attempts count too.
 * Records hold only a count and two timestamps; the retention sweep removes them (publicThrottles).
 */
export async function consumePublicQuota(
  db: Firestore,
  nowMillis: number,
  keys: readonly { readonly key: string; readonly limit: number }[],
): Promise<void> {
  const refs = keys.map((k) => db.doc(paths.publicThrottle(k.key)));
  const limited = await db.runTransaction(async (tx) => {
    const snaps = await tx.getAll(...refs);
    let over = false;
    snaps.forEach((snap, i) => {
      const start = snap.get("windowStart");
      const inWindow = start instanceof Timestamp && nowMillis - start.toMillis() < PUBLIC_WINDOW_MS;
      const count = inWindow && typeof snap.get("count") === "number" ? (snap.get("count") as number) : 0;
      if (count >= (keys[i]?.limit ?? 0)) over = true;
      tx.set(refs[i]!, {
        count: count + 1,
        windowStart: inWindow ? start : Timestamp.fromMillis(nowMillis),
        updatedAt: Timestamp.fromMillis(nowMillis),
      });
    });
    return over;
  });
  if (limited) throw new DomainError("RATE_LIMITED");
}

/**
 * Spec r3 §3.7 restrictions, read inside the caller's transaction before any write: a child account may
 * not create a family, accept an ordinary invitation, preview one, leave its family, set its own profile
 * or bind trial eligibility. Throws CHILD_ACCOUNT_RESTRICTED.
 */
export async function assertNotChildInTx(tx: import("firebase-admin/firestore").Transaction, db: Firestore, uid: string): Promise<void> {
  const user = await tx.get(db.doc(paths.user(uid)));
  assertNotChildAccount(user.exists ? user.data() : undefined);
}

// ---------------------------------------------------------------------------------------------
// WP-A Slice 4 (spec r7 §11): legally dependent features, built but DISABLED in production
// ---------------------------------------------------------------------------------------------

/**
 * Each flag is false in production and pinned by a FORGE test (scripts/forge/tests/wp-a-family.test.mjs).
 * Turning one on needs counsel's determination and PL authorization, recorded in the register. Tests inject
 * a ChildFeatures object with the flag on (SYNTHETIC, isolated emulator only).
 * - PARENTAL_ACCESS_ENABLED: children.get and children.export (legal L-10, L-6). The support path stays the channel.
 * - ADULTHOOD_RELEASE_ENABLED: the two-party release (children.release, account.confirmAdult) (legal L-11).
 * - ADULTHOOD_SELF_RELEASE_ENABLED: the self path without parental cooperation (account.requestAdulthood,
 *   children.objectAdulthood, the completion worker, the support resolution) (legal L-11, RD-2).
 * - AGE_GROUP_CHANGE_ENABLED: children.setAgeGroup, 11-12 to 13-17 (CM-S4-01; legal L-5, L-6, L-11). The change
 *   ends under-13 handling (guardian delete, the under-13 retention cascade) on the guardian's word alone.
 * - PARENTAL_EXPORT_SUPPORT_ENABLED: the operator support export for a guardian's request (Slice 5, T-2;
 *   legal L-10: what a guardian may receive and through which channel).
 */
export const PARENTAL_ACCESS_ENABLED = false;
export const ADULTHOOD_RELEASE_ENABLED = false;
export const ADULTHOOD_SELF_RELEASE_ENABLED = false;
export const AGE_GROUP_CHANGE_ENABLED = false;
export const PARENTAL_EXPORT_SUPPORT_ENABLED = false;

export interface ChildFeatures {
  readonly parentalAccess: boolean;
  readonly adulthoodRelease: boolean;
  readonly adulthoodSelfRelease: boolean;
  readonly ageGroupChange: boolean;
  readonly parentalExportSupport: boolean;
}

export const PRODUCTION_CHILD_FEATURES: ChildFeatures = Object.freeze({
  parentalAccess: PARENTAL_ACCESS_ENABLED,
  adulthoodRelease: ADULTHOOD_RELEASE_ENABLED,
  adulthoodSelfRelease: ADULTHOOD_SELF_RELEASE_ENABLED,
  ageGroupChange: AGE_GROUP_CHANGE_ENABLED,
  parentalExportSupport: PARENTAL_EXPORT_SUPPORT_ENABLED,
});

/** Spec r7 §11.3: the guardian's release step stays valid this long for the young adult's confirmation. */
export const RELEASE_REQUEST_TTL_MS = 30 * DAY_MS;
/** Spec r3 §3.7.3: no release earlier than 5 years after an 11-12 age group was set. */
export const CHILD_GROUP_MIN_RELEASE_MS = 5 * 365 * DAY_MS + 2 * DAY_MS;
/** Spec r7 §11.3: the self path's waiting period, during which the guardian can object. PLACEHOLDER (L-11). */
export const ADULTHOOD_WAITING_PERIOD_MS = 14 * DAY_MS;

/** Setup-code purposes: SETUP creates the account (children.redeem); REJOIN binds an existing one (children.rejoin). */
export type SetupCodePurpose = "SETUP" | "REJOIN";
/** A code or consent without `purpose` predates Slice 4 and is a SETUP code. */
export function purposeOf(value: unknown): SetupCodePurpose | "MALFORMED" {
  if (value === undefined || value === null || value === "SETUP") return "SETUP";
  return value === "REJOIN" ? "REJOIN" : "MALFORMED";
}
