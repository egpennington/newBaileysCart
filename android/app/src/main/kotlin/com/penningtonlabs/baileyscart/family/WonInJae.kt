package com.penningtonlabs.baileyscart.family

import kotlin.math.abs

/*
 * WP-B, Operation Won In-Jae (BC-LEGAL-02 ADR-01 decisions 01-04, CM-DES-01 to -04; D-BETA-2 Addenda A
 * and B; D-LEGAL-1). Pure Kotlin: the customer copy, the server-clock estimate, the device-local
 * acknowledgement and the legal-page links. Nothing here sends anything or changes any server state.
 */

/** Customer-facing copy, PL-approved verbatim (CM-WPB-GATE-02). One place, so a wording change is one edit. */
object WonInJaeCopy {
    /** Addendum A: the one-time appreciative message, shown only after the server confirmed read-only. */
    const val TITLE = "Thank you for helping us grow!"
    const val BODY = "Your 21-day free trial has ended. Your time and feedback help us make Bailey’s Cart better for " +
        "families like yours. Your shopping list is still available to view, but editing is currently unavailable. " +
        "Your groceries have not been deleted because your trial ended."
    const val ACTION = "View My Shopping List"

    /** The calm indicator after the message was acknowledged (server-confirmed read-only). Never error-coloured. */
    const val VIEW_ONLY = "View only: your free trial has ended. Your shopping list is saved."

    /** The owner's phone passed its estimated trial end without a server answer. Never claims the trial ended. */
    const val PAUSED = "Editing paused — reconnect to check your trial."

    /** Changes made on this phone that the server never applied (kept on the phone, never drawn over the list). */
    const val NOT_SAVED = "Not saved — the list is view-only"

    /** Changes sent before the trial ended whose result is still being confirmed with the server. */
    fun checking(count: Int): String = if (count == 1) "Checking 1 change with the server…" else "Checking $count changes with the server…"

    /** The problem line for a change the server refused as read-only (replaces the raw code). */
    fun refused(label: String): String = "$label: not saved — the list is view-only."

    /**
     * Whether the one-time message is shown: only after the server confirmed read-only (never from the device
     * clock or the owner's estimate) and only until this account acknowledged it for this family on this device.
     */
    fun showMessage(view: FamilyView?, acknowledged: Boolean): Boolean = view != null && view.confirmedReadOnly && !acknowledged
}

/**
 * The server-time offset measured from one `account.getSession` reply (never from an idempotent replay).
 * [uncertaintyMillis] is half the round trip. [deviceAtMillis] and [elapsedAtMillis] say when it was taken,
 * so a later device-clock change (CM-DES-03) or a reboot is detected and the offset dropped.
 */
data class ClockOffset(val serverMinusDeviceMillis: Long, val uncertaintyMillis: Long, val deviceAtMillis: Long, val elapsedAtMillis: Long)

/** CM-DES-03: the owner's estimate of the server's clock. Members never estimate (they have no trial end). */
object ServerClock {
    /** An offset older than this is stale and is not used. */
    const val MAX_AGE_MS: Long = 24L * 60 * 60 * 1000

    /** A wall-clock move larger than this, against the monotonic clock, means the device clock was changed. */
    const val CLOCK_CHANGE_TOLERANCE_MS: Long = 2_000L

    /**
     * The offset from a getSession reply sent at ([sentDevice], [sentElapsed]) and answered at ([recvDevice],
     * [recvElapsed]) carrying [serverTimeMillis]. Null when the server sent no time or the clocks disagree.
     */
    fun measure(serverTimeMillis: Long?, sentDevice: Long, sentElapsed: Long, recvDevice: Long, recvElapsed: Long): ClockOffset? {
        if (serverTimeMillis == null || recvElapsed < sentElapsed) return null
        val roundTrip = recvElapsed - sentElapsed
        if (abs((recvDevice - sentDevice) - roundTrip) > CLOCK_CHANGE_TOLERANCE_MS) return null
        val half = roundTrip / 2
        return ClockOffset(serverTimeMillis - (recvDevice - half), half, recvDevice, recvElapsed)
    }

    /** True while [offset] can still be trusted at ([nowDevice], [nowElapsed]). */
    fun valid(offset: ClockOffset, nowDevice: Long, nowElapsed: Long): Boolean {
        val elapsed = nowElapsed - offset.elapsedAtMillis
        if (elapsed < 0 || elapsed > MAX_AGE_MS) return false // a reboot, or stale
        return abs((nowDevice - offset.deviceAtMillis) - elapsed) <= CLOCK_CHANGE_TOLERANCE_MS
    }

    /** The earliest the server's clock can read now, or null without a usable offset. */
    fun serverNowLowerBound(offset: ClockOffset?, nowDevice: Long, nowElapsed: Long): Long? {
        if (offset == null || !valid(offset, nowDevice, nowElapsed)) return null
        return nowDevice + offset.serverMinusDeviceMillis - offset.uncertaintyMillis
    }

    /**
     * The owner's estimate that the trial end [until] has passed: from the corrected server clock when an
     * offset is usable, otherwise from the device clock (as before WP-B). Only ever pauses local editing;
     * the message needs the server's confirmation.
     */
    fun estimatedEnded(until: Long?, offset: ClockOffset?, nowDevice: Long, nowElapsed: Long): Boolean {
        if (until == null) return false
        return (serverNowLowerBound(offset, nowDevice, nowElapsed) ?: nowDevice) >= until
    }

    /** Whole days left before [until] on the corrected clock (device clock without an offset), at least 0. */
    fun daysLeft(until: Long, offset: ClockOffset?, nowDevice: Long, nowElapsed: Long): Long {
        val now = serverNowLowerBound(offset, nowDevice, nowElapsed) ?: nowDevice
        return ((until - now + DAY_MS - 1) / DAY_MS).coerceAtLeast(0)
    }

    private const val DAY_MS = 86_400_000L
}

/** The app-private preferences the acknowledgement needs (SharedPreferences in the app; a map in tests). */
interface PrefsPort {
    fun getBoolean(key: String): Boolean

    fun getStringSet(key: String): Set<String>

    /** Applies every change in one write. */
    fun edit(block: PrefsEditor.() -> Unit)
}

interface PrefsEditor {
    fun putBoolean(key: String, value: Boolean)

    fun putStringSet(key: String, value: Set<String>)

    fun remove(key: String)
}

/**
 * Addendum B and CM-DES-04: whether this account acknowledged the trial-ended message for one family, on this
 * device only. Hashed keys, no raw identifier. Kept across ordinary sign-out and sign-in; removed when the
 * account leaves the family, loses it (revocation) or is deleted. Reinstalling or a new phone may show it again.
 */
class Acknowledgements(private val prefs: PrefsPort) {
    fun acknowledged(uid: String, familyId: String): Boolean = prefs.getBoolean(key(uid, familyId))

    fun acknowledge(uid: String, familyId: String) {
        val k = key(uid, familyId)
        prefs.edit {
            putBoolean(k, true)
            putStringSet(index(uid), prefs.getStringSet(index(uid)) + k)
        }
    }

    /** Leave or revocation of one family. */
    fun forgetFamily(uid: String, familyId: String) {
        val k = key(uid, familyId)
        prefs.edit {
            remove(k)
            putStringSet(index(uid), prefs.getStringSet(index(uid)) - k)
        }
    }

    /** Account deletion: every family's acknowledgement of this account on this device. Not called at sign-out. */
    fun forgetAccount(uid: String) {
        val all = prefs.getStringSet(index(uid))
        prefs.edit {
            all.forEach { remove(it) }
            remove(index(uid))
        }
    }

    companion object {
        /** Addendum B: one expiry per family in the beta (a trial is never reset), so the reason is fixed. */
        const val REASON = "TRIAL_READ_ONLY"

        fun key(uid: String, familyId: String): String = "ack:" + EncryptedFamilyStore.accountPrefsKey("$uid|$familyId|$REASON")

        fun index(uid: String): String = "acks:" + EncryptedFamilyStore.accountPrefsKey(uid)
    }
}

/** WP-B R2-N02 (D-LEGAL-1): the public legal pages, opened in the system browser. Option B: live before Play upload. */
object LegalLinks {
    const val HOST = "https://baileyscart.com"
    const val HEADING = "Legal"

    /** Label to URL, in display order. The paths match the Hosting site's clean URLs. */
    val LINKS: List<Pair<String, String>> = listOf(
        "Privacy Policy" to "$HOST/privacy",
        "Terms of Service" to "$HOST/terms",
        "Account deletion" to "$HOST/delete-account",
    )
}
