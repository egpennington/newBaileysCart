package com.penningtonlabs.baileyscart.core.storage

import androidx.test.ext.junit.runners.AndroidJUnit4
import com.penningtonlabs.baileyscart.core.model.offline.FamilyOutbox
import com.penningtonlabs.baileyscart.core.model.offline.ItemCommand
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * BC-UX-01 (PL-PP-WP03-89): a queued Clear purchased (conditional delete) survives closing and
 * reopening the encrypted store as a conditional delete, and an ordinary Delete stays unconditional.
 * Stored as a new `kind` value; the Room schema is unchanged (version 4).
 */
@RunWith(AndroidJUnit4::class)
class ClearPurchasedStorageTest {
    private val envs = ArrayList<Fx.Env>()
    private fun env(name: String) = Fx.Env(name).also { envs += it }

    @After
    fun cleanup() = envs.forEach { it.cleanup() }

    @Test
    fun conditionalDeleteRoundTripsThroughTheEncryptedOutbox() {
        val e = env("uxclear")
        val s = e.opened("demo-acct-ux")
        val key = Fx.family(s)
        var o = FamilyOutbox.empty(key, Fx.E1)
        o = Fx.applied(Fx.add(o, 1, 1, "Milk"))
        o = Fx.applied(Fx.add(o, 2, 2, "Bread"))
        o = Fx.applied(o.enqueue(Fx.opId(3), key, Fx.E1, ItemCommand.Delete(Fx.itemId(1), ifChecked = true)))
        o = Fx.applied(o.enqueue(Fx.opId(4), key, Fx.E1, ItemCommand.Delete(Fx.itemId(2))))
        assertTrue(s.stores.outbox.compareAndSet(key, null, o))
        s.close()

        val s2 = e.opened("demo-acct-ux")
        val restored = s2.stores.outbox.read(key)!!
        assertEquals(o, restored)
        assertEquals(ItemCommand.Delete(Fx.itemId(1), ifChecked = true), restored.operation(Fx.opId(3))!!.command)
        assertEquals(ItemCommand.Delete(Fx.itemId(2), ifChecked = false), restored.operation(Fx.opId(4))!!.command)
        s2.close()
    }
}
