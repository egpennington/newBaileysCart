package com.penningtonlabs.baileyscart.family

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/** BC-PLAY-READY-01 R1a: a debug build is bound to the local Emulator Suite only. */
class EmulatorEnvironmentTest {
    @Test
    fun debugIsBoundToTheEmulatorSuite() {
        val env = familyEnvironment()
        assertSame(EmulatorEnvironment, env)
        assertFalse("the emulators do not check App Check", env.appCheckRequired)
        val url = env.callableUrl("itemsAdd")
        assertEquals("10.0.2.2", url.host)
        assertEquals(5001, url.port)
        assertEquals("/demo-newbaileyscart/us-central1/itemsAdd", url.path)
        assertTrue(env.configured)
        assertEquals("https://join.baileyscart.invalid/join", env.inviteLinkBase)
    }
}
