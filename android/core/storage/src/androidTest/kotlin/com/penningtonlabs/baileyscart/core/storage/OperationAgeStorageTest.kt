package com.penningtonlabs.baileyscart.core.storage

import androidx.test.ext.junit.runners.AndroidJUnit4
import com.penningtonlabs.baileyscart.core.model.offline.AccountKey
import com.penningtonlabs.baileyscart.core.model.offline.Dispatch
import com.penningtonlabs.baileyscart.core.model.offline.FamilyId
import com.penningtonlabs.baileyscart.core.model.offline.FamilyKey
import com.penningtonlabs.baileyscart.core.model.offline.FamilyOutbox
import com.penningtonlabs.baileyscart.core.model.offline.FamilyOutboxRestore
import com.penningtonlabs.baileyscart.core.model.offline.ItemCommand
import com.penningtonlabs.baileyscart.core.model.offline.OpState
import com.penningtonlabs.baileyscart.core.model.offline.Transition
import net.zetetic.database.sqlcipher.SQLiteDatabase
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * BC-RET-01 Operation Packraft, D2 (PL-PP-WP03-102): the non-destructive Room v4 -> v5 migration keeps
 * every stored row and value (NC-270 detector), stored operations of unknown age expire rather than send,
 * and an operation's creation time survives closing, reopening and state changes (NC-269 detector).
 * Fictional data only.
 */
@RunWith(AndroidJUnit4::class)
class OperationAgeStorageTest {
    private val envs = ArrayList<Fx.Env>()
    private fun env(name: String) = Fx.Env(name).also { envs += it }
    private val t0 = 1_765_000_000_000L
    private val day = 86_400_000L

    @After
    fun cleanup() = envs.forEach { it.cleanup() }

    /** Exact v4 DDL and identity from the exported schema schemas/.../4.json (identity f53ee741...). */
    private val v4Ddl = listOf(
        "CREATE TABLE IF NOT EXISTS `family_scope` (`familyId` TEXT NOT NULL, `epoch` INTEGER NOT NULL, `access` TEXT NOT NULL, `rev` INTEGER NOT NULL, PRIMARY KEY(`familyId`))",
        "CREATE TABLE IF NOT EXISTS `snapshot_header` (`familyId` TEXT NOT NULL, `epoch` INTEGER NOT NULL, `receivedAtWall` INTEGER, PRIMARY KEY(`familyId`))",
        "CREATE TABLE IF NOT EXISTS `snapshot_item` (`familyId` TEXT NOT NULL, `itemId` TEXT NOT NULL, `name` TEXT NOT NULL, `category` TEXT NOT NULL, `version` INTEGER NOT NULL, `nameKeyId` TEXT, `canonVersion` INTEGER, `checked` INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(`familyId`, `itemId`))",
        "CREATE TABLE IF NOT EXISTS `outbox` (`familyId` TEXT NOT NULL, `sequence` INTEGER NOT NULL, `opId` TEXT NOT NULL, `epoch` INTEGER NOT NULL, `kind` TEXT NOT NULL, `itemId` TEXT NOT NULL, `name` TEXT, `category` TEXT, `deleteOpId` TEXT, `state` TEXT NOT NULL, `dispatched` INTEGER NOT NULL, `attempts` INTEGER NOT NULL, `dependsOn` TEXT, `committedVersion` INTEGER, `addOutcome` TEXT, `rejection` TEXT, `preItemId` TEXT, `preName` TEXT, `preCategory` TEXT, `checked` INTEGER, PRIMARY KEY(`familyId`, `sequence`))",
        "CREATE UNIQUE INDEX IF NOT EXISTS `index_outbox_familyId_opId` ON `outbox` (`familyId`, `opId`)",
        "CREATE TABLE IF NOT EXISTS room_master_table (id INTEGER PRIMARY KEY,identity_hash TEXT)",
        "INSERT OR REPLACE INTO room_master_table (id,identity_hash) VALUES(42, 'f53ee741eba4dc23f997f9a97ec45ef4')",
    )

    private fun kindOf(c: ItemCommand) = when (c) {
        is ItemCommand.Add -> "ADD"
        is ItemCommand.Edit -> "EDIT"
        is ItemCommand.Delete -> if (c.ifChecked) "CLEAR_PURCHASED" else "DELETE"
        is ItemCommand.UndoDelete -> "UNDO"
    }

    private fun writeV4(dbFile: File, key: ByteArray, outbox: FamilyOutbox) {
        AccountStore.ensureNativeLoaded()
        val db = SQLiteDatabase.openOrCreateDatabase(dbFile, key, null, AccountStore.ThrowingErrorHandler, null)
        try {
            db.beginTransaction()
            v4Ddl.forEach(db::execSQL)
            val fam = outbox.key.family.value
            db.execSQL("INSERT INTO family_scope VALUES (?,?,?,?)", arrayOf<Any>(fam, outbox.currentEpoch.value, outbox.access.name, 1L))
            db.execSQL("INSERT INTO snapshot_header VALUES (?,?,?)", arrayOf<Any?>(fam, outbox.currentEpoch.value, t0))
            db.execSQL("INSERT INTO snapshot_item VALUES (?,?,?,?,?,?,?,?)", arrayOf<Any?>(fam, Fx.uuid(0x100500), "CO2 monitor", "MISC", 3L, null, null, 1))
            for (op in outbox.operations) {
                val c = op.command
                db.execSQL(
                    "INSERT INTO outbox VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    arrayOf<Any?>(
                        fam, op.sequence, op.opId.value, op.epoch.value, kindOf(c), c.itemId.value,
                        (c as? ItemCommand.Add)?.name?.display ?: (c as? ItemCommand.Edit)?.name?.display,
                        (c as? ItemCommand.Add)?.category?.name ?: (c as? ItemCommand.Edit)?.category?.name,
                        (c as? ItemCommand.UndoDelete)?.deleteOpId?.value,
                        op.state.name, if (op.dispatched) 1 else 0, op.attempts, op.dependsOn?.value,
                        op.committedVersion, op.addOutcome?.name, op.rejection?.code,
                        op.preImage?.itemId?.value, op.preImage?.name, op.preImage?.category?.name,
                        (c as? ItemCommand.Edit)?.checked?.let { if (it) 1 else 0 },
                    ),
                )
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
        db.execSQL("PRAGMA user_version=4")
        db.rawQuery("PRAGMA journal_mode=WAL", null).use { it.moveToFirst() }
        db.close()
    }

    @Test
    fun migrationV4toV5KeepsEveryRowAndValue_andUnknownAgeExpires() {
        val e = env("packraft-mig")
        val uid = "demo-packraft-migrate"
        val tag = e.tag(uid)
        val km = e.keys.create(tag)
        val key = FamilyKey(AccountKey.of(tag.hex)!!, FamilyId.of(Fx.SENTINEL_FAMILY)!!)
        var o = FamilyOutbox.empty(key, Fx.E1)
        o = Fx.applied(Fx.add(o, 1, 1, "Milk"))
        o = Fx.applied(o.enqueue(Fx.opId(2), key, Fx.E1, ItemCommand.Edit(Fx.itemId(0x500), null, null, true)))
        o = Fx.applied(o.enqueue(Fx.opId(3), key, Fx.E1, ItemCommand.Delete(Fx.itemId(0x500), ifChecked = true)))
        o = (o.dispatchNext() as Dispatch.Send).outbox // op1 in flight when the old app stopped
        val rawKey = km.sqlcipherKey.copyOf()
        writeV4(e.keys.dbFile(tag), km.sqlcipherKey, o)
        km.wipe()
        val rawBefore = MigrationFixture.rawOutbox(e.keys.dbFile(tag), rawKey)

        val s = e.opened(uid)
        val migrated = s.stores.outbox.read(key)!!
        val expected = (FamilyOutbox.restore(key, o.currentEpoch, o.access, o.operations) as FamilyOutboxRestore.Restored).outbox
        assertEquals("every operation field preserved; creation time unknown (null)", expected, migrated)
        migrated.operations.forEach { assertNull(it.createdAtMillis) }
        val snap = s.stores.list.read(key)!!.items.single()
        assertEquals("CO2 monitor" to true, snap.name to snap.checked)
        val version = s.supportDb().query("PRAGMA user_version").use { it.moveToFirst(); it.getInt(0) }
        assertEquals(5, version)
        assertEquals(AccountDatabase.VERSION, version)
        s.close()

        // Column-by-column: the 20 v4 values are unchanged and the only new value is the null creation time.
        val rawAfter = MigrationFixture.rawOutbox(e.keys.dbFile(tag), rawKey)
        assertEquals(rawBefore.size, rawAfter.size)
        rawAfter.zip(rawBefore).forEach { (after, before) ->
            assertEquals(21, after.size)
            assertEquals(before, after.subList(0, 20))
            assertNull(after[20])
        }
        // Unknown age never sends: everything expires (dependents blocked), nothing else is touched.
        val expired = (migrated.expireAged(t0) as Transition.Applied).outbox
        assertTrue(expired.operations.all { it.state == OpState.QUARANTINED_AGED || it.state == OpState.BLOCKED_DEPENDENCY })
        Fx.evidence("PACKRAFT MIGRATION v4->v5 preserved ${rawAfter.size} rows x 20 columns; createdAtWall null; all expire")
    }

    @Test
    fun theCreationTimeSurvivesCloseReopenAndStateChanges() {
        val e = env("packraft-age")
        val s = e.opened("demo-acct-packraft")
        val key = Fx.family(s)
        var o = FamilyOutbox.empty(key, Fx.E1)
        o = Fx.applied(o.enqueue(Fx.opId(1), key, Fx.E1, ItemCommand.Add(Fx.itemId(1), Fx.name("Milk"), com.penningtonlabs.baileyscart.core.model.offline.Category.DAIRY), createdAtMillis = t0))
        o = Fx.applied(o.enqueue(Fx.opId(2), key, Fx.E1, ItemCommand.Add(Fx.itemId(2), Fx.name("Bread"), com.penningtonlabs.baileyscart.core.model.offline.Category.DRY), createdAtMillis = t0 + 15 * day))
        assertTrue(s.stores.outbox.compareAndSet(key, null, o))
        val sent = (o.dispatchNext() as Dispatch.Send).outbox
        assertTrue(s.stores.outbox.compareAndSet(key, o, sent))
        s.close()

        val s2 = e.opened("demo-acct-packraft")
        // As the app does on restart: the recovery read persists the recovered view (in flight -> retry).
        val restored = s2.stores.recover(key)!!
        assertEquals(t0, restored.operation(Fx.opId(1))!!.createdAtMillis)
        assertEquals(t0 + 15 * day, restored.operation(Fx.opId(2))!!.createdAtMillis)
        assertEquals(OpState.RETRY_WAIT, restored.operation(Fx.opId(1))!!.state) // restart: in flight -> retry, same age
        // Mixed ages after the restart: only the 21-day-old Milk expires.
        val aged = (restored.expireAged(t0 + 21 * day) as Transition.Applied).outbox
        assertEquals(OpState.QUARANTINED_AGED, aged.operation(Fx.opId(1))!!.state)
        assertEquals(OpState.PENDING, aged.operation(Fx.opId(2))!!.state)
        assertTrue(s2.stores.outbox.compareAndSet(key, restored, aged))
        s2.close()
        val s3 = e.opened("demo-acct-packraft")
        assertEquals(aged, s3.stores.outbox.read(key)!!)
        s3.close()
    }
}
