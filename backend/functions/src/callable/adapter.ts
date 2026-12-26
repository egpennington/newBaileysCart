/**
 * Callable adapter (W-01 decision D-2, Option A): domain rejections become native HttpsError
 * with the full API v0.4 rejection envelope as `details`. Unexpected failures are logged
 * server-side and returned as a sanitized INTERNAL rejection.
 */
import { logger } from "firebase-functions";
import { HttpsError } from "firebase-functions/v2/https";
import { rejectionEnvelope } from "../contract/envelope.js";
import { DomainError, ERROR_SPECS } from "../contract/errors.js";
import type { DomainErrorCode } from "../contract/errors.js";
import { echoableOpId } from "../contract/validate.js";
import type { Actor } from "../commands/familiesCreate.js";

/** The subset of CallableRequest the adapter reads; keeps the adapter testable without the runtime. */
export interface CallableInput {
  readonly auth?: { readonly uid?: unknown; readonly token?: Readonly<Record<string, unknown>> } | undefined;
  readonly data: unknown;
  /** WP-A Slice 1: the HTTP request, read only for the source address of unauthenticated callables. */
  readonly rawRequest?: { readonly ip?: unknown } | undefined;
}

export type Handler<T> = (actor: Actor, data: unknown) => Promise<T>;

export function toHttpsError(code: DomainErrorCode, opId: string | null, details?: DomainError["details"]): HttpsError {
  const spec = ERROR_SPECS[code];
  return new HttpsError(spec.canonical, spec.message, rejectionEnvelope(opId, code, details));
}

/**
 * Fail closed: the emulator accepts forged and malformed tokens (W-01 D-5), and production
 * code must not assume a non-null auth context carries a usable uid.
 */
export function authenticate(input: CallableInput): Actor {
  const uid = input.auth?.uid;
  if (typeof uid !== "string" || uid.trim() === "") {
    throw new DomainError("UNAUTHENTICATED");
  }
  // Verified-email and sign-in time come only from the authenticated token, never from the body.
  const emailVerified = input.auth?.token?.["email_verified"] === true;
  const authTime = input.auth?.token?.["auth_time"];
  return typeof authTime === "number" && Number.isSafeInteger(authTime)
    ? { uid, emailVerified, authTimeSeconds: authTime }
    : { uid, emailVerified };
}

/** Server-side sink for unexpected failures; injectable so tests can assert what is logged (T-GAP-9). */
export type FailureLog = (message: string, record: { readonly command: string; readonly error: string | undefined }) => void;

const defaultFailureLog: FailureLog = (message, record) => logger.error(message, record);

export async function runCallable<T>(
  command: string,
  input: CallableInput,
  handler: Handler<T>,
  log: FailureLog = defaultFailureLog,
): Promise<T> {
  const opId = echoableOpId(input.data);
  try {
    return await handler(authenticate(input), input.data);
  } catch (err) {
    if (err instanceof DomainError) throw toHttpsError(err.code, opId, err.details);
    log("Unhandled callable failure", { command, error: err instanceof Error ? err.stack : String(err) });
    throw toHttpsError("INTERNAL", opId);
  }
}

/**
 * WP-A Slice 1: the context of an UNAUTHENTICATED callable (account.register, children.redeem). These
 * create accounts, so no signed-in user exists yet; App Check is still enforced (callable/appCheck.ts).
 * Only the source address is passed on, for rate limiting; it is never stored (only its hash).
 */
export interface PublicContext {
  readonly source: string | null;
}

export type PublicHandler<T> = (ctx: PublicContext, data: unknown) => Promise<T>;

export function publicContext(input: CallableInput): PublicContext {
  const ip = input.rawRequest?.ip;
  return { source: typeof ip === "string" && ip !== "" ? ip : null };
}

/** Same error mapping and failure log as runCallable (the log records only the command and the error). */
export async function runPublicCallable<T>(
  command: string,
  input: CallableInput,
  handler: PublicHandler<T>,
  log: FailureLog = defaultFailureLog,
): Promise<T> {
  const opId = echoableOpId(input.data);
  try {
    return await handler(publicContext(input), input.data);
  } catch (err) {
    if (err instanceof DomainError) throw toHttpsError(err.code, opId, err.details);
    log("Unhandled callable failure", { command, error: err instanceof Error ? err.stack : String(err) });
    throw toHttpsError("INTERNAL", opId);
  }
}
