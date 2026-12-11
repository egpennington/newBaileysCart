package com.penningtonlabs.baileyscart.family

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * BC-ELIG-01 (PL-PP-WP03-75, -84; D-Y1 to D-Y4; CM-ELIG-05): the conversion screen is chosen from the
 * server's status alone; its copy is exactly the approved LEG-02B text. Detectors for NC-235, NC-236.
 */
class ConversionTest {
    @Test
    fun conversionOnlyWhenTheServerSaysAMembershipEnded() {
        assertTrue(Conversion.showConversion(AccountStatus(trialEligible = false, reason = "PRIOR_MEMBERSHIP", endedMembership = true)))
        // Ineligible for another reason (re-registered address, used trial): never "no longer available".
        assertFalse(Conversion.showConversion(AccountStatus(trialEligible = false, reason = "PRIOR_TRIAL", endedMembership = false)))
        assertFalse(Conversion.showConversion(AccountStatus(trialEligible = false, reason = "PRIOR_MEMBERSHIP", endedMembership = false)))
        assertFalse(Conversion.showConversion(AccountStatus(trialEligible = true, reason = "NONE", endedMembership = false)))
        // No status (older server, offline): the neutral welcome screen.
        assertFalse(Conversion.showConversion(null))
    }

    @Test
    fun approvedCopyIsExact() {
        assertEquals("Your family is no longer available", Conversion.TITLE)
        assertEquals("You no longer have access to your previous family's shopping list.", Conversion.MESSAGE)
        assertEquals("Start your own family and make Bailey's Cart yours!", Conversion.CTA)
        assertEquals("Create My Family", Conversion.CREATE)
        assertEquals("Join Another Family", Conversion.JOIN)
        assertEquals("Paid family plans aren't available yet. You can still join another family.", Conversion.PAID_PLANS_NOT_AVAILABLE)
        assertEquals("SUBSCRIPTION_REQUIRED", Conversion.SUBSCRIPTION_REQUIRED)
    }

    @Test
    fun sessionParsingReadsTheAccountStatus() {
        val info = parseSession(
            mapOf(
                "joinedFamilies" to listOf(mapOf("familyId" to "F", "role" to "MEMBER", "accessMode" to "READ_WRITE")),
                "eligibility" to mapOf("trial" to "INELIGIBLE", "reason" to "PRIOR_MEMBERSHIP"),
                "endedMembership" to true,
            ),
        )
        assertEquals(listOf(SessionFamily("F", "MEMBER", "READ_WRITE")), info.families)
        assertEquals(AccountStatus(trialEligible = false, reason = "PRIOR_MEMBERSHIP", endedMembership = true), info.status)
    }

    @Test
    fun aSessionWithoutTheStatusParsesWithNullStatus() {
        val info = parseSession(mapOf("joinedFamilies" to emptyList<Any>()))
        assertTrue(info.families.isEmpty())
        assertNull(info.status)
    }
}
