package com.penningtonlabs.baileyscart.demo.persist

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * BC-S2-LOCAL-PERSIST LP-3b: the :core:storage rename is name-only and keeps existing databases openable.
 * Classes are looked up without initialising them (AccountStore's static init loads native SQLCipher).
 */
class StorageNamingTest {
    private val pkg = "com.penningtonlabs.baileyscart.core.storage"

    private fun exists(simpleName: String): Boolean = try {
        Class.forName("$pkg.$simpleName", false, javaClass.classLoader)
        true
    } catch (_: ClassNotFoundException) {
        false
    }

    @Test
    fun theRenamedStorageClassesAndRoomsGeneratedDatabaseArePresent() {
        for (name in listOf("AccountStore", "AccountStorePorts", "AccountDao", "AccountDatabase", "AccountDatabase_Impl", "AccountDao_Impl")) {
            assertTrue("$name missing", exists(name))
        }
    }

    @Test
    fun noSpikeClassRemainsInTheStorageModule() {
        for (name in listOf("SpikeAccountStore", "SpikeStores", "SpikeDao", "SpikeDatabase", "SpikeDatabase_Impl", "SpikeCoordinator", "SpikeTransport")) {
            assertFalse("$name still present", exists(name))
        }
    }

    @Test
    fun theTestOnlyCoordinatorAndItsCrashPointsAreNotShippedInTheModule() {
        for (name in listOf("TestOutboxCoordinator", "TestTransport", "TransportResult", "CrashPoints")) {
            assertFalse("$name is in the production module", exists(name))
        }
    }

    /**
     * Room checks this hash against room_master_table on every open; a different hash would lock every existing
     * database. 45d66134... is the v3 hash exported by LP-1/LP-2/LP-3a (schemas/...SpikeDatabase/3.json).
     */
    @Test
    fun theExportedSchemaIdentityIsUnchangedByTheRename() {
        val schemas = File("../core/storage/schemas")
        assertTrue("schema directory not found from ${File(".").absolutePath}", schemas.isDirectory)
        assertEquals(listOf("$pkg.AccountDatabase"), schemas.list()!!.sorted())
        val dir = File(schemas, "$pkg.AccountDatabase")
        // BC-FAMILY-SYNC-01 Step 2 adds v4 (two additive `checked` columns); BC-RET-01 adds v5 (one additive
        // `createdAtWall` column). v2, v3 and v4 stay exactly as exported.
        assertEquals(listOf("2.json", "3.json", "4.json", "5.json"), dir.list()!!.sorted())
        val v3 = File(dir, "3.json").readText()
        val hash = Regex("\"identityHash\": \"([0-9a-f]+)\"").find(v3)?.groupValues?.get(1)
        assertEquals("45d6613426ecb55fa9fe5b96c39ae013", hash)
        assertTrue(Regex("\"version\": 3,").containsMatchIn(v3))
        val v2 = File(dir, "2.json").readText()
        assertTrue(v2.contains("\"identityHash\": \"ef02cea35459ef1d94811840a88d28e5\""))
        val v4 = File(dir, "4.json").readText()
        assertTrue(v4.contains("\"identityHash\": \"f53ee741eba4dc23f997f9a97ec45ef4\""))
        assertTrue(Regex("\"version\": 4,").containsMatchIn(v4))
        val v5 = File(dir, "5.json").readText()
        assertTrue(v5.contains("\"identityHash\": \"bafceae80ea48ebee115668ab075e67f\""))
        assertTrue(Regex("\"version\": 5,").containsMatchIn(v5))
    }
}
