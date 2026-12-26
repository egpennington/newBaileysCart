/**
 * WP-A family participation Slice 1, CM-WPA-SLICE1-REVIEW-01 D1: the DEDICATED child-email HMAC key.
 * Separate from the eligibility keys (eligibility/keys.ts) so that only the three functions that need a
 * keyed child-email hash (account.register, children.invite, children.redeem) are bound to it, and the
 * eligibility key stays bound to its own functions only.
 *
 * Provisioning (PL, at deployment; NOT created by this change): Secret Manager secret CHILD_EMAIL_HMAC_K1,
 * one version of at least 32 random bytes (base64), created without the `firebase-managed` label (as the
 * eligibility keys), `secretAccessor` for the functions' runtime service account on this secret only, and
 * recorded in the readiness attestation. Rotation: add k2 here; stored hashes carry their key id.
 *
 * Local: in the Functions emulator with a `demo-` project only, a deterministic TEST key (not a secret),
 * derived with its own label so it never equals an eligibility test key.
 */
import { createHash, createHmac } from "node:crypto";
import { EligibilityKeyUnavailableError, makeKeyRing } from "./keys.js";
import type { KeyConfig, KeyRing } from "./keys.js";

export const CHILD_EMAIL_KEYRING_CONFIG: { readonly primary: string; readonly keys: readonly KeyConfig[] } = {
  primary: "k1",
  keys: [{ id: "k1", secret: "CHILD_EMAIL_HMAC_K1" }],
};

/** The keyed hash of a normalized child email under one key: `<keyId>.<base64url HMAC-SHA256>`. */
export function childEmailHashFor(ring: KeyRing, keyId: string, normalizedEmail: string): string {
  const key = ring.keys.find((k) => k.id === keyId);
  if (!key) throw new EligibilityKeyUnavailableError(`child-email key ${keyId} is not live`);
  return `${keyId}.${createHmac("sha256", key.material).update(`bc-child-email:v1:${normalizedEmail}`, "utf8").digest("base64url")}`;
}

/** Hosted: secret values are base64 key material (at least 32 bytes). */
export function childEmailKeyRingFromSecrets(valueOf: (secretName: string) => string): KeyRing {
  return makeKeyRing(
    CHILD_EMAIL_KEYRING_CONFIG.primary,
    CHILD_EMAIL_KEYRING_CONFIG.keys.map((k) => {
      const value = valueOf(k.secret);
      if (typeof value !== "string" || value.length === 0) throw new EligibilityKeyUnavailableError(`secret ${k.secret} is empty`);
      return { id: k.id, material: Buffer.from(value, "base64") };
    }),
  );
}

/** Functions emulator with a `demo-` project ONLY. */
export function emulatorChildEmailKeyRing(projectId: string, keyIds: readonly string[] = CHILD_EMAIL_KEYRING_CONFIG.keys.map((k) => k.id)): KeyRing {
  if (!projectId.startsWith("demo-")) throw new EligibilityKeyUnavailableError("the emulator test key is only for demo- projects");
  return makeKeyRing(
    CHILD_EMAIL_KEYRING_CONFIG.primary,
    keyIds.map((id) => ({ id, material: createHash("sha256").update(`bc-child-email-emulator-test-key:${projectId}:${id}`).digest() })),
  );
}
