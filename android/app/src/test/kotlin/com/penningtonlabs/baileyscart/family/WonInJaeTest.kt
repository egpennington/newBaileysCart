package com.penningtonlabs.baileyscart.family

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * WP-B, Operation Won In-Jae (D1): the pure parts. PL-PP-WP03-127 (message gate), -128 (acknowledgement),
 * -129 (skew-corrected estimate), -132 (copy) and -133 (legal links).
 */
class WonInJaeTest {
    private val hour = 3_600_000L

    // ---- PL-PP-WP03-127: the message gate -------------------------------------------------------

    private fun view(confirmed: Boolean, paused: Boolean = false) =
        FamilyView("f", emptyList(), Connection.ONLINE, null, 0, emptyList(), readOnly = confirmed || paused, confirmedReadOnly = confirmed, editingPaused = paused)

    @Test
    fun theMessageNeedsServerConfirmationAndNoAcknowledgement() {
        assertTrue("confirmed, not acknowledged: shown", WonInJaeCopy.showMessage(view(confirmed = true), acknowledged = false))
        assertFalse("the owner's estimate alone never shows the message (NC-382 detector)", WonInJaeCopy.showMessage(view(confirmed = false, paused = true), acknowledged = false))
        assertFalse("acknowledged: not shown again", WonInJaeCopy.showMessage(view(confirmed = true), acknowledged = true))
        assertFalse("no family view: not shown", WonInJaeCopy.showMessage(null, acknowledged = false))
    }

    // ---- PL-PP-WP03-129: the skew-corrected estimate ---------------------------------------------

    @Test
    fun aFastOrSlowDeviceClockWithAKnownOffsetNeitherPausesEarlyNorLate() {
        val serverNow = 100 * hour
        val until = serverNow + hour
        for (skew in listOf(2 * hour, -2 * hour)) {
            val device = serverNow + skew
            val offset = ServerClock.measure(serverNow, device - 100, 5_000, device + 100, 5_200)
            assertNotNull(offset)
            assertFalse(
                "skew $skew: one minute before the end, not paused (NC-384 detector)",
                ServerClock.estimatedEnded(until, offset, device + hour - 60_000, 5_200 + hour - 60_000),
            )
            assertTrue(
                "skew $skew: past the end plus the uncertainty, paused",
                ServerClock.estimatedEnded(until, offset, device + hour + 1_000, 5_200 + hour + 1_000),
            )
        }
    }

    @Test
    fun theOffsetComesFromTheRoundTripMidpoint() {
        val o = ServerClock.measure(serverTimeMillis = 10_000, sentDevice = 1_000, sentElapsed = 50, recvDevice = 1_400, recvElapsed = 450)!!
        assertEquals("server time minus the device time at the midpoint", 10_000 - 1_200, o.serverMinusDeviceMillis)
        assertEquals("half the round trip", 200, o.uncertaintyMillis)
        assertNull("no server time, no offset", ServerClock.measure(null, 1_000, 50, 1_400, 450))
        assertNull("the device clock moved during the call", ServerClock.measure(10_000, 1_000, 50, 99_000, 450))
    }

    @Test
    fun aDeviceClockChangeARebootOrStalenessDropsTheOffset() {
        val o = ServerClock.measure(10 * hour, 5 * hour, 1_000, 5 * hour, 1_000)!!
        assertTrue(ServerClock.valid(o, 5 * hour + 60_000, 61_000))
        assertFalse("the wall clock jumped an hour", ServerClock.valid(o, 6 * hour + 60_000, 61_000))
        assertFalse("rebooted (elapsed went backwards)", ServerClock.valid(o, 5 * hour + 60_000, 500))
        assertFalse("older than the maximum age", ServerClock.valid(o, 5 * hour + ServerClock.MAX_AGE_MS + 1_000, 1_000 + ServerClock.MAX_AGE_MS + 1_000))
        assertNull(ServerClock.serverNowLowerBound(o, 6 * hour + 60_000, 61_000))
    }

    @Test
    fun withoutAUsableOffsetTheDeviceClockIsUsedAsBefore() {
        assertTrue(ServerClock.estimatedEnded(until = 5_000, offset = null, nowDevice = 5_000, nowElapsed = 0))
        assertFalse(ServerClock.estimatedEnded(until = 5_000, offset = null, nowDevice = 4_999, nowElapsed = 0))
        assertFalse("members have no trial end", ServerClock.estimatedEnded(until = null, offset = null, nowDevice = Long.MAX_VALUE, nowElapsed = 0))
    }

    @Test
    fun daysLeftUseTheCorrectedClock() {
        val serverNow = 1_000 * hour
        val device = serverNow - 30 * hour // the phone is 30 hours slow
        val o = ServerClock.measure(serverNow, device, 0, device, 0)!!
        assertEquals("corrected: one day left", 1L, ServerClock.daysLeft(serverNow + 20 * hour, o, device, 0))
        assertEquals("the device clock alone would say three", 3L, ServerClock.daysLeft(serverNow + 20 * hour, null, device, 0))
    }

    // ---- PL-PP-WP03-128: the device-local acknowledgement ----------------------------------------

    private class MapPrefs : PrefsPort {
        val map = HashMap<String, Any>()

        override fun getBoolean(key: String) = map[key] as? Boolean ?: false

        @Suppress("UNCHECKED_CAST")
        override fun getStringSet(key: String) = (map[key] as? Set<String>).orEmpty()

        override fun edit(block: PrefsEditor.() -> Unit) {
            object : PrefsEditor {
                override fun putBoolean(key: String, value: Boolean) {
                    map[key] = value
                }

                override fun putStringSet(key: String, value: Set<String>) {
                    map[key] = value
                }

                override fun remove(key: String) {
                    map.remove(key)
                }
            }.block()
        }
    }

    @Test
    fun theMessageIsAcknowledgedOncePerAccountAndFamily() {
        val prefs = MapPrefs()
        val acks = Acknowledgements(prefs)
        assertFalse(acks.acknowledged("u1", "fA"))
        acks.acknowledge("u1", "fA")
        assertTrue("acknowledged: never shown again for this account and family (NC-383 detector)", Acknowledgements(prefs).acknowledged("u1", "fA"))
        assertFalse("another family still gets its own message", acks.acknowledged("u1", "fB"))
        assertFalse("another account on this phone still gets its own message", acks.acknowledged("u2", "fA"))
        assertTrue("no raw identifier in any key", prefs.map.keys.none { it.contains("u1") || it.contains("fA") })
    }

    @Test
    fun leaveOrRevocationForgetsOneFamilyAndDeletionForgetsTheAccount() {
        val prefs = MapPrefs()
        val acks = Acknowledgements(prefs)
        acks.acknowledge("u1", "fA")
        acks.acknowledge("u1", "fB")
        acks.acknowledge("u2", "fA")
        acks.forgetFamily("u1", "fA")
        assertFalse(acks.acknowledged("u1", "fA"))
        assertTrue(acks.acknowledged("u1", "fB"))
        acks.forgetAccount("u1")
        assertFalse(acks.acknowledged("u1", "fB"))
        assertFalse("the index went too", prefs.map.containsKey(Acknowledgements.index("u1")))
        assertTrue("another account is untouched", acks.acknowledged("u2", "fA"))
    }

    // ---- PL-PP-WP03-132: copy ----------------------------------------------------------------------

    @Test
    fun theApprovedCopyIsExact() {
        assertEquals("Thank you for helping us grow!", WonInJaeCopy.TITLE)
        assertEquals(
            "Your 21-day free trial has ended. Your time and feedback help us make Bailey’s Cart better for families like yours. " +
                "Your shopping list is still available to view, but editing is currently unavailable. " +
                "Your groceries have not been deleted because your trial ended.",
            WonInJaeCopy.BODY,
        )
        assertEquals("View My Shopping List", WonInJaeCopy.ACTION)
        val all = listOf(WonInJaeCopy.TITLE, WonInJaeCopy.BODY, WonInJaeCopy.ACTION, WonInJaeCopy.VIEW_ONLY, WonInJaeCopy.PAUSED, WonInJaeCopy.NOT_SAVED)
        assertTrue("no purchase, upgrade or price language", all.none { Regex("(?i)buy|purchase|upgrade|price|subscribe|pay|\\$").containsMatchIn(it) })
        assertFalse("the estimate never says the trial ended", WonInJaeCopy.PAUSED.contains("ended"))
        assertEquals("Milk: not saved — the list is view-only.", WonInJaeCopy.refused("Milk"))
        assertEquals("Checking 1 change with the server…", WonInJaeCopy.checking(1))
        assertEquals("Checking 3 changes with the server…", WonInJaeCopy.checking(3))
    }

    // ---- PL-PP-WP03-133: legal links -----------------------------------------------------------------

    @Test
    fun theLegalLinksPointAtTheThreePublicPages() {
        assertEquals(
            listOf(
                "Privacy Policy" to "https://baileyscart.com/privacy",
                "Terms of Service" to "https://baileyscart.com/terms",
                "Account deletion" to "https://baileyscart.com/delete-account",
            ),
            LegalLinks.LINKS,
        )
    }
}
