/**
 * BC-ELIG-01 eligibility keys (architecture document 14 §2; D-ELIG-K1).
 *
 * Each key is its own Secret Manager secret (ELIG_HMAC_K1, ELIG_HMAC_K2, …) holding ONE version,
 * created by the PL without the `firebase-managed` label (firebase-tools 15.34.1 `functions:secrets:set`
 * and `functions:secrets:prune` destroy unreferenced versions of labelled secrets). Every key listed
 * here stays bound to the eligibility functions until it is retired; a FORGE self-test checks the
 * binding (NC-243). No production secret is created by BC-ELIG-01.
 *
 * Lookups use every live key; new records use the primary. In the Functions emulator with a `demo-`
 * project only, a deterministic TEST key (not a secret) replaces Secret Manager.
 */
import { createHash, createHmac } from "node:crypto";

export interface KeyConfig {
  readonly id: string;
  /** Secret Manager secret name (one version, never `functions:secrets:set`). */
  readonly secret: string;
}

/** The live keyring. Add a key to rotate; remove one only after the retirement check passes. */
export const ELIGIBILITY_KEYRING_CONFIG: { readonly primary: string; readonly keys: readonly KeyConfig[] } = {
  primary: "k1",
  keys: [{ id: "k1", secret: "ELIG_HMAC_K1" }],
};

export interface EligibilityKey {
  readonly id: string;
  readonly material: Buffer;
}

export interface KeyRing {
  readonly primary: string;
  readonly keys: readonly EligibilityKey[];
}

const MIN_KEY_BYTES = 32;

export class EligibilityKeyUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EligibilityKeyUnavailableError";
  }
}

function keyOf(ring: KeyRing, id: string): EligibilityKey {
  const k = ring.keys.find((x) => x.id === id);
  if (!k) throw new EligibilityKeyUnavailableError(`eligibility key ${id} is not live`);
  return k;
}

function hmac(key: EligibilityKey, message: string): string {
  return createHmac("sha256", key.material).update(message, "utf8").digest("base64url");
}

/** trialEligibility document id for a normalized verified email under one key. */
export function recordIdFor(ring: KeyRing, keyId: string, normalizedEmail: string): string {
  return `${keyId}.${hmac(keyOf(ring, keyId), `bc-trial-elig:v1:${normalizedEmail}`)}`;
}

/** This account's holder token for records under one key (a keyed hash, never the uid). */
export function holderTokenFor(ring: KeyRing, keyId: string, uid: string): string {
  return hmac(keyOf(ring, keyId), `bc-elig-holder:v1:${uid}`);
}

/** The key id a record id was made with. */
export function keyIdOf(recordId: string): string {
  return recordId.slice(0, Math.max(0, recordId.indexOf(".")));
}

/** Validate and build a keyring; fails closed on a missing, short or duplicate key. */
export function makeKeyRing(primary: string, keys: readonly EligibilityKey[]): KeyRing {
  if (keys.length === 0) throw new EligibilityKeyUnavailableError("no eligibility keys");
  const ids = new Set<string>();
  for (const k of keys) {
    if (!/^k[0-9]+$/.test(k.id)) throw new EligibilityKeyUnavailableError(`bad key id ${k.id}`);
    if (ids.has(k.id)) throw new EligibilityKeyUnavailableError(`duplicate key id ${k.id}`);
    if (k.material.length < MIN_KEY_BYTES) throw new EligibilityKeyUnavailableError(`key ${k.id} is shorter than ${MIN_KEY_BYTES} bytes`);
    ids.add(k.id);
  }
  if (!ids.has(primary)) throw new EligibilityKeyUnavailableError(`primary key ${primary} is not live`);
  return { primary, keys };
}

/** Hosted: secret values are base64 key material (≥ 32 bytes). `valueOf` reads a bound secret. */
export function keyRingFromSecrets(valueOf: (secretName: string) => string): KeyRing {
  return makeKeyRing(
    ELIGIBILITY_KEYRING_CONFIG.primary,
    ELIGIBILITY_KEYRING_CONFIG.keys.map((k) => {
      const value = valueOf(k.secret);
      if (typeof value !== "string" || value.length === 0) throw new EligibilityKeyUnavailableError(`secret ${k.secret} is empty`);
      return { id: k.id, material: Buffer.from(value, "base64") };
    }),
  );
}

/**
 * Functions emulator with a `demo-` project ONLY: deterministic test keys derived from the project id.
 * Not secret and never valid elsewhere (the caller checks the runtime; this checks the project id).
 */
export function emulatorKeyRing(projectId: string, keyIds: readonly string[] = ELIGIBILITY_KEYRING_CONFIG.keys.map((k) => k.id), primary = ELIGIBILITY_KEYRING_CONFIG.primary): KeyRing {
  if (!projectId.startsWith("demo-")) throw new EligibilityKeyUnavailableError("the emulator test key is only for demo- projects");
  return makeKeyRing(
    primary,
    keyIds.map((id) => ({ id, material: createHash("sha256").update(`bc-elig-emulator-test-key:${projectId}:${id}`).digest() })),
  );
}
