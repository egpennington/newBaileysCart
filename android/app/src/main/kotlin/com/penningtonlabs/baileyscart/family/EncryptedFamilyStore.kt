package com.penningtonlabs.baileyscart.family

import android.content.Context
import com.penningtonlabs.baileyscart.core.model.offline.FamilyId
import com.penningtonlabs.baileyscart.core.model.offline.FamilyKey
import com.penningtonlabs.baileyscart.core.model.offline.FamilyOutbox
import com.penningtonlabs.baileyscart.core.model.offline.ServerSnapshot
import com.penningtonlabs.baileyscart.core.storage.AccountStore
import com.penningtonlabs.baileyscart.core.storage.DerivedStoreIdentity
import com.penningtonlabs.baileyscart.core.storage.KeyManager
import com.penningtonlabs.baileyscart.core.storage.LockReason
import com.penningtonlabs.baileyscart.core.storage.OpenResult
import com.penningtonlabs.baileyscart.core.storage.RecoveryController
import java.io.File
import java.security.MessageDigest

/**
 * The LP-1 SQLCipher store, ONE store per (account, family) as Sync Contract Rev 2 section 2
 * requires, so revoking one family never touches another family's or another user's data.
 *
 * BC-PLAY-READY-01 R1a, D-11 (PL-approved 2026-12-01): the store identity is
 * [DerivedStoreIdentity] (`fs1-` + a SHA-256 prefix of uid and family ID). The raw identifiers never
 * reach a file name or alias: the LP-1 KeyManager turns the identity into an HMAC tag with a
 * Keystore key. Callers open stores only through [VerifiedStoreGate] (verified email).
 *
 * Every call runs on the engine's serial thread (Room refuses main-thread access).
 */
class EncryptedFamilyStore(context: Context) : FamilyStoreFactory {
    private val appContext: Context = context.applicationContext
    private val root: File = File(appContext.noBackupFilesDir, STORE_DIR)

    private val keys: KeyManager by lazy { KeyManager(root, ALIAS_PREFIX) }
    private val recovery: RecoveryController by lazy { RecoveryController(keys) }

    override fun open(uid: String, familyId: String): StoreOpen {
        val family = FamilyId.of(familyId) ?: return StoreOpen.Locked("BAD_FAMILY_ID")
        val identity = DerivedStoreIdentity.forAccountFamily(uid, familyId) ?: return StoreOpen.Locked("BAD_IDENTITY")
        return when (val r = AccountStore.open(appContext, keys, identity, recovery)) {
            is OpenResult.Opened -> StoreOpen.Opened(Session(r.store, FamilyKey(r.store.account, family)))
            is OpenResult.Locked -> StoreOpen.Locked(r.reason.name)
        }
    }

    override fun purge(uid: String, familyId: String): PurgeOutcome {
        val identity = DerivedStoreIdentity.forAccountFamily(uid, familyId) ?: return PurgeOutcome.FAILED
        // R1a: without the tag key no store under this root can be identified or read (accountTag is
        // null only when the tag key is missing while store files exist), so all of them go, key first.
        val tag = try {
            keys.accountTag(identity)
        } catch (_: Exception) {
            return PurgeOutcome.FAILED
        } ?: return wipeAll()
        // 1. The KEK first: once it is gone the wrapped DEK, and so the database, is unreadable even
        //    if deleting the files below is interrupted.
        val kekPrefix = "${ALIAS_PREFIX}kek_v1_${tag.hex}_"
        val keyGone = try {
            keys.aliases().filter { it.startsWith(kekPrefix) }.forEach(keys::deleteAlias)
            keys.aliases().none { it.startsWith(kekPrefix) }
        } catch (_: Exception) {
            false
        }
        if (!keyGone) return PurgeOutcome.FAILED
        // 2. Then this store's files only.
        val db = keys.dbFile(tag)
        val files = listOf(
            db,
            File(db.path + "-wal"),
            File(db.path + "-shm"),
            File(db.path + "-journal"),
            keys.dekFile(tag),
            File(keys.dekFile(tag).path + ".tmp"),
            keys.createdMarker(tag),
            File(root, "${tag.hex}.recovery"),
        )
        files.forEach { runCatching { it.delete() } }
        return if (files.none { it.exists() }) PurgeOutcome.DONE else PurgeOutcome.KEY_DELETED_FILES_REMAIN
    }

    override fun reset(uid: String, familyId: String, reason: String): PurgeOutcome =
        if (reason == LockReason.TAG_KEY_MISSING.name) wipeAll() else purge(uid, familyId)

    /**
     * Every store under this root, key first: all of this root's Keystore aliases (every KEK, and the
     * tag key if it still exists), then every file and directory under the root. Used only when the
     * tag key is missing, when none of these stores can be read anyway.
     */
    private fun wipeAll(): PurgeOutcome {
        val keyGone = try {
            keys.aliases().forEach(keys::deleteAlias)
            keys.aliases().isEmpty()
        } catch (_: Exception) {
            false
        }
        if (!keyGone) return PurgeOutcome.FAILED
        root.listFiles()?.forEach { runCatching { it.deleteRecursively() } }
        return if (root.listFiles().isNullOrEmpty()) PurgeOutcome.DONE else PurgeOutcome.KEY_DELETED_FILES_REMAIN
    }

    private class Session(private val store: AccountStore, override val key: FamilyKey) : FamilyStoreSession {
        override fun recover(): FamilyOutbox? = store.stores.recover(key)

        override fun compareAndSet(expected: FamilyOutbox?, updated: FamilyOutbox): Boolean =
            store.stores.outbox.compareAndSet(key, expected, updated)

        override fun readSnapshot(): ServerSnapshot? = store.stores.readSnapshot(key)

        override fun replaceSnapshot(snapshot: ServerSnapshot) = store.stores.list.replace(snapshot)

        override fun close() = store.close()
    }

    companion object {
        /** Under Context.noBackupFilesDir. Distinct from the LOCAL DEMO store. */
        const val STORE_DIR: String = "bc-family-sync-store"

        /** Keystore alias prefix (letters, digits and `_` only). */
        const val ALIAS_PREFIX: String = "bcfs_"

        /** A non-reversible per-account key for app preferences (no raw uid in a preference name). */
        fun accountPrefsKey(uid: String): String {
            val digest = MessageDigest.getInstance("SHA-256").digest("bc-prefs-v1|$uid".toByteArray(Charsets.UTF_8))
            return digest.take(20).joinToString("") { "%02x".format(it) }
        }
    }
}
