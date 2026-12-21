/**
 * WP-D (R5 §2.2, §2.6; D-R3-2, D-R5-3): the hosted readiness attestation (format version 2).
 *
 * A PL-written record, "as of recordedAt", that the hosted obligations O-1..O-7 were recorded for the
 * deployed backend. It is historical evidence, never live verification, and never subject evidence:
 * a missing, expired, invalid, unknown-version or incompatible attestation only CAPS a hosted verify
 * at INCOMPLETE (HOSTED_READINESS_NOT_ESTABLISHED). The checks still run and are reported.
 *
 * Compatibility (IMP-1): the attestation's deployedBackendCommit must equal the commit of the clean
 * tool checkout that runs verify. The operator runs WP-D from exactly the deployed commit, so the
 * verification matrix is the one FORGE verified for that commit (structural literal pins included).
 * The deployed indexes hash must equal the hash of that commit's backend/firestore.indexes.json.
 */
import { createHash } from "node:crypto";
import { canonicalJson } from "./correlationStore.js";

export const ATTESTATION_FORMAT = "bc-wpd-readiness";
export const ATTESTATION_VERSION = 2;
/** PL-ratified (CM-WPD-PL-OPS-02, D-R5-3): 2,592,000 seconds (30 elapsed days). */
export const MAX_ATTESTATION_AGE_MS = 2_592_000 * 1000;
export const OBLIGATIONS = ["O-1", "O-2", "O-3", "O-4", "O-5", "O-6", "O-7"] as const;

export type ReadinessReason =
  | "ATTESTATION_MISSING"
  | "ATTESTATION_INVALID"
  | "ATTESTATION_VERSION_UNKNOWN"
  | "ATTESTATION_PROJECT_MISMATCH"
  | "ATTESTATION_EXPIRED"
  | "ATTESTATION_AGE_EXCEEDED"
  | "BACKEND_COMMIT_INCOMPATIBLE"
  | "TOOL_CHECKOUT_NOT_CLEAN"
  | "INDEXES_HASH_MISMATCH"
  | "OBLIGATION_NOT_RECORDED";

export type Readiness =
  | { readonly state: "ATTESTED"; readonly recordedAt: string; readonly expiresAt: string; readonly attestation: string }
  | { readonly state: "NOT_ESTABLISHED"; readonly reason: ReadinessReason }
  | { readonly state: "EMULATOR" };

export interface ReadinessContext {
  readonly projectId: string;
  /** Snapshot read time of the verify transaction (server time), in milliseconds. */
  readonly readTimeMillis: number;
  /** Commit of the tool checkout, or null if the checkout is not clean (or git is unavailable). */
  readonly toolCommit: string | null;
  /** SHA-256 of backend/firestore.indexes.json in the tool checkout. */
  readonly indexesHash: string;
}

const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
const time = (v: unknown) => (typeof v === "string" && RFC3339.test(v) ? Date.parse(v) : NaN);

export function attestationHash(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

/** Evaluates the attestation text (null when the file is absent). Never throws. */
export function evaluateReadiness(rawText: string | null, ctx: ReadinessContext): Readiness {
  const no = (reason: ReadinessReason): Readiness => ({ state: "NOT_ESTABLISHED", reason });
  if (rawText === null) return no("ATTESTATION_MISSING");
  let a: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return no("ATTESTATION_INVALID");
    a = parsed as Record<string, unknown>;
  } catch {
    return no("ATTESTATION_INVALID");
  }
  if (a["format"] !== ATTESTATION_FORMAT) return no("ATTESTATION_INVALID");
  if (a["version"] !== ATTESTATION_VERSION) return no("ATTESTATION_VERSION_UNKNOWN"); // caps; never UNSUPPORTED
  const keys = ["format", "version", "projectId", "recordedAt", "expiresAt", "deployedBackendCommit", "deployedIndexesHash", "obligations", "supersedes", "contentChecksum"];
  if (Object.keys(a).length !== keys.length || !keys.every((k) => k in a)) return no("ATTESTATION_INVALID");
  const { contentChecksum, ...body } = a;
  if (contentChecksum !== createHash("sha256").update(canonicalJson(body)).digest("hex")) return no("ATTESTATION_INVALID");
  if (a["supersedes"] !== null && !(typeof a["supersedes"] === "string" && HEX64.test(a["supersedes"]))) return no("ATTESTATION_INVALID");
  const recorded = time(a["recordedAt"]);
  const expires = time(a["expiresAt"]);
  if (Number.isNaN(recorded) || Number.isNaN(expires) || expires <= recorded) return no("ATTESTATION_INVALID");
  if (a["projectId"] !== ctx.projectId) return no("ATTESTATION_PROJECT_MISMATCH");
  if (expires - recorded > MAX_ATTESTATION_AGE_MS) return no("ATTESTATION_AGE_EXCEEDED");
  if (ctx.readTimeMillis >= expires) return no("ATTESTATION_EXPIRED");
  if (ctx.readTimeMillis < recorded) return no("ATTESTATION_INVALID");
  const obligations = a["obligations"] as Record<string, unknown> | null;
  if (typeof obligations !== "object" || obligations === null || Object.keys(obligations).length !== OBLIGATIONS.length) return no("ATTESTATION_INVALID");
  for (const id of OBLIGATIONS) {
    const o = obligations[id] as Record<string, unknown> | undefined;
    if (typeof o !== "object" || o === null || o["status"] !== "RECORDED" || Number.isNaN(time(o["recordedAt"])) || typeof o["evidenceRef"] !== "string" || o["evidenceRef"] === "") {
      return no("OBLIGATION_NOT_RECORDED");
    }
  }
  if (ctx.toolCommit === null) return no("TOOL_CHECKOUT_NOT_CLEAN");
  if (typeof a["deployedBackendCommit"] !== "string" || !HEX40.test(a["deployedBackendCommit"]) || a["deployedBackendCommit"] !== ctx.toolCommit) return no("BACKEND_COMMIT_INCOMPATIBLE");
  if (a["deployedIndexesHash"] !== ctx.indexesHash) return no("INDEXES_HASH_MISMATCH");
  return { state: "ATTESTED", recordedAt: a["recordedAt"] as string, expiresAt: a["expiresAt"] as string, attestation: attestationHash(rawText) };
}
