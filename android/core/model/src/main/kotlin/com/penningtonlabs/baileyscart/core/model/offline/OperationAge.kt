package com.penningtonlabs.baileyscart.core.model.offline

/**
 * BC-RET-01 (Operation Packraft; PL D-1, P-1 superseding D-9, P-2): a pending offline operation may be
 * sent only while it is younger than 21 days, measured from its own creation time. At 21 days it expires
 * and is never sent automatically. The server applies the same rule with its own clock
 * (`operationCreatedAtMs`, error OPERATION_EXPIRED), so this check is the phone's courtesy, not the
 * safeguard.
 *
 * Unknown age (operations stored before schema v5) expires. A creation time more than the contract's
 * tolerance ahead of this device's clock means the clock was moved back after the operation was made, so
 * the age is uncertain: it expires too. Both fail safe: an intention is lost, never a stale overwrite.
 *
 * This applies to pending operations only. A synchronized shopping item never expires by age
 * (Operation Detector).
 */
object OperationAge {
    /** 21 days (contract: 1,814,400,000 ms). The boundary itself is expired. */
    const val MAX_AGE_MS: Long = 1_814_400_000L

    /** The contract's future-clock tolerance (1 hour, PL F-1; exactly 1 hour is accepted). */
    const val FUTURE_TOLERANCE_MS: Long = 3_600_000L

    fun isExpired(createdAtMillis: Long?, nowMillis: Long): Boolean =
        createdAtMillis == null ||
            nowMillis - createdAtMillis >= MAX_AGE_MS ||
            createdAtMillis - nowMillis > FUTURE_TOLERANCE_MS
}
