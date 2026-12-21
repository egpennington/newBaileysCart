package com.penningtonlabs.baileyscart.family

import com.penningtonlabs.baileyscart.core.model.offline.AccountKey
import com.penningtonlabs.baileyscart.core.model.offline.Category
import com.penningtonlabs.baileyscart.core.model.offline.FamilyEpoch
import com.penningtonlabs.baileyscart.core.model.offline.FamilyId
import com.penningtonlabs.baileyscart.core.model.offline.FamilyKey
import com.penningtonlabs.baileyscart.core.model.offline.FamilyOutbox
import com.penningtonlabs.baileyscart.core.model.offline.ItemCommand
import com.penningtonlabs.baileyscart.core.model.offline.ItemId
import com.penningtonlabs.baileyscart.core.model.offline.ItemName
import com.penningtonlabs.baileyscart.core.model.offline.NameValidation
import com.penningtonlabs.baileyscart.core.model.offline.OpState
import com.penningtonlabs.baileyscart.core.model.offline.OutboxOperation
import com.penningtonlabs.baileyscart.core.model.offline.ServerItem
import com.penningtonlabs.baileyscart.core.model.offline.ServerSnapshot
import com.penningtonlabs.baileyscart.core.model.offline.SyncMark
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * BC-FAMILY-SYNC-01 Step 2 (BC-PLAY-READY-01 R1a: every build type): JVM tests for the family sync engine (Sync Contract Rev 2 sections
 * 2-5). Every adapter is a fake that records calls and holds callbacks until the test completes
 * them, so ordering (session check before send, purge before anything is sent) is asserted exactly.
 */
class FamilySyncEngineTest {
    private val uid = "uidA"
    private val fid = "famA"

    private class Pending<T>(val done: (CallResult<T>) -> Unit)

    private class FakeBackend : FamilyBackend {
        val sessions = ArrayList<Pending<List<SessionFamily>>>()
        val sends = ArrayList<Pair<OutboxOperation, Pending<Long>>>()

        override fun getSession(done: (CallResult<List<SessionFamily>>) -> Unit) {
            sessions += Pending(done)
        }

        /** WP-B: the reply envelope's serverTime for the next session answers (null = none, as before). */
        var serverTime: Long? = null

        override fun getSessionInfo(done: (CallResult<SessionInfo>) -> Unit) = getSession { r ->
            done(
                when (r) {
                    is CallResult.Ok -> CallResult.Ok(SessionInfo(r.value, null, serverTime))
                    is CallResult.Rejected -> r
                    CallResult.Unauthenticated -> CallResult.Unauthenticated
                    CallResult.Unreachable -> CallResult.Unreachable
                },
            )
        }

        override fun createFamily(opId: String, displayName: String?, done: (CallResult<FamilyRef>) -> Unit) = error("unused")

        override fun createInvite(opId: String, familyId: String, familyEpoch: Long, done: (CallResult<InviteIssued>) -> Unit) = error("unused")

        override fun setProfile(opId: String, displayName: String, done: (CallResult<String>) -> Unit) = error("unused")

        override fun listMembers(familyId: String, done: (CallResult<List<Member>>) -> Unit) = error("unused")

        override fun previewInvite(code: String, done: (CallResult<InvitePreview>) -> Unit) = error("unused")

        override fun acceptInvite(opId: String, code: String, done: (CallResult<FamilyRef>) -> Unit) = error("unused")

        override fun send(familyId: String, op: OutboxOperation, done: (CallResult<Long>) -> Unit) {
            sends += op to Pending(done)
        }

        override fun refreshToken(done: (Boolean) -> Unit) = done(true)

        fun answerSession(result: CallResult<List<SessionFamily>>) = sessions.removeAt(0).done(result)
    }

    private class FakeHub : ListHub {
        var listener: ((ListEvent) -> Unit)? = null
        val log = ArrayList<String>()

        override fun attach(familyId: String, onEvent: (ListEvent) -> Unit): ListHub.Attachment {
            log += "attach"
            listener = onEvent
            return ListHub.Attachment {
                log += "detach"
                listener = null
            }
        }

        override fun setNetworkEnabled(enabled: Boolean) {
            log += "network=$enabled"
        }
    }

    private class FakeStores(private val account: String = "acct") : FamilyStoreFactory {
        var outbox: FamilyOutbox? = null
        var snapshot: ServerSnapshot? = null
        val events = ArrayList<String>()

        /** When set, open() reports Locked with this reason (and stays locked until a reset clears it). */
        var lockedWith: String? = null
        var resetOutcome = PurgeOutcome.DONE

        override fun open(uid: String, familyId: String): StoreOpen {
            events += "open"
            lockedWith?.let { return StoreOpen.Locked(it) }
            val key = FamilyKey(AccountKey.of(account)!!, FamilyId.of(familyId)!!)
            return StoreOpen.Opened(object : FamilyStoreSession {
                override val key = key

                override fun recover() = outbox

                override fun compareAndSet(expected: FamilyOutbox?, updated: FamilyOutbox): Boolean {
                    if (outbox != expected) return false
                    outbox = updated
                    return true
                }

                override fun readSnapshot() = snapshot

                override fun replaceSnapshot(snapshot: ServerSnapshot) {
                    this@FakeStores.snapshot = snapshot
                }

                override fun close() {
                    events += "close"
                }
            })
        }

        override fun purge(uid: String, familyId: String): PurgeOutcome {
            events += "purge"
            outbox = null
            snapshot = null
            return PurgeOutcome.DONE
        }

        override fun reset(uid: String, familyId: String, reason: String): PurgeOutcome {
            events += "reset:$reason"
            if (resetOutcome != PurgeOutcome.FAILED) {
                lockedWith = null
                outbox = null
                snapshot = null
            }
            return resetOutcome
        }
    }

    private class ManualScheduler : RetryScheduler {
        val tasks = ArrayList<Pair<Long, () -> Unit>>()
        var cancelled = 0

        override fun schedule(delayMillis: Long, task: () -> Unit): () -> Unit {
            val entry = delayMillis to task
            tasks += entry
            return {
                if (tasks.remove(entry)) cancelled++
            }
        }

        fun runAll() {
            val now = tasks.toList()
            tasks.clear()
            now.forEach { it.second() }
        }
    }

    private val backend = FakeBackend()
    private val hub = FakeHub()
    private val stores = FakeStores()
    private val scheduler = ManualScheduler()
    private val screens = ArrayList<EngineScreen>()

    private var now = 1_000L
    private var elapsedNow = 0L
    private val accessReports = ArrayList<AccessState>()

    private fun engine(epochHint: Long? = 1, access: AccessState = AccessState.UNKNOWN) = FamilySyncEngine(
        uid = uid, familyId = fid, epochHint = epochHint, stores = stores, backend = backend, hub = hub,
        serial = { it.run() }, scheduler = scheduler, clock = { now }, publish = { screens += it },
        initialAccess = access, onAccess = { accessReports += it }, elapsed = { elapsedNow },
    ).also { it.start() }

    private fun name(raw: String): ItemName = (ItemName.validate(raw) as NameValidation.Valid).name

    private val member = CallResult.Ok(listOf(SessionFamily(fid, "MEMBER", "READ_WRITE")))

    private fun view(): FamilyView = (screens.last() as EngineScreen.Ready).view

    private fun item(id: ItemId, n: String, rev: Long, checked: Boolean = false) = ServerItem(id, n, Category.MISC, rev, checked = checked)

    @Test
    fun nothingIsSentUntilTheSessionCheckConfirmsMembership() {
        val e = engine()
        e.onVisible()
        e.add(name("Milk"))
        assertEquals("a change must wait for account.getSession", 0, backend.sends.size)
        backend.answerSession(member)
        assertEquals(1, backend.sends.size)
        val (op, pending) = backend.sends.removeAt(0)
        assertTrue(op.command is ItemCommand.Add)
        assertEquals("pending until acknowledged", listOf("Milk"), view().items.map { it.name })
        pending.done(CallResult.Ok(1))
        assertEquals(OpState.COMMITTED, stores.outbox!!.operation(op.opId)!!.state)
        hub.listener!!(ListEvent.Items(listOf(item(op.command.itemId, "Milk", 1)), fromCache = false))
        assertEquals(listOf("Milk"), view().items.map { it.name })
    }

    @Test
    fun confirmedRevocationOnReconnectPurgesAndSendsNothing() {
        val e = engine()
        e.onVisible()
        backend.answerSession(CallResult.Unreachable) // offline at resume: undecided, nothing purged
        e.add(name("Bread"))
        e.add(name("Eggs"))
        assertEquals(0, backend.sends.size)
        assertFalse(stores.events.contains("purge"))
        e.onNetworkAvailable()
        backend.answerSession(CallResult.Ok(emptyList())) // the server no longer lists this family
        assertEquals("no queued change may be sent after revocation", 0, backend.sends.size)
        assertEquals(listOf("open", "close", "purge"), stores.events)
        val revoked = screens.last() as EngineScreen.Revoked
        assertEquals(2, revoked.unsent)
        assertEquals("the listener is detached by the purge", "detach", hub.log.last())
        assertNull(hub.listener)
    }

    @Test
    fun accessModeNoneCountsAsRevoked() {
        val e = engine()
        e.onVisible()
        backend.answerSession(CallResult.Ok(listOf(SessionFamily(fid, "MEMBER", "NONE"))))
        assertTrue(screens.last() is EngineScreen.Revoked)
        assertTrue(stores.events.contains("purge"))
    }

    /** R2 (PL-PP-WP03-57, NC-161 detector): a closed family and a lost membership are told apart. */
    @Test
    fun revocationReasonTellsClosedFamilyFromLostMembership() {
        val closed = engine()
        closed.onVisible()
        backend.answerSession(CallResult.Ok(listOf(SessionFamily(fid, "MEMBER", "NONE"))))
        assertEquals(RevokeReason.FAMILY_CLOSED, (screens.last() as EngineScreen.Revoked).reason)

        screens.clear()
        stores.events.clear()
        val removed = engine()
        removed.onVisible()
        backend.answerSession(CallResult.Ok(listOf(SessionFamily("another-family", "MEMBER", "READ_WRITE"))))
        assertEquals(RevokeReason.NO_LONGER_MEMBER, (screens.last() as EngineScreen.Revoked).reason)
        assertTrue(stores.events.contains("purge"))
    }

    /**
     * R2 (PL-PP-WP03-57): removed by the owner while this phone was offline. Edits made offline stay
     * local (the server is never asked to accept them); at reconnection the session check confirms
     * the loss, the copy is purged key first and nothing queued is sent.
     */
    @Test
    fun removedWhileOfflineEditsAreNeverSentAndTheCopyIsPurgedAtReconnection() {
        val e = engine()
        e.onVisible()
        backend.answerSession(member)
        assertEquals("nothing queued yet", 0, backend.sends.size)
        e.onNetworkLost()
        e.add(name("Milk"))
        e.add(name("Eggs"))
        e.add(name("Bread"))
        assertEquals("offline: nothing is sent", 0, backend.sends.size)
        assertEquals(3, view().pending)
        assertFalse(stores.events.contains("purge"))
        // Meanwhile the owner removed this member. The phone reconnects.
        e.onNetworkAvailable()
        backend.answerSession(CallResult.Ok(emptyList()))
        assertEquals("no offline edit reaches the server", 0, backend.sends.size)
        val revoked = screens.last() as EngineScreen.Revoked
        assertEquals(3, revoked.unsent)
        assertEquals(RevokeReason.NO_LONGER_MEMBER, revoked.reason)
        assertEquals(PurgeOutcome.DONE, revoked.outcome)
        assertTrue(stores.events.contains("purge"))
        assertNull("the saved list is gone", stores.snapshot)
        assertNull("the queued edits are gone", stores.outbox)
        // A late edit after revocation is ignored.
        e.add(name("Late"))
        assertEquals(0, backend.sends.size)
    }

    @Test
    fun permissionDeniedWithUnreachableSessionNeverPurges() {
        val e = engine()
        e.onVisible()
        backend.answerSession(member)
        hub.listener!!(ListEvent.Failed(ListenError.PERMISSION_DENIED))
        assertNull("the refused listener is detached", hub.listener)
        backend.answerSession(CallResult.Unreachable)
        assertFalse(stores.events.contains("purge"))
        assertEquals(Connection.CHECKING_ACCESS, view().connection)
        // Retry while visible: the server now confirms the loss of access.
        scheduler.runAll()
        backend.answerSession(CallResult.Ok(emptyList()))
        assertTrue(stores.events.contains("purge"))
    }

    @Test
    fun unavailableIsNeverRevocation() {
        val e = engine()
        e.onVisible()
        backend.answerSession(member)
        hub.listener!!(ListEvent.Failed(ListenError.UNAVAILABLE))
        assertTrue(backend.sessions.isEmpty())
        assertFalse(stores.events.contains("purge"))
        assertEquals(Connection.OFFLINE, view().connection)
    }

    @Test
    fun fromCacheEventsNeverReplaceTheSavedListButServerEventsDo() {
        val milk = ItemId.random()
        stores.outbox = FamilyOutbox.empty(FamilyKey(AccountKey.of("acct")!!, FamilyId.of(fid)!!), FamilyEpoch.INITIAL)
        stores.snapshot = ServerSnapshot(stores.outbox!!.key, FamilyEpoch.INITIAL, listOf(item(milk, "Milk", 1)))
        val e = engine()
        assertEquals(listOf("Milk"), view().items.map { it.name })
        e.onVisible()
        hub.listener!!(ListEvent.Items(emptyList(), fromCache = true))
        assertEquals("a from-cache event is not server truth", listOf("Milk"), view().items.map { it.name })
        assertEquals(1, stores.snapshot!!.items.size)
        hub.listener!!(ListEvent.Items(emptyList(), fromCache = false))
        assertEquals("a deletion missed while offline must not survive", emptyList<String>(), view().items.map { it.name })
        assertEquals(0, stores.snapshot!!.items.size)
    }

    @Test
    fun hiddenMeansNoListenerNoNetworkNoRetryAndNoSend() {
        val e = engine()
        e.onVisible()
        backend.answerSession(member)
        e.add(name("Milk"))
        backend.sends.removeAt(0).second.done(CallResult.Unreachable)
        assertEquals(1, scheduler.tasks.size)
        e.onHidden()
        assertNull(hub.listener)
        assertEquals("network=false", hub.log.last())
        assertTrue("the retry timer is cancelled", scheduler.tasks.isEmpty())
        e.onNetworkAvailable()
        e.add(name("Eggs"))
        assertEquals("nothing is sent while hidden", 0, backend.sends.size)
        assertTrue(backend.sessions.isEmpty())
        e.onVisible()
        assertEquals(listOf("network=true", "attach"), hub.log.takeLast(2))
        backend.answerSession(member)
        val retried = backend.sends.removeAt(0).first
        assertEquals("the same operation is retried, never re-created", 2, retried.attempts)
    }

    @Test
    fun checkOffSendsAnExplicitValue() {
        val milk = ItemId.random()
        val e = engine()
        e.onVisible()
        backend.answerSession(member)
        hub.listener!!(ListEvent.Items(listOf(item(milk, "Milk", 1)), fromCache = false))
        e.setChecked(milk, true)
        val edit = backend.sends.single().first.command as ItemCommand.Edit
        assertEquals(true, edit.checked)
        assertNull(edit.name)
        assertNull(edit.category)
        assertTrue("the pending check shows at once", view().items.single().checked)
    }

    @Test
    fun itemDeletedRejectionIsShownAndTheItemIsNotResurrected() {
        val milk = ItemId.random()
        val e = engine()
        e.onVisible()
        backend.answerSession(member)
        hub.listener!!(ListEvent.Items(listOf(item(milk, "Milk", 1)), fromCache = false))
        e.setChecked(milk, true)
        hub.listener!!(ListEvent.Items(emptyList(), fromCache = false)) // deleted by someone else
        backend.sends.removeAt(0).second.done(CallResult.Rejected("ITEM_DELETED", retryable = false))
        assertEquals(emptyList<String>(), view().items.map { it.name })
        // BC-UX-01: reworded so it says what happened.
        assertEquals(listOf("Milk: already removed by someone in your family."), view().problems)
    }

    @Test
    fun aNewerEpochQuarantinesOldOperationsWhichAreNeverSent() {
        val e = engine()
        e.onVisible()
        backend.answerSession(CallResult.Unreachable)
        e.add(name("Milk"))
        hub.listener!!(ListEvent.Meta(2, fromCache = false))
        e.onNetworkAvailable()
        backend.answerSession(member)
        assertEquals(0, backend.sends.size)
        assertEquals(OpState.QUARANTINED_STALE_EPOCH, stores.outbox!!.operations.single().state)
        assertEquals(FamilyEpoch.of(2), stores.outbox!!.currentEpoch)
    }

    @Test
    fun accessRejectionIsConfirmedBeforeAnyPurge() {
        val e = engine()
        e.onVisible()
        backend.answerSession(member)
        e.add(name("Milk"))
        backend.sends.removeAt(0).second.done(CallResult.Rejected("MEMBERSHIP_REVOKED", retryable = false))
        assertFalse("a rejection alone is not a purge", stores.events.contains("purge"))
        assertEquals(OpState.RETRY_WAIT, stores.outbox!!.operations.single().state)
        backend.answerSession(CallResult.Ok(emptyList()))
        assertTrue(stores.events.contains("purge"))
    }

    @Test
    fun anItemDeletedAfterItsAddWasAcknowledgedIsNotResurrected() {
        val e = engine()
        e.onVisible()
        backend.answerSession(member)
        e.add(name("Bread"))
        val (op, pending) = backend.sends.removeAt(0)
        pending.done(CallResult.Ok(1))
        val bread = op.command.itemId
        hub.listener!!(ListEvent.Items(listOf(item(bread, "Bread", 1)), fromCache = false))
        assertEquals(listOf("Bread"), view().items.map { it.name })
        // Another member deletes it: the live-only read model simply no longer lists it.
        hub.listener!!(ListEvent.Items(emptyList(), fromCache = false))
        assertEquals("a committed add must not keep a deleted item on screen", emptyList<String>(), view().items.map { it.name })
    }

    @Test
    fun aClosedEngineIgnoresLateCallbacks() {
        val e = engine()
        e.onVisible()
        e.close()
        val before = screens.size
        backend.answerSession(CallResult.Ok(emptyList()))
        assertEquals(before, screens.size)
        assertFalse(stores.events.contains("purge"))
    }

    // ---- BC-PLAY-READY-01 R1a (D-11): sign-out purge, reset of a locked store, verified-email gate ----

    @Test
    fun signOutClosesTheStoreThenPurgesItAndSendsNothing() {
        val e = engine()
        e.onVisible()
        e.add(name("Bread")) // queued: the session check has not answered
        assertEquals(0, backend.sends.size)
        var outcome: PurgeOutcome? = null
        e.discardForSignOut { outcome = it }
        assertEquals(PurgeOutcome.DONE, outcome)
        assertEquals("the store is closed before it is purged", listOf("open", "close", "purge"), stores.events)
        assertNull("the listener is detached", hub.listener)
        assertTrue(e.isClosed)
        backend.answerSession(member) // a late answer after sign-out
        assertEquals("nothing is ever sent after sign-out", 0, backend.sends.size)
        assertNull(stores.outbox)
    }

    @Test
    fun signOutOnAClosedEngineDoesNotPurgeTwice() {
        val e = engine()
        e.close()
        var outcome: PurgeOutcome? = null
        e.discardForSignOut { outcome = it }
        assertEquals(PurgeOutcome.FAILED, outcome)
        assertFalse(stores.events.contains("purge"))
    }

    @Test
    fun aLockedStoreIsResetOnlyOnRequestThenReopensAndSyncs() {
        stores.lockedWith = "DB_UNREADABLE"
        val e = engine()
        e.onVisible()
        assertEquals(EngineScreen.Locked("DB_UNREADABLE"), screens.last())
        assertTrue("a locked store sends and checks nothing", backend.sessions.isEmpty())
        assertFalse("nothing is reset without the user's request", stores.events.any { it.startsWith("reset") })
        e.resetLocalCopy()
        assertEquals(listOf("open", "reset:DB_UNREADABLE", "open"), stores.events)
        assertTrue(screens.last() is EngineScreen.Ready)
        assertEquals("the reopened store resumes like a normal start", listOf("network=true", "attach"), hub.log.takeLast(2))
        backend.answerSession(member)
        hub.listener!!(ListEvent.Items(listOf(item(ItemId.random(), "Milk", 1)), fromCache = false))
        assertEquals(listOf("Milk"), view().items.map { it.name })
    }

    @Test
    fun aFailedResetStaysLockedAndAnOpenStoreIsNeverReset() {
        stores.lockedWith = "TAG_KEY_MISSING"
        stores.resetOutcome = PurgeOutcome.FAILED
        val e = engine()
        e.resetLocalCopy()
        assertEquals(EngineScreen.Locked("TAG_KEY_MISSING"), screens.last())
        assertEquals(listOf("open", "reset:TAG_KEY_MISSING"), stores.events)
        stores.resetOutcome = PurgeOutcome.DONE
        e.resetLocalCopy()
        assertTrue(screens.last() is EngineScreen.Ready)
        e.resetLocalCopy() // open now: a reset request is ignored
        assertEquals(listOf("open", "reset:TAG_KEY_MISSING", "reset:TAG_KEY_MISSING", "open"), stores.events)
    }

    @Test
    fun tryAgainReopensWithoutChangingAnything() {
        stores.lockedWith = "KEY_TRANSIENT"
        val e = engine()
        e.retryOpen()
        assertEquals(EngineScreen.Locked("KEY_TRANSIENT"), screens.last())
        stores.lockedWith = null
        e.retryOpen()
        assertTrue(screens.last() is EngineScreen.Ready)
        assertFalse(stores.events.any { it.startsWith("reset") || it == "purge" })
    }

    @Test
    fun theStoreGateOpensOnlyForAVerifiedAccount() {
        var verified = false
        val gate = VerifiedStoreGate(stores) { it == uid && verified }
        assertEquals(StoreOpen.Locked(VerifiedStoreGate.EMAIL_NOT_VERIFIED), gate.open(uid, fid))
        assertEquals(StoreOpen.Locked(VerifiedStoreGate.EMAIL_NOT_VERIFIED), gate.open("someoneElse", fid))
        assertTrue("the gated store was never opened", stores.events.isEmpty())
        assertEquals("local deletion is always allowed", PurgeOutcome.DONE, gate.purge(uid, fid))
        verified = true
        assertTrue(gate.open(uid, fid) is StoreOpen.Opened)
        assertEquals(listOf("purge", "open"), stores.events)
    }

    // ---- BC-PLAY-READY-01 R1b: read-only (trial ended) -----------------------------------------

    private fun stored(): Int = stores.outbox?.operations?.size ?: 0

    @Test
    fun aReadOnlyFamilyAcceptsNoNewEditAndSendsNothing() {
        val milk = ItemId.random()
        val e = engine()
        e.onVisible()
        backend.answerSession(CallResult.Ok(listOf(SessionFamily(fid, "MEMBER", "READ_ONLY"))))
        hub.listener!!(ListEvent.Items(listOf(item(milk, "Milk", 1)), fromCache = false))
        e.add(name("Bread"))
        e.setChecked(milk, true)
        e.delete(milk)
        assertEquals("nothing may be queued while read-only", 0, stored())
        assertEquals(0, backend.sends.size)
        assertTrue(view().readOnly)
        assertEquals(listOf(AccessState(readOnly = true, writableUntilMillis = null)), accessReports)
    }

    @Test
    fun aReadOnlyStateRememberedOnThisDeviceRefusesEditsWhileOffline() {
        val e = engine(access = AccessState(readOnly = true, writableUntilMillis = null))
        e.onVisible()
        backend.answerSession(CallResult.Unreachable) // offline: no server decision
        e.add(name("Bread"))
        assertEquals(0, stored())
        assertTrue(view().readOnly)
    }

    @Test
    fun theOwnersTrialEndRefusesEditsOfflineOnceItPasses() {
        val e = engine(access = AccessState(readOnly = false, writableUntilMillis = 5_000L))
        e.onVisible()
        backend.answerSession(CallResult.Unreachable)
        e.add(name("Milk"))
        assertEquals("before the trial end an offline edit is queued", 1, stored())
        now = 5_000L
        e.add(name("Bread"))
        assertEquals("at the trial end the edit is refused, even offline", 1, stored())
        assertTrue(view().readOnly)
    }

    @Test
    fun queuedEditsAreNotSentOnceTheServerConfirmsReadOnly() {
        val e = engine()
        e.onVisible()
        backend.answerSession(CallResult.Unreachable)
        e.add(name("Milk"))
        e.add(name("Bread"))
        e.onNetworkAvailable()
        backend.answerSession(CallResult.Ok(listOf(SessionFamily(fid, "MEMBER", "READ_ONLY"))))
        assertEquals("queued edits are never sent while read-only", 0, backend.sends.size)
        assertEquals(2, view().pending)
        assertTrue(view().readOnly)
    }

    @Test
    fun aReadOnlyRefusalStopsFurtherSending() {
        val e = engine()
        e.onVisible()
        backend.answerSession(member)
        e.add(name("Milk"))
        e.add(name("Bread"))
        val (first, pending) = backend.sends.removeAt(0)
        pending.done(CallResult.Rejected("READ_ONLY", retryable = false))
        assertEquals(OpState.REJECTED_TERMINAL, stores.outbox!!.operation(first.opId)!!.state)
        assertEquals("the second edit is not sent after the refusal", 0, backend.sends.size)
        assertTrue(view().readOnly)
        e.add(name("Eggs"))
        assertEquals(2, stored())
    }

    @Test
    fun theOwnersTrialEndFromTheSessionIsReportedForSafekeeping() {
        val e = engine()
        e.onVisible()
        backend.answerSession(CallResult.Ok(listOf(SessionFamily(fid, "OWNER", "READ_WRITE", "The Parks", 9_000L))))
        assertEquals(listOf(AccessState(readOnly = false, writableUntilMillis = 9_000L)), accessReports)
        assertEquals(9_000L, view().writableUntilMillis)
        assertFalse(view().readOnly)
    }

    // ---- BC-UX-01: departments, edit and Clear purchased (PL-PP-WP03-86, -87, -89) -------------

    private fun ready(): FamilySyncEngine {
        val e = engine()
        e.onVisible()
        backend.answerSession(member)
        return e
    }

    @Test
    fun aDepartmentButtonAddsTheItemToThatDepartment() {
        val e = ready()
        hub.listener!!(ListEvent.Items(emptyList(), fromCache = false))
        e.add(name("Bananas"), Category.PRODUCE)
        val cmd = backend.sends.single().first.command as ItemCommand.Add
        assertEquals(Category.PRODUCE, cmd.category)
        assertEquals(listOf("Bananas" to Category.PRODUCE), view().items.map { it.name to it.category })
    }

    @Test
    fun editSendsOnlyTheChangedFieldsAndNeverTheCheckedState() {
        val milk = ItemId.random()
        val e = ready()
        hub.listener!!(ListEvent.Items(listOf(item(milk, "Milk", 1, checked = true)), fromCache = false))
        e.edit(milk, null, Category.DAIRY)
        val cmd = backend.sends.single().first.command as ItemCommand.Edit
        assertEquals(ItemCommand.Edit(milk, null, Category.DAIRY, null), cmd)
        assertTrue(view().items.single().checked) // the check-off is untouched
    }

    @Test
    fun checkingOffKeepsTheDepartment() {
        val milk = ItemId.random()
        val e = ready()
        hub.listener!!(ListEvent.Items(listOf(ServerItem(milk, "Milk", Category.DAIRY, 1)), fromCache = false))
        e.setChecked(milk, true)
        assertEquals(ItemCommand.Edit(milk, null, null, true), backend.sends.single().first.command)
        assertEquals(Category.DAIRY, view().items.single().category)
    }

    @Test
    fun clearPurchasedQueuesAConditionalDeleteForEachCheckedItemOnly() {
        val bought = ItemId.random()
        val needed = ItemId.random()
        val e = ready()
        hub.listener!!(ListEvent.Items(listOf(item(bought, "Coffee", 1, checked = true), item(needed, "Coffee", 1)), fromCache = false))
        e.clearPurchased()
        val (op, pending) = backend.sends.single()
        assertEquals(ItemCommand.Delete(bought, ifChecked = true), op.command)
        assertEquals(listOf(needed), view().items.map { it.itemId }) // same name, other item: kept
        pending.done(CallResult.Ok(2))
        assertTrue(backend.sends.size == 1)
    }

    @Test
    fun aKeptItemIsShownOnceIsNotAProblemAndIsNeverRetried() {
        val eggs = ItemId.random()
        val e = ready()
        hub.listener!!(ListEvent.Items(listOf(item(eggs, "Eggs", 1, checked = true)), fromCache = false))
        e.clearPurchased()
        hub.listener!!(ListEvent.Items(listOf(item(eggs, "Eggs", 2, checked = false)), fromCache = false)) // put back meanwhile
        assertEquals(listOf("Eggs"), view().items.map { it.name }) // visible again before the server answers
        backend.sends.removeAt(0).second.done(CallResult.Rejected("ITEM_NOT_PURCHASED", retryable = false))
        assertEquals(listOf("Eggs"), view().items.map { it.name })
        assertEquals(listOf("Eggs"), view().kept)
        assertEquals(emptyList<String>(), view().problems)
        e.onNetworkAvailable()
        assertEquals(0, backend.sends.size) // terminal: never sent again
        e.setChecked(eggs, true)
        assertEquals(emptyList<String>(), view().kept) // shown once
    }

    @Test
    fun aMixedClearDeletesWhatWasPurchasedAndKeepsWhatWasPutBack() {
        val a = ItemId.random()
        val b = ItemId.random()
        val e = ready()
        hub.listener!!(ListEvent.Items(listOf(item(a, "Apples", 1, checked = true), item(b, "Yogurt", 1, checked = true)), fromCache = false))
        e.clearPurchased()
        backend.sends.removeAt(0).second.done(CallResult.Ok(2))
        backend.sends.removeAt(0).second.done(CallResult.Rejected("ITEM_NOT_PURCHASED", retryable = false))
        hub.listener!!(ListEvent.Items(listOf(item(b, "Yogurt", 2)), fromCache = false))
        assertEquals(listOf("Yogurt"), view().items.map { it.name })
        assertEquals(listOf("Yogurt"), view().kept)
    }

    @Test
    fun anUnreachableClearIsRetriedWithTheSameOpId() {
        val milk = ItemId.random()
        val e = ready()
        hub.listener!!(ListEvent.Items(listOf(item(milk, "Milk", 1, checked = true)), fromCache = false))
        e.clearPurchased()
        val first = backend.sends.removeAt(0)
        first.second.done(CallResult.Unreachable)
        scheduler.tasks.removeAt(0).second()
        backend.answerSession(member)
        val again = backend.sends.single().first
        assertEquals(first.first.opId, again.opId)
        assertEquals(ItemCommand.Delete(milk, ifChecked = true), again.command)
    }

    @Test
    fun uncheckingAPurchasedItemPutsTheSameItemBack() {
        val milk = ItemId.random()
        val e = ready()
        hub.listener!!(ListEvent.Items(listOf(ServerItem(milk, "Milk", Category.DAIRY, 1, checked = true)), fromCache = false))
        e.putBack(milk)
        assertEquals(ItemCommand.Edit(milk, null, null, false), backend.sends.single().first.command)
        assertEquals(listOf(Triple(milk, Category.DAIRY, false)), view().items.map { Triple(it.itemId, it.category, it.checked) })
    }

    @Test
    fun aSameNameAddIsQueuedAsItsOwnItem() {
        val first = ItemId.random()
        val e = ready()
        hub.listener!!(ListEvent.Items(listOf(item(first, "IV Drips", 1)), fromCache = false))
        e.add(name("IV Drips"), Category.MISC)
        val cmd = backend.sends.single().first.command as ItemCommand.Add
        assertTrue(cmd.itemId != first)
        assertEquals(2, view().items.count { it.name == "IV Drips" })
    }

    @Test
    fun aClearQueuedOfflineIsNeverSentWhenTheMemberWasRemoved() {
        val milk = ItemId.random()
        val e = ready()
        hub.listener!!(ListEvent.Items(listOf(item(milk, "Milk", 1, checked = true)), fromCache = false))
        e.onNetworkLost()
        e.clearPurchased()
        assertEquals(0, backend.sends.size)
        e.onNetworkAvailable()
        backend.answerSession(CallResult.Ok(emptyList()))
        assertEquals("the queued clear never reaches the server", 0, backend.sends.size)
        assertEquals(1, (screens.last() as EngineScreen.Revoked).unsent)
    }

    // ---- BC-RET-01: Operation Packraft and Operation Detector (PL-PP-WP03-101, engine level) ----------

    private val day = 86_400_000L

    /** Dad adds Milk while offline (the session check can't reach the server). */
    private fun offlineWithMilk(): Pair<FamilySyncEngine, Long> {
        val e = engine()
        e.onVisible()
        backend.answerSession(CallResult.Unreachable)
        val createdAt = now
        e.add(name("Milk"))
        assertEquals(0, backend.sends.size)
        return e to createdAt
    }

    @Test
    fun packraftA_milkAddedOfflineSyncsAfterTenDaysWithItsOriginalCreationTime() {
        val (e, createdAt) = offlineWithMilk()
        now += 10 * day
        e.onNetworkAvailable()
        backend.answerSession(member)
        assertEquals(1, backend.sends.size)
        assertEquals(createdAt, backend.sends[0].first.createdAtMillis)
        assertFalse(view().expired)
    }

    @Test
    fun packraftB_milkAddedOfflineExpiresAt21DaysIsNeverSentAndOneNoticeIsShown() {
        val (e, _) = offlineWithMilk()
        now += 21 * day
        e.onNetworkAvailable()
        backend.answerSession(member)
        assertEquals("an expired change is never sent", 0, backend.sends.size)
        assertTrue(view().expired)
        assertEquals("covered by the one notice, not listed as problems", emptyList<String>(), view().problems)
        assertEquals(0, view().pending)
        assertEquals(emptyList<String>(), view().items.map { it.name })
        assertEquals(OpState.QUARANTINED_AGED, stores.outbox!!.operations.single().state)
        // Dad still needs Milk: he adds it again, the notice goes, and the new change is sent.
        e.add(name("Milk"))
        assertFalse(view().expired)
        assertEquals(1, backend.sends.size)
        assertEquals(now, backend.sends[0].first.createdAtMillis)
    }

    @Test
    fun expiryIsVisibleWhileStillOffline() {
        val (e, _) = offlineWithMilk()
        now += 21 * day
        e.onHidden()
        e.onVisible() // reopening the list while still out of coverage
        assertTrue(view().expired)
        assertEquals(emptyList<String>(), view().items.map { it.name })
    }

    @Test
    fun restartingTheAppDoesNotResetTheAge() {
        val (first, createdAt) = offlineWithMilk()
        first.close()
        now += 21 * day
        val second = engine() // same stored outbox, new process
        second.onVisible()
        backend.answerSession(member)
        assertEquals(0, backend.sends.size)
        assertEquals(createdAt, stores.outbox!!.operations.single().createdAtMillis)
        assertTrue(view().expired)
    }

    @Test
    fun theServersOperationExpiredRefusalIsTerminalAndShownAsTheNotice() {
        val e = ready()
        e.add(name("Milk"))
        backend.sends.removeAt(0).second.done(CallResult.Rejected("OPERATION_EXPIRED", retryable = false))
        assertTrue(view().expired)
        assertEquals(emptyList<String>(), view().problems)
        e.onNetworkAvailable()
        if (backend.sessions.isNotEmpty()) backend.answerSession(member)
        assertEquals("terminal: never sent again", 0, backend.sends.size)
    }

    @Test
    fun aServerFutureDatedRefusalIsNamedNotSilent_andNeverResent_F1() {
        // PL F-1: a phone clock more than 1 hour fast gets VALIDATION_FAILED (IN_THE_FUTURE). The change is
        // not silently dropped: it is named on the list's problem lines, never sent again automatically.
        val e = ready()
        e.add(name("Milk"))
        backend.sends.removeAt(0).second.done(CallResult.Rejected("VALIDATION_FAILED", retryable = false))
        assertEquals(listOf("Milk: VALIDATION_FAILED"), view().problems)
        assertFalse(view().expired)
        e.onNetworkAvailable()
        if (backend.sessions.isNotEmpty()) backend.answerSession(member)
        assertEquals("terminal: never sent again", 0, backend.sends.size)
    }

    @Test
    fun detector_aLostReplyAddThatExpiresStaysOnTheListFromTheServer() {
        val e = ready()
        e.add(name("CO2 monitor"))
        val (op, pending) = backend.sends.removeAt(0)
        pending.done(CallResult.Unreachable) // committed on the server, reply lost
        hub.listener!!(ListEvent.Items(listOf(item(op.command.itemId, "CO2 monitor", 1)), fromCache = false))
        now += 42 * day // six weeks later
        e.onNetworkAvailable()
        backend.answerSession(member)
        assertEquals(0, backend.sends.size)
        assertEquals(listOf("CO2 monitor"), view().items.map { it.name })
    }

    @Test
    fun detector_expiredEditsAndCheckOffsFallBackToTheFamilysCurrentValues() {
        val milk = ItemId.random()
        val coffee = ItemId.random()
        val e = engine()
        e.onVisible()
        backend.answerSession(CallResult.Unreachable)
        hub.listener!!(ListEvent.Items(listOf(item(milk, "Milk", 1), item(coffee, "Coffee", 1)), fromCache = false))
        e.edit(milk, name("Oat milk"), null)
        e.setChecked(coffee, true)
        assertEquals(mapOf("Oat milk" to false, "Coffee" to true), view().items.associate { it.name to it.checked })
        now += 21 * day
        hub.listener!!(ListEvent.Items(listOf(item(milk, "Whole milk", 2), item(coffee, "Coffee", 1)), fromCache = false))
        assertEquals(mapOf("Whole milk" to false, "Coffee" to false), view().items.associate { it.name to it.checked })
        e.onNetworkAvailable()
        backend.answerSession(member)
        assertEquals(0, backend.sends.size)
    }

    @Test
    fun revocationStillPurgesAnExpiredQueue() {
        val (e, _) = offlineWithMilk()
        now += 25 * day
        e.onNetworkAvailable()
        backend.answerSession(CallResult.Ok(emptyList()))
        assertEquals(0, backend.sends.size)
        assertTrue(screens.last() is EngineScreen.Revoked)
        assertTrue(stores.events.contains("purge"))
    }

    @Test
    fun theNoticeWordingIsTheApprovedText() {
        assertEquals("Some older offline changes have expired. Check your shopping list and add anything you still need.", EXPIRED_MESSAGE)
    }

    // ---- WP-B, Operation Won In-Jae (PL-PP-WP03-127, -129, -130, -131) -------------------------

    private val readOnlyMember = CallResult.Ok(listOf(SessionFamily(fid, "MEMBER", "READ_ONLY")))

    @Test
    fun onlyTheServerConfirmsReadOnly() {
        val e = engine()
        e.onVisible()
        backend.answerSession(readOnlyMember)
        assertTrue("getSession READ_ONLY is a confirmation", view().confirmedReadOnly)
        assertFalse(view().editingPaused)
        assertTrue(view().readOnly)
    }

    @Test
    fun theOwnersEstimateOfflinePausesEditingButNeverConfirms() {
        val e = engine(access = AccessState(readOnly = false, writableUntilMillis = 5_000L))
        e.onVisible()
        backend.answerSession(CallResult.Unreachable)
        now = 5_000L
        e.add(name("Bread"))
        assertEquals("the edit is refused locally (R1b)", 0, stored())
        assertTrue(view().editingPaused)
        assertFalse("the estimate never counts as the server's confirmation (NC-382 detector)", view().confirmedReadOnly)
    }

    @Test
    fun membersNeverEstimate() {
        val e = engine(access = AccessState(readOnly = false, writableUntilMillis = null))
        e.onVisible()
        backend.answerSession(CallResult.Unreachable)
        now = Long.MAX_VALUE / 2
        e.add(name("Bread"))
        assertEquals(1, stored())
        assertFalse(view().editingPaused)
        assertFalse(view().confirmedReadOnly)
    }

    @Test
    fun unsentChangesNeverHideRenameOrRemoveCommittedGroceries() {
        val milk = ItemId.random()
        val eggs = ItemId.random()
        val e = engine()
        e.onVisible()
        backend.answerSession(member)
        hub.listener!!(ListEvent.Items(listOf(item(milk, "Milk", 1), item(eggs, "Eggs", 1)), fromCache = false))
        e.onNetworkLost()
        e.delete(milk)
        e.edit(eggs, name("Free-range eggs"), null)
        e.add(name("Bread"))
        e.onNetworkAvailable()
        backend.answerSession(readOnlyMember)
        val v = view()
        assertEquals(
            "while read-only the list shows the family's committed groceries only (NC-385 detector)",
            setOf("Milk" to SyncMark.SYNCED, "Eggs" to SyncMark.SYNCED),
            v.items.map { it.name to it.sync }.toSet(),
        )
        assertEquals(setOf("Milk", "Free-range eggs", "Bread"), v.notApplied.toSet())
        assertEquals("kept untouched in the outbox", listOf(OpState.PENDING, OpState.PENDING, OpState.PENDING), stores.outbox!!.operations.map { it.state })
        assertEquals("nothing sent", 0, backend.sends.size)
        assertTrue(v.problems.isEmpty())
    }

    @Test
    fun aReadOnlyRefusalIsNeverRetried() {
        val e = engine()
        e.onVisible()
        backend.answerSession(member)
        e.add(name("Milk"))
        e.add(name("Bread"))
        val (first, pending) = backend.sends.removeAt(0)
        pending.done(CallResult.Rejected("READ_ONLY", retryable = false))
        assertTrue(view().confirmedReadOnly)
        assertEquals("a read-only refusal is terminal: no retry is scheduled (NC-386 detector)", 0, scheduler.tasks.size)
        assertEquals(OpState.REJECTED_TERMINAL, stores.outbox!!.operation(first.opId)!!.state)
        assertEquals(setOf("Milk", "Bread"), view().notApplied.toSet())
        assertTrue("shown as not saved, not as a problem with a raw code", view().problems.isEmpty())
        e.onHidden()
        e.onVisible()
        backend.answerSession(readOnlyMember)
        assertEquals("nothing is sent on later resumes either", 0, backend.sends.size)
    }

    /** A change sent before the trial ended whose answer was lost: it may have committed. */
    private fun sentButUnanswered(): Pair<FamilySyncEngine, OutboxOperation> {
        val e = engine()
        e.onVisible()
        backend.answerSession(member)
        e.add(name("Milk"))
        val (op, pending) = backend.sends.removeAt(0)
        pending.done(CallResult.Unreachable) // RETRY_WAIT, already dispatched
        e.add(name("Bread")) // queued offline, never sent
        return e to op
    }

    @Test
    fun aCommittedBeforeExpiryChangeIsReconciledAfterReadOnly() {
        val (e, milk) = sentButUnanswered()
        e.onNetworkAvailable()
        backend.answerSession(readOnlyMember)
        assertEquals("the already-sent change is sent again to learn its outcome (NC-387 detector)", 1, backend.sends.size)
        val (again, pending) = backend.sends.removeAt(0)
        assertEquals("the same operation, same opId", milk.opId, again.opId)
        assertEquals("unconfirmed while the answer is outstanding", 1, view().unconfirmed)
        pending.done(CallResult.Ok(1)) // the server replays the stored success
        assertEquals(OpState.COMMITTED, stores.outbox!!.operation(milk.opId)!!.state)
        assertEquals("the replayed change is committed, never 'not saved'", listOf("Bread"), view().notApplied)
        assertEquals(0, view().unconfirmed)
        assertEquals("the never-sent change is not sent", 0, backend.sends.size)
    }

    @Test
    fun aReconciledChangeTheServerNeverAppliedIsNotSaved() {
        val (e, milk) = sentButUnanswered()
        e.onNetworkAvailable()
        backend.answerSession(readOnlyMember)
        backend.sends.removeAt(0).second.done(CallResult.Rejected("READ_ONLY", retryable = false))
        assertEquals(OpState.REJECTED_TERMINAL, stores.outbox!!.operation(milk.opId)!!.state)
        assertEquals(setOf("Milk", "Bread"), view().notApplied.toSet())
        assertEquals(0, backend.sends.size)
    }

    @Test
    fun aKnownOffsetCorrectsAFastDeviceClock() {
        val hour = 3_600_000L
        val server = 500 * hour
        now = server + 2 * hour // the phone is two hours fast
        backend.serverTime = server
        val e = engine()
        e.onVisible()
        backend.answerSession(CallResult.Ok(listOf(SessionFamily(fid, "OWNER", "READ_WRITE", "The Parks", server + hour))))
        assertFalse("not paused: the corrected clock is an hour before the end (NC-384 detector)", view().editingPaused)
        e.add(name("Milk"))
        assertEquals("the edit is sent", 1, backend.sends.size)
        assertEquals("one session check is scheduled at the corrected end", listOf(hour + FamilySyncEngine.BOUNDARY_MARGIN_MS), scheduler.tasks.map { it.first })
    }

    @Test
    fun theBoundaryCheckAsksTheServerOnceWhileVisible() {
        val hour = 3_600_000L
        val server = 500 * hour
        now = server
        backend.serverTime = server
        val e = engine()
        e.onVisible()
        backend.answerSession(CallResult.Ok(listOf(SessionFamily(fid, "OWNER", "READ_WRITE", "The Parks", server + hour))))
        now += hour + 1_000
        elapsedNow += hour + 1_000
        scheduler.runAll()
        assertEquals("the boundary check asked the server", 1, backend.sessions.size)
        backend.answerSession(CallResult.Ok(listOf(SessionFamily(fid, "OWNER", "READ_ONLY", "The Parks", server + hour))))
        assertTrue(view().confirmedReadOnly)
        assertTrue("no further boundary check once confirmed", scheduler.tasks.isEmpty())
    }

    @Test
    fun noBoundaryCheckWhileHidden() {
        val hour = 3_600_000L
        backend.serverTime = now
        val e = engine()
        e.onVisible()
        backend.answerSession(CallResult.Ok(listOf(SessionFamily(fid, "OWNER", "READ_WRITE", "The Parks", now + hour))))
        assertEquals(1, scheduler.tasks.size)
        e.onHidden()
        assertTrue("hidden: the check is cancelled", scheduler.tasks.isEmpty())
    }
}
