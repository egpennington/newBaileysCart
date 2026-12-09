package com.penningtonlabs.baileyscart.family

import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.URL

/**
 * BC-PLAY-READY-01 R1a (PL-PP-WP03-50) and R4b (register v1.26, console step 10): a release build is
 * bound to the hosted environment, which now names the approved project. Callables go to that
 * project's us-central1 functions with App Check; invite links use the canonical domain.
 * Agreement with config/hosted-firebase.json is enforced by FORGE (r4b-hosted-config test) and by
 * scripts/check-no-real-firebase.sh.
 */
class HostedEnvironmentTest {
    @Test
    fun releaseIsBoundToTheHostedEnvironment() {
        assertSame(HostedEnvironment, familyEnvironment())
        assertEquals("no banner in a customer build", "", familyEnvironment().banner)
        assertTrue("hosted callables require App Check", familyEnvironment().appCheckRequired)
    }

    @Test
    fun theApprovedProjectIsConfigured() {
        assertTrue(familyEnvironment().configured)
        val c = checkNotNull(HostedEnvironment.hostedConfig) { "release has a hosted project" }
        assertEquals("penningtonlabs-baileyscart", c.projectId)
        assertEquals("1:76152746538:android:b4396a1a04c5caf0818953", c.applicationId)
        assertEquals("us-central1", c.region)
        assertTrue("a Firebase Android API key", Regex("^AIza[0-9A-Za-z_-]{35}$").matches(c.apiKey))
    }

    @Test
    fun callablesGoToTheApprovedProjectOverHttps() {
        assertEquals(
            URL("https://us-central1-penningtonlabs-baileyscart.cloudfunctions.net/itemsAdd"),
            familyEnvironment().callableUrl("itemsAdd"),
        )
    }

    @Test
    fun inviteLinksUseTheCanonicalDomain() {
        assertEquals("https://baileyscart.com/join", familyEnvironment().inviteLinkBase)
    }
}
