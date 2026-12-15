/**
 * BC-RET-01 contract amendment (Operation Packraft; PL D-1, P-1, P-3): an offline item operation may be
 * applied only while it is younger than 21 days, judged by the server's clock against the operation's
 * original creation time (`operationCreatedAtMs`, Unix epoch milliseconds, set once by the client).
 *
 * Limitation (documented, not engineered around): the creation time comes from the device clock when the
 * operation was made. The server can't establish the true creation time of an operation whose device
 * clock was already wrong then. A clock that was ahead by more than the 1-hour future tolerance is caught; one ahead by
 * up to an hour makes the operation look up to an hour younger (it stays sendable up to an hour longer); one that was
 * behind makes the operation look older, so it expires early (fails safe). Authorization, membership,
 * revocation and epoch checks never depend on this value.
 *
 * Authoritative shopping-list items never expire by age (Operation Detector): this applies to pending
 * operations only.
 */

/** 21 days: an operation this old or older is expired (the boundary itself is expired). */
export const OPERATION_MAX_AGE_MS = 1_814_400_000;
/**
 * CipherMuse contract, PL F-1 correction: the largest accepted amount by which the creation time may be
 * ahead of the server (1 hour; exactly 1 hour is accepted). Was 5 minutes before the F-1 correction.
 */
export const OPERATION_FUTURE_TOLERANCE_MS = 3_600_000;

export type OperationAgeCheck = "OK" | "EXPIRED" | "FUTURE";

export function checkOperationAge(operationCreatedAtMs: number, nowMillis: number): OperationAgeCheck {
  if (operationCreatedAtMs - nowMillis > OPERATION_FUTURE_TOLERANCE_MS) return "FUTURE";
  if (nowMillis - operationCreatedAtMs >= OPERATION_MAX_AGE_MS) return "EXPIRED";
  return "OK";
}
