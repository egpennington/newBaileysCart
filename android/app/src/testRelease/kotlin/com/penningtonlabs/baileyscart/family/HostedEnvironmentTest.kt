package com.penningtonlabs.baileyscart.family

import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * BC-PLAY-READY-01 R1a (PL-PP-WP03-50): a release build is bound to the hosted environment, which
 * has no approved project yet, so it refuses before Firebase is initialized or anything is sent.
 */
class HostedEnvironmentTest {
    @Test
    fun releaseIsBoundToTheHostedEnvironment() {
        assertSame(HostedEnvironment, familyEnvironment())
        assertEquals("no banner in a customer build", "", familyEnvironment().banner)
        assertTrue("hosted callables require App Check", familyEnvironment().appCheckRequired)
    }

    @Test
    fun withoutAnApprovedProjectNothingCanBeInitializedOrCalled() {
        val env = familyEnvironment()
        assertThrows(EnvironmentUnavailableException::class.java) { env.firebaseOptions() }
        assertThrows(EnvironmentUnavailableException::class.java) { env.callableUrl("itemsAdd") }
    }
}
