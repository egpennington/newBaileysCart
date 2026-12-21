/**
 * WP-D (R5 §8.2, §5.8; D-R2-5, D-R5-4): runtime identity enforcement before any data read.
 *
 * Two profiles:
 *  - READ_ONLY   (account-status inspect/verify): impersonated ADC targeting the read-only SA; the
 *    token belongs to it; the three read permissions granted and no write permission granted.
 *  - DESTRUCTIVE (bound delete-account, scrub-reverse-edges): impersonated ADC targeting the
 *    destructive SA; the token belongs to it; the required write set granted and NONE of the
 *    over-privilege sentinels (so Owner, Editor or over-broad roles are refused). A person's own
 *    credentials (`authorized_user`, e.g. the Owner account) are always refused.
 *
 * Every Google call goes through the injectable IdentityPort. The real adapter lives OUTSIDE the
 * deployed source tree (scripts/ops/lib/wpd-google-identity.mjs) so that backend/functions/src keeps
 * the billing B1 isolation invariant (PL-PP-WP03-33: no network, no credential loading); the operator
 * wrappers inject it. Tests use fakes and never contact Google. The access token is never printed,
 * logged or persisted. Whether these Google APIs behave this way under impersonated ADC is
 * hosted obligation O-1/O-7 (NOT_RUN).
 */
export type IdentityProfile = "READ_ONLY" | "DESTRUCTIVE";

export const READ_PERMISSIONS = ["datastore.entities.get", "datastore.entities.list", "firebaseauth.users.get"] as const;
export const READ_ONLY_FORBIDDEN = [
  "datastore.entities.create",
  "datastore.entities.update",
  "datastore.entities.delete",
  "datastore.databases.export",
  "firebaseauth.users.update",
  "firebaseauth.users.delete",
] as const;
export const DESTRUCTIVE_REQUIRED = [
  "datastore.entities.get",
  "datastore.entities.list",
  "datastore.entities.create",
  "datastore.entities.update",
  "datastore.entities.delete",
  "firebaseauth.users.get",
  "firebaseauth.users.update",
  "firebaseauth.users.delete",
] as const;
/** The Firestore subset, for scrub-reverse-edges (no Auth). */
export const REMEDIATION_REQUIRED = DESTRUCTIVE_REQUIRED.filter((p) => p.startsWith("datastore."));
/** Over-privilege sentinels (to be confirmed against current Google documentation at O-1/O-7). */
export const OVER_PRIVILEGE_SENTINELS = [
  "resourcemanager.projects.setIamPolicy",
  "iam.serviceAccounts.actAs",
  "iam.serviceAccountKeys.create",
  "datastore.databases.export",
  "datastore.databases.delete",
  "firebase.projects.update",
  "cloudfunctions.functions.update",
  "datastore.indexes.create",
] as const;

export interface AdcInfo {
  readonly type: string | null;
  /** Service account email parsed from service_account_impersonation_url, or null. */
  readonly impersonationTarget: string | null;
}

export interface IdentityPort {
  adc(): AdcInfo;
  accessToken(): Promise<string>;
  tokenEmail(token: string): Promise<string | null>;
  grantedPermissions(token: string, projectId: string, permissions: readonly string[]): Promise<readonly string[]>;
}

export class IdentityRefusedError extends Error {
  constructor(readonly code: "IDENTITY_REFUSED" | "DESTRUCTIVE_IDENTITY_REFUSED", readonly detail: string) {
    super(code);
  }
}

export interface IdentityRequirement {
  readonly profile: IdentityProfile;
  /** The configured service-account email for this profile. */
  readonly expectedServiceAccount: string;
  readonly projectId: string;
  /** DESTRUCTIVE only: the required permission set (delete-account vs remediation). */
  readonly required?: readonly string[];
}

/** Throws IdentityRefusedError unless every step passes. */
export async function enforceIdentity(port: IdentityPort, req: IdentityRequirement): Promise<void> {
  const code = req.profile === "READ_ONLY" ? "IDENTITY_REFUSED" : "DESTRUCTIVE_IDENTITY_REFUSED";
  const refuse = (detail: string) => new IdentityRefusedError(code, detail);
  let adc: AdcInfo;
  try {
    adc = port.adc();
  } catch {
    throw refuse("ADC_UNREADABLE");
  }
  if (adc.type === "authorized_user") throw refuse("USER_CREDENTIALS"); // a person's own (e.g. Owner) credentials
  if (adc.type !== "impersonated_service_account") throw refuse("ADC_TYPE");
  if (adc.impersonationTarget === null || adc.impersonationTarget.toLowerCase() !== req.expectedServiceAccount.toLowerCase()) throw refuse("ADC_TARGET");
  let token: string;
  try {
    token = await port.accessToken();
  } catch {
    throw refuse("TOKEN_UNAVAILABLE");
  }
  let email: string | null;
  try {
    email = await port.tokenEmail(token);
  } catch {
    throw refuse("TOKENINFO_FAILED");
  }
  if (email === null || email.toLowerCase() !== req.expectedServiceAccount.toLowerCase()) throw refuse("TOKEN_IDENTITY");
  const required = req.profile === "READ_ONLY" ? READ_PERMISSIONS : (req.required ?? DESTRUCTIVE_REQUIRED);
  const forbidden = req.profile === "READ_ONLY" ? READ_ONLY_FORBIDDEN : OVER_PRIVILEGE_SENTINELS;
  let granted: ReadonlySet<string>;
  try {
    granted = new Set(await port.grantedPermissions(token, req.projectId, [...new Set([...required, ...forbidden])]));
  } catch {
    throw refuse("PERMISSION_CHECK_FAILED");
  }
  for (const p of required) if (!granted.has(p)) throw refuse("REQUIRED_PERMISSION_MISSING");
  for (const p of forbidden) if (granted.has(p)) throw refuse("FORBIDDEN_PERMISSION_GRANTED");
}
