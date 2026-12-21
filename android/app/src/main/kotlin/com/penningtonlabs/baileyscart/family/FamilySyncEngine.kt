package com.penningtonlabs.baileyscart.family

import com.penningtonlabs.baileyscart.core.model.offline.AddOutcome
import com.penningtonlabs.baileyscart.core.model.offline.Category
import com.penningtonlabs.baileyscart.core.model.offline.Dispatch
import com.penningtonlabs.baileyscart.core.model.offline.FamilyEpoch
import com.penningtonlabs.baileyscart.core.model.offline.FamilyOutbox
import com.penningtonlabs.baileyscart.core.model.offline.FamilyOutboxRestore
import com.penningtonlabs.baileyscart.core.model.offline.ItemCommand
import com.penningtonlabs.baileyscart.core.model.offline.ItemId
import com.penningtonlabs.baileyscart.core.model.offline.ItemImage
import com.penningtonlabs.baileyscart.core.model.offline.ItemName
import com.penningtonlabs.baileyscart.core.model.offline.ListProjector
import com.penningtonlabs.baileyscart.core.model.offline.OpId
import com.penningtonlabs.baileyscart.core.model.offline.OpState
import com.penningtonlabs.baileyscart.core.model.offline.OutboxOperation
import com.penningtonlabs.baileyscart.core.model.offline.ProjectedItem
import com.penningtonlabs.baileyscart.core.model.offline.ProjectionResult
import com.penningtonlabs.baileyscart.core.model.offline.ServerErrorCode
import com.penningtonlabs.baileyscart.core.model.offline.ServerSnapshot
import com.penningtonlabs.baileyscart.core.model.offline.SyncMark
import com.penningtonlabs.baileyscart.core.model.offline.Transition
import java.util.concurrent.Executor
import java.util.concurrent.atomic.AtomicBoolean

/** What the family list header says about the connection. */
enum class Connection {
    /** Waiting for the first server-confirmed list since the app became visible. */
    CONNECTING,
    ONLINE,

    /** Showing the saved list; changes queue. */
    OFFLINE,

    /** A listener was refused and the server could not yet confirm access. Nothing is purged. */
    CHECKING_ACCESS,

    /** The ID token was refused; it is being refreshed. */
    SIGN_IN_REFRESH,

    /** Something else failed; retried when the app is next resumed. */
    ERROR,
}

data class FamilyView(
    val familyId: String,
    val items: List<ProjectedItem>,
    val connection: Connection,
    val lastSyncedAtMillis: Long?,
    val pending: Int,
    /** Changes the server refused (for example ITEM_DELETED), as "<item>: <code>". */
    val problems: List<String>,
    /** Set when the saved list could not be projected (fail closed: nothing is shown). */
    val unreadable: String? = null,
    /**
     * R1b: no new edit is accepted or sent: [confirmedReadOnly] or [editingPaused]. WP-B: the entry panel is
     * hidden while this is true.
     */
    val readOnly: Boolean = false,
    /** R1b: the trial end, known to the owner only; null otherwise. */
    val writableUntilMillis: Long? = null,
    /**
     * BC-UX-01: purchased items a Clear kept because someone in the family put them back
     * (ITEM_NOT_PURCHASED). Shown once with [KEPT_MESSAGE]; cleared by the next change on this phone.
     */
    val kept: List<String> = emptyList(),
    /**
     * BC-RET-01 (Operation Packraft): unsent changes 21 days old or more expired and were not sent. Shown
     * once with [EXPIRED_MESSAGE]; cleared by the next change on this phone. No history is kept.
     */
    val expired: Boolean = false,
    /** WP-B: the server confirmed read-only (getSession READ_ONLY or a READ_ONLY refusal). Only this shows the message. */
    val confirmedReadOnly: Boolean = false,
    /** WP-B: the owner's phone passed its estimated trial end without a server answer. Never "trial ended". */
    val editingPaused: Boolean = false,
    /**
     * WP-B (CM-DES-01): changes the server never applied while the list is confirmed read-only, as item labels.
     * They stay in the outbox untouched (Packraft ages them out) and are never drawn over the list.
     */
    val notApplied: List<String> = emptyList(),
    /** WP-B (CM-DES-02): changes sent before read-only whose outcome is not known yet; still reconciled. */
    val unconfirmed: Int = 0,
    /** WP-B: the owner's whole days left, on the skew-corrected clock; null for members or with no trial end. */
    val trialDaysLeft: Long? = null,
)

/** BC-UX-01 (PL-approved wording): a Clear purchased kept an item someone put back on the list. */
const val KEPT_MESSAGE = "Kept on the list: someone in your family put it back."

/** BC-RET-01 (PL P-4, CipherMuse wording): pending offline changes reached 21 days and expired. */
const val EXPIRED_MESSAGE = "Some older offline changes have expired. Check your shopping list and add anything you still need."

sealed interface EngineScreen {
    data object Opening : EngineScreen

    data class Ready(val view: FamilyView) : EngineScreen

    /** The encrypted store cannot be used. Nothing is deleted. */
    data class Locked(val reason: String) : EngineScreen

    /** Access was confirmed revoked: the local copy was purged and [unsent] changes were discarded. */
    data class Revoked(val unsent: Int, val outcome: PurgeOutcome, val reason: RevokeReason = RevokeReason.NO_LONGER_MEMBER) : EngineScreen
}

/**
 * BC-FAMILY-SYNC-01 Step 2: one signed-in user's view of one shared family list (Sync Contract
 * Rev 2 sections 2-5). BC-PLAY-READY-01 R1a: shared by every build type (main source set); the
 * environment (emulator or hosted) is chosen by the adapters, never here.
 *
 * Every task and every adapter callback runs on [serial] (one thread, in order), so all fields
 * below are confined to it.
 *
 * Invariants:
 *  - SQLCipher is the only persistent copy. Server-confirmed listener events (never from-cache
 *    ones) REPLACE the saved snapshot, so a deletion missed while offline cannot survive.
 *  - Local changes go through the S2a outbox and are committed (compare-and-set) before they are
 *    rendered or sent. One operation in flight at a time, in sequence order, with its own opId,
 *    epoch and payload on every retry.
 *  - Nothing is sent until `account.getSession` has confirmed access since the app last became
 *    visible or lost the network. A confirmed loss of access purges the local copy and sends
 *    nothing; an unreachable server or a network error is never treated as revocation.
 *  - Listeners are attached only while visible ([onVisible]) and detached, with the Firestore
 *    network disabled, when hidden ([onHidden]). Retries use bounded backoff and run only while visible.
 *  - Old-epoch operations are quarantined or rejected, never re-tagged.
 *  - R1a D-11: sign-out ([discardForSignOut]) and "Reset this device's copy" ([resetLocalCopy])
 *    remove this (user, family) store key first; neither sends anything.
 */
class FamilySyncEngine(
    private val uid: String,
    private val familyId: String,
    private val epochHint: Long?,
    private val stores: FamilyStoreFactory,
    private val backend: FamilyBackend,
    private val hub: ListHub,
    private val serial: Executor,
    private val scheduler: RetryScheduler,
    private val clock: () -> Long,
    private val publish: (EngineScreen) -> Unit,
    private val trace: (String) -> Unit = {},
    /** R1b: the access this device last confirmed for this family (persisted by the caller). */
    initialAccess: AccessState = AccessState.UNKNOWN,
    /** R1b: called on [serial] whenever the server confirms a different access state. */
    private val onAccess: (AccessState) -> Unit = {},
    /** WP-B (CM-DES-03): a monotonic clock (elapsed realtime), to detect device-clock changes and staleness. */
    private val elapsed: () -> Long = { System.nanoTime() / 1_000_000 },
) {
    private val closed = AtomicBoolean(false)

    private var session: FamilyStoreSession? = null
    private var outbox: FamilyOutbox? = null
    private var snapshot: ServerSnapshot? = null
    private var visible = false
    private var attachment: ListHub.Attachment? = null
    private var attachGeneration = 0
    private var verified = false
    private var verifying = false
    private var inFlight = false
    private var revoked = false

    /** The reason of the last Locked screen; the only state [resetLocalCopy] acts on. */
    private var lockReason: String? = null

    /** Set by a PERMISSION_DENIED listener error; the listener is re-attached only on the next resume. */
    private var deniedSinceResume = false
    private var connection = Connection.CONNECTING
    private var lastSynced: Long? = null
    private var cancelRetry: (() -> Unit)? = null
    private var retryDelay = INITIAL_BACKOFF_MS
    private var problem: String? = null
    private var kept: List<String> = emptyList()
    private var expiredNotice = false
    private var access: AccessState = initialAccess

    /** WP-B: the server-time offset from the last getSession reply; memory only, so a restart starts without one. */
    private var offset: ClockOffset? = null
    private var cancelBoundary: (() -> Unit)? = null

    val isClosed: Boolean get() = closed.get()

    fun start() = submit { open() }

    /** Activity onStart. */
    fun onVisible() = submit {
        visible = true
        deniedSinceResume = false
        verified = false
        resumeNetwork()
    }

    /** The visible-and-open half of [onVisible]; also used after a store is reopened by [resetLocalCopy]. */
    private fun resumeNetwork() {
        if (revoked || session == null) return
        hub.setNetworkEnabled(true)
        trace("op=NETWORK enabled=true")
        if (connection != Connection.CHECKING_ACCESS) connection = Connection.CONNECTING
        attach()
        render()
        checkSession(SessionReason.RESUME)
    }

    /** Activity onStop: no listener, no network, no retry timer while hidden. */
    fun onHidden() = submit {
        visible = false
        verified = false
        detach()
        stopRetry()
        stopBoundaryCheck()
        hub.setNetworkEnabled(false)
        trace("op=NETWORK enabled=false")
        if (!revoked && session != null) {
            connection = Connection.OFFLINE
            render()
        }
    }

    fun onNetworkAvailable() = submit {
        if (!visible || revoked) return@submit
        trace("op=NETWORK_CALLBACK available=true")
        checkSession(SessionReason.RECONNECT)
    }

    fun onNetworkLost() = submit {
        trace("op=NETWORK_CALLBACK available=false")
        verified = false
        if (!revoked && session != null) {
            connection = Connection.OFFLINE
            render()
        }
    }

    /** BC-UX-01: one tap on a department button adds the item to that department. */
    fun add(name: ItemName, category: Category = Category.MISC) = submit {
        if (refusedReadOnly()) return@submit
        clearNotices()
        mutate { ob -> ob.enqueue(OpId.random(), ob.key, ob.currentEpoch, ItemCommand.Add(ItemId.random(), name, category), createdAtMillis = clock()) }
    }

    /**
     * BC-UX-01: rename and/or move an item. Only the fields given are sent (null = unchanged), so a
     * family member's check-off in the meantime is kept (field-level, last server-accepted write wins).
     */
    fun edit(itemId: ItemId, name: ItemName?, category: Category?) = submit {
        if (name == null && category == null) return@submit
        if (refusedReadOnly()) return@submit
        clearNotices()
        val image = currentItems().firstOrNull { it.itemId == itemId }?.let { ItemImage(it.itemId, it.name, it.category) }
        mutate { ob -> ob.enqueue(OpId.random(), ob.key, ob.currentEpoch, ItemCommand.Edit(itemId, name, category), image, createdAtMillis = clock()) }
    }

    /**
     * BC-UX-01 Clear purchased items: one conditional delete per item that is checked on this phone
     * now, named by item ID only. The server deletes each only if it is still checked when it arrives;
     * otherwise ITEM_NOT_PURCHASED and the item stays (when in doubt, keep it). All are queued in one
     * local write.
     */
    fun clearPurchased() = submit {
        if (refusedReadOnly()) return@submit
        clearNotices()
        val purchased = currentItems().filter { it.checked }
        if (purchased.isEmpty()) return@submit
        val createdAt = clock()
        mutate { start ->
            var ob = start
            for (item in purchased) {
                val image = ItemImage(item.itemId, item.name, item.category)
                when (val t = ob.enqueue(OpId.random(), ob.key, ob.currentEpoch, ItemCommand.Delete(item.itemId, ifChecked = true), image, createdAtMillis = createdAt)) {
                    is Transition.Applied -> ob = t.outbox
                    is Transition.Unchanged -> Unit
                    is Transition.Refused -> return@mutate t
                }
            }
            if (ob == start) Transition.Unchanged(start) else Transition.Applied(ob)
        }
    }

    /** An explicit value, never a toggle (Rev 2 section 4). */
    fun setChecked(itemId: ItemId, checked: Boolean) = submit {
        if (refusedReadOnly()) return@submit
        clearNotices()
        // The image only labels a later rejection (for example ITEM_DELETED) once the item is gone.
        val image = currentItems().firstOrNull { it.itemId == itemId }?.let { ItemImage(it.itemId, it.name, it.category) }
        mutate { ob -> ob.enqueue(OpId.random(), ob.key, ob.currentEpoch, ItemCommand.Edit(itemId, null, null, checked), image, createdAtMillis = clock()) }
    }

    /**
     * BC-UX-01: unchecking a purchased item restores the same item (same ID, same department); it is
     * never re-added as a new record.
     */
    fun putBack(itemId: ItemId) = setChecked(itemId, false)

    fun delete(itemId: ItemId) = submit {
        if (refusedReadOnly()) return@submit
        clearNotices()
        val shown = currentItems().firstOrNull { it.itemId == itemId }
        val image = shown?.let { ItemImage(it.itemId, it.name, it.category) }
        mutate { ob -> ob.enqueue(OpId.random(), ob.key, ob.currentEpoch, ItemCommand.Delete(itemId), image, createdAtMillis = clock()) }
    }

    /** Locked screen "Try again": reopen the store without changing anything on disk. */
    fun retryOpen() = submit {
        if (session != null || revoked) return@submit
        open()
        if (visible) resumeNetwork()
    }

    /**
     * R1a D11-4, "Reset this device's copy" (only after the user confirmed it): only while the store is
     * Locked. The (user, family) store is removed key first, or, when the reason is a missing tag key,
     * every store under this app's family-store root (none of them can be read without that key).
     * The store is then created afresh and the list downloads again; unsent changes in the removed copy
     * are lost. Nothing is sent.
     */
    fun resetLocalCopy() = submit {
        val reason = lockReason ?: return@submit
        if (session != null || revoked) return@submit
        val outcome = try {
            stores.reset(uid, familyId, reason)
        } catch (_: Exception) {
            PurgeOutcome.FAILED
        }
        trace("op=RESET reason=$reason outcome=$outcome")
        if (outcome == PurgeOutcome.FAILED) {
            emit(EngineScreen.Locked(reason))
            return@submit
        }
        open()
        if (visible) resumeNetwork()
    }

    /**
     * R1a D11-3, sign-out (only after the user confirmed it): final, like [close]. The listener and
     * retries stop, the store is closed, then this (user, family) store is purged key first. Unsent
     * changes are discarded, never sent. [done] runs on [serial] with the purge outcome.
     */
    fun discardForSignOut(done: (PurgeOutcome) -> Unit) = discard("SIGNOUT_PURGE", done)

    /**
     * R2: after the server confirmed this account left the family (members.leave): final, exactly like
     * sign-out. The store is purged key first; unsent changes are discarded, never sent.
     */
    fun discardAfterLeave(done: (PurgeOutcome) -> Unit) = discard("LEAVE_PURGE", done)

    private fun discard(traceOp: String, done: (PurgeOutcome) -> Unit) {
        if (!closed.compareAndSet(false, true)) {
            serial.execute { done(PurgeOutcome.FAILED) }
            return
        }
        serial.execute {
            detach()
            stopRetry()
            closeSession()
            outbox = null
            snapshot = null
            val outcome = try {
                stores.purge(uid, familyId)
            } catch (_: Exception) {
                PurgeOutcome.FAILED
            }
            trace("op=$traceOp outcome=$outcome")
            done(outcome)
        }
    }

    /** Final. The store is closed on the serial thread; no later task or callback does anything. */
    fun close() {
        if (!closed.compareAndSet(false, true)) return
        serial.execute {
            detach()
            stopRetry()
            closeSession()
        }
    }

    // ---- serial thread only ------------------------------------------------------------------

    private fun submit(task: () -> Unit) {
        if (closed.get()) return
        serial.execute { if (!closed.get()) task() }
    }

    /** Adapter callbacks are already on [serial]; a closed engine ignores them. */
    private inline fun guarded(block: () -> Unit) {
        if (!closed.get()) block()
    }

    private fun emit(screen: EngineScreen) {
        if (!closed.get()) publish(screen)
    }

    private fun open() {
        emit(EngineScreen.Opening)
        val opened = try {
            stores.open(uid, familyId)
        } catch (_: Exception) {
            StoreOpen.Locked("OPEN_ERROR")
        }
        when (opened) {
            is StoreOpen.Locked -> {
                lockReason = opened.reason
                emit(EngineScreen.Locked(opened.reason))
            }
            is StoreOpen.Opened -> {
                val s = opened.session
                session = s
                lockReason = null
                val loaded = try {
                    val recovered = s.recover()
                    val ob = recovered ?: FamilyOutbox.empty(s.key, FamilyEpoch.of(epochHint ?: 1) ?: FamilyEpoch.INITIAL).also {
                        check(s.compareAndSet(null, it)) { "new family scope was not stored" }
                    }
                    ob to s.readSnapshot()
                } catch (_: Exception) {
                    null
                }
                if (loaded == null) {
                    closeSession()
                    lockReason = "STATE_UNREADABLE"
                    emit(EngineScreen.Locked("STATE_UNREADABLE"))
                    return
                }
                outbox = loaded.first
                snapshot = loaded.second
                trace("op=OPEN pending=${loaded.first.operations.count { it.state.isActive }} cached=${loaded.second?.items?.size ?: -1}")
                val hint = epochHint?.let(FamilyEpoch::of)
                if (hint != null && hint > loaded.first.currentEpoch) applyTransition(loaded.first.advanceEpoch(hint))
                render()
            }
        }
    }

    private fun closeSession() {
        val s = session ?: return
        session = null
        runCatching { s.close() }
    }

    // ---- listeners ---------------------------------------------------------------------------

    private fun attach() {
        if (attachment != null || revoked || !visible || deniedSinceResume) return
        val generation = ++attachGeneration
        trace("op=LISTENER_ATTACH")
        attachment = hub.attach(familyId) { event -> guarded { if (generation == attachGeneration) onListEvent(event) } }
    }

    private fun detach() {
        val a = attachment ?: return
        attachment = null
        attachGeneration++
        runCatching { a.detach() }
        trace("op=LISTENER_DETACH")
    }

    private fun onListEvent(event: ListEvent) {
        val ob = outbox ?: return
        val s = session ?: return
        when (event) {
            is ListEvent.Items -> {
                if (event.fromCache) {
                    // Not confirmed by the server: never replaces the saved list.
                    if (connection == Connection.ONLINE || connection == Connection.CONNECTING) connection = Connection.OFFLINE
                    verified = false
                    render()
                    return
                }
                val next = ServerSnapshot(s.key, ob.currentEpoch, event.items)
                try {
                    s.replaceSnapshot(next)
                } catch (_: Exception) {
                    problem = "The saved copy could not be updated."
                }
                snapshot = next
                lastSynced = clock()
                if (connection != Connection.CHECKING_ACCESS) connection = Connection.ONLINE
                trace("op=SNAPSHOT items=${event.items.size}")
                render()
                if (!verified) checkSession(SessionReason.RECONNECT) else flush()
            }
            is ListEvent.Meta -> {
                val epoch = event.familyEpoch?.let(FamilyEpoch::of) ?: return
                if (event.fromCache || epoch <= ob.currentEpoch) return
                trace("op=EPOCH_ADVANCE")
                applyTransition(ob.advanceEpoch(epoch))
                snapshot = snapshot?.copy(epoch = epoch)
                render()
            }
            is ListEvent.Failed -> onListenFailed(event.error)
        }
    }

    private fun onListenFailed(error: ListenError) {
        trace("op=LISTENER_ERROR code=$error")
        detach()
        verified = false
        when (error) {
            ListenError.PERMISSION_DENIED -> {
                deniedSinceResume = true
                connection = Connection.CHECKING_ACCESS
                render()
                checkSession(SessionReason.DENIED)
            }
            ListenError.UNAUTHENTICATED -> {
                connection = Connection.SIGN_IN_REFRESH
                render()
                backend.refreshToken { ok -> guarded { if (ok && visible) { connection = Connection.CONNECTING; attach(); render() } } }
            }
            ListenError.UNAVAILABLE -> {
                // Never revocation. Re-attach after backoff.
                connection = Connection.OFFLINE
                render()
                scheduleRetry()
            }
            ListenError.OTHER -> {
                connection = Connection.ERROR
                render()
            }
        }
    }

    // ---- session verification and revocation -------------------------------------------------

    private enum class SessionReason { RESUME, RECONNECT, DENIED, REJECTED }

    /** Rev 2 section 2: `account.getSession` before anything is sent, and after a refusal. */
    private fun checkSession(reason: SessionReason) {
        if (revoked || session == null || verifying) return
        if (verified && reason != SessionReason.DENIED && reason != SessionReason.REJECTED) {
            flush()
            return
        }
        verifying = true
        trace("op=SESSION_CHECK phase=begin reason=$reason")
        val sentDevice = clock()
        val sentElapsed = elapsed()
        backend.getSessionInfo { result ->
            guarded {
                verifying = false
                when (result) {
                    is CallResult.Ok -> {
                        // WP-B (CM-DES-03): a fresh offset, or none when this reply can't give a trustworthy one.
                        offset = ServerClock.measure(result.value.serverTimeMillis, sentDevice, sentElapsed, clock(), elapsed())
                        val family = result.value.families.firstOrNull { it.familyId == familyId }
                        if (family == null || family.accessMode == "NONE") {
                            // R2: listed with NONE = the family was closed; not listed = no longer a member.
                            val why = if (family == null) RevokeReason.NO_LONGER_MEMBER else RevokeReason.FAMILY_CLOSED
                            trace("op=SESSION_CHECK phase=end result=NO_ACCESS reason=$why")
                            revokeAndPurge(why)
                            return@guarded
                        }
                        trace("op=SESSION_CHECK phase=end result=MEMBER")
                        adoptAccess(AccessState(family.accessMode == "READ_ONLY", family.trialEndsAtMillis))
                        verified = true
                        scheduleBoundaryCheck()
                        retryDelay = INITIAL_BACKOFF_MS
                        if (reason == SessionReason.DENIED || deniedSinceResume) {
                            // Still a member, yet the read was refused: show it; retried on the next resume.
                            connection = Connection.ERROR
                            render()
                            return@guarded
                        }
                        if (reason == SessionReason.REJECTED) {
                            // The server refused a change but still reports membership: back off, never spin.
                            verified = false
                            render()
                            scheduleRetry()
                            return@guarded
                        }
                        if (connection == Connection.CHECKING_ACCESS || connection == Connection.SIGN_IN_REFRESH) {
                            connection = Connection.CONNECTING
                        }
                        attach()
                        render()
                        flush()
                    }
                    CallResult.Unauthenticated -> {
                        trace("op=SESSION_CHECK phase=end result=UNAUTHENTICATED")
                        if (connection != Connection.CHECKING_ACCESS) connection = Connection.SIGN_IN_REFRESH
                        render()
                        backend.refreshToken { ok -> guarded { if (ok && visible) checkSession(reason) } }
                    }
                    is CallResult.Rejected, CallResult.Unreachable -> {
                        // No decision about membership: purge nothing, send nothing.
                        trace("op=SESSION_CHECK phase=end result=UNDECIDED")
                        if (connection != Connection.CHECKING_ACCESS) connection = Connection.OFFLINE
                        render()
                        scheduleRetry()
                    }
                }
            }
        }
    }

    private fun revokeAndPurge(reason: RevokeReason) {
        revoked = true
        detach()
        stopRetry()
        val unsent = outbox?.operations?.count { it.state.isActive } ?: 0
        closeSession()
        outbox = null
        snapshot = null
        val outcome = try {
            stores.purge(uid, familyId)
        } catch (_: Exception) {
            PurgeOutcome.FAILED
        }
        trace("op=PURGE unsent=$unsent outcome=$outcome")
        emit(EngineScreen.Revoked(unsent, outcome, reason))
    }

    // ---- local changes and sending ------------------------------------------------------------

    private fun mutate(change: (FamilyOutbox) -> Transition) {
        if (revoked) return
        val ob = outbox ?: return
        when (val t = change(ob)) {
            is Transition.Applied -> if (persist(ob, t.outbox)) {
                render()
                flush()
            }
            is Transition.Unchanged -> Unit
            is Transition.Refused -> {
                problem = "That change was refused locally (${t.reason})."
                render()
            }
        }
    }

    /** Compare-and-set, then adopt. A failed write keeps the previous committed state. */
    private fun persist(expected: FamilyOutbox, updated: FamilyOutbox): Boolean {
        if (expected == updated) return true
        val s = session ?: return false
        val ok = try {
            s.compareAndSet(expected, updated)
        } catch (_: Exception) {
            false
        }
        if (ok) outbox = updated else problem = "A change could not be saved on this device."
        return ok
    }

    private fun applyTransition(t: Transition) {
        val ob = outbox ?: return
        if (t is Transition.Applied) persist(ob, t.outbox)
    }

    private fun flush() {
        if (!visible || !verified || inFlight || revoked) return
        expireAged()
        val ob = outbox ?: return
        // R1b: no new change is sent while read-only (confirmed or estimated). WP-B (CM-DES-02): a change already
        // sent before, whose outcome is unknown, is still sent again: the server replays a committed result before
        // it checks access, and refuses (READ_ONLY, terminal) one it never applied. Nothing else is dispatched.
        if (!writableNow() && ob.operations.firstOrNull { it.state.isDispatchable }?.dispatched != true) return
        when (val d = ob.dispatchNext()) {
            is Dispatch.Idle -> persist(ob, d.outbox)
            is Dispatch.Send -> {
                if (!persist(ob, d.outbox)) return
                inFlight = true
                val op = d.operation
                trace("op=SEND phase=begin kind=${op.command::class.simpleName} attempt=${op.attempts}")
                backend.send(familyId, op) { result -> guarded { inFlight = false; onSent(op, result) } }
            }
        }
    }

    private fun onSent(op: OutboxOperation, result: CallResult<Long>) {
        val ob = outbox ?: return
        when (result) {
            is CallResult.Ok -> {
                trace("op=SEND phase=end result=COMMITTED")
                val outcome = if (op.command is ItemCommand.Add) AddOutcome.CREATED else null
                applyTransition(ob.recordCommitted(ob.key, op.opId, result.value, outcome))
                retryDelay = INITIAL_BACKOFF_MS
                render()
                flush()
            }
            is CallResult.Rejected -> {
                trace("op=SEND phase=end result=REJECTED code=${result.code}")
                when {
                    result.code == READ_ONLY -> {
                        // R1b: the server says read-only. Record this refusal and send nothing more.
                        applyTransition(ob.recordRejected(ob.key, op.opId, ServerErrorCode(result.code)))
                        adoptAccess(access.copy(readOnly = true))
                        render()
                    }
                    result.code in ACCESS_CODES -> {
                        // Keep the operation unsent and ask the server whether access really ended.
                        applyTransition(ob.recordAmbiguous(ob.key, op.opId))
                        verified = false
                        render()
                        checkSession(SessionReason.REJECTED)
                    }
                    result.retryable -> {
                        applyTransition(ob.recordAmbiguous(ob.key, op.opId))
                        render()
                        scheduleRetry()
                    }
                    else -> {
                        applyTransition(ob.recordRejected(ob.key, op.opId, ServerErrorCode(result.code)))
                        // BC-UX-01: terminal, never retried; the item stays on the list from server state.
                        if (result.code == ITEM_NOT_PURCHASED) kept = kept + label(op, emptyMap())
                        // BC-RET-01: the server found it 21 days old or more; nothing was applied. Terminal.
                        if (result.code == OPERATION_EXPIRED) expiredNotice = true
                        render()
                        flush()
                    }
                }
            }
            CallResult.Unauthenticated -> {
                trace("op=SEND phase=end result=UNAUTHENTICATED")
                applyTransition(ob.recordAmbiguous(ob.key, op.opId))
                render()
                backend.refreshToken { ok -> guarded { if (ok) flush() else scheduleRetry() } }
            }
            CallResult.Unreachable -> {
                trace("op=SEND phase=end result=UNREACHABLE")
                applyTransition(ob.recordAmbiguous(ob.key, op.opId))
                verified = false
                connection = Connection.OFFLINE
                render()
                scheduleRetry()
            }
        }
    }

    private fun scheduleRetry() {
        if (!visible || revoked) return
        stopRetry()
        val delay = retryDelay
        retryDelay = (retryDelay * 2).coerceAtMost(MAX_BACKOFF_MS)
        trace("op=RETRY_SCHEDULED delayMs=$delay")
        cancelRetry = scheduler.schedule(delay) {
            submit {
                cancelRetry = null
                if (!visible || revoked) return@submit
                attach()
                checkSession(SessionReason.RECONNECT)
            }
        }
    }

    private fun stopRetry() {
        cancelRetry?.invoke()
        cancelRetry = null
    }

    // ---- rendering ---------------------------------------------------------------------------

    private fun currentItems(): List<ProjectedItem> {
        val ob = outbox ?: return emptyList()
        val snap = (snapshot ?: ServerSnapshot(ob.key, ob.currentEpoch, emptyList())).copy(epoch = ob.currentEpoch)
        return (ListProjector.project(snap, renderable(ob)) as? ProjectionResult.Projected)?.projection?.items ?: emptyList()
    }

    /**
     * The outbox as rendered: without COMMITTED operations. The read model holds live items only
     * (Rev 2 section 1), so the S2a rule "a committed overlay stays until the snapshot shows its
     * version" never retires an add or edit whose item was deleted afterwards, by anyone: the item
     * would be resurrected on screen. An acknowledged operation is server truth, so the server list
     * alone decides. Cost: a brief flicker if the ack arrives before the listener event. Rendering
     * only; the stored outbox is unchanged.
     */
    private fun renderable(ob: FamilyOutbox): FamilyOutbox {
        if (ob.operations.none { it.state == OpState.COMMITTED }) return ob
        val kept = ob.operations.filter { it.state != OpState.COMMITTED }
        return (FamilyOutbox.restore(ob.key, ob.currentEpoch, ob.access, kept) as? FamilyOutboxRestore.Restored)?.outbox ?: ob
    }

    private fun render() {
        if (revoked) return
        expireAged()
        val ob = outbox ?: return
        // The read model is not epoch-scoped; the saved copy is re-tagged to the current epoch for display.
        val snap = (snapshot ?: ServerSnapshot(ob.key, ob.currentEpoch, emptyList())).copy(epoch = ob.currentEpoch)
        val names = snap.items.associate { it.itemId to it.name }
        // A kept item (ITEM_NOT_PURCHASED) is the intended outcome, not a problem: it is shown once via [kept].
        // BC-RET-01: expired changes (and the changes that depended on them) are covered by the one notice.
        // WP-B: while confirmed read-only, read-only refusals are listed as "not saved" instead (withAccess).
        val problems = ob.attention.filter { it.rejection?.code != ITEM_NOT_PURCHASED && !expiredChain(ob, it) && !(access.readOnly && readOnlyChain(ob, it)) }
            .map { problemText(it, label(it, names)) } + listOfNotNull(problem)
        val view = when (val p = ListProjector.project(snap, renderable(ob))) {
            is ProjectionResult.Projected -> FamilyView(familyId, p.projection.items, connection, lastSynced, pendingCount(ob), problems)
            is ProjectionResult.Refused -> FamilyView(familyId, emptyList(), connection, lastSynced, pendingCount(ob), problems, p.reason.name)
        }
        emit(EngineScreen.Ready(withAccess(view, ob, names)))
    }

    /**
     * WP-B: the access part of the view. While the server has confirmed read-only (CM-DES-01), the list shows
     * the server's items only: an unsent change never hides, renames or removes a committed grocery. The
     * unsent changes are listed apart and kept in the outbox untouched.
     */
    private fun withAccess(view: FamilyView, ob: FamilyOutbox, names: Map<ItemId, String>): FamilyView {
        val confirmed = access.readOnly
        val paused = !confirmed && estimatedEnded()
        val until = access.writableUntilMillis
        val days = until?.let { ServerClock.daysLeft(it, offset, clock(), elapsed()) }
        val base = view.copy(
            readOnly = confirmed || paused,
            writableUntilMillis = until,
            kept = kept,
            expired = expiredNotice,
            confirmedReadOnly = confirmed,
            editingPaused = paused,
            trialDaysLeft = days,
        )
        if (!confirmed || view.unreadable != null) return base
        val snap = (snapshot ?: ServerSnapshot(ob.key, ob.currentEpoch, emptyList())).copy(epoch = ob.currentEpoch)
        // Committed operations are server truth (see renderable), so the server's items alone are the list.
        val items = (ListProjector.project(snap, FamilyOutbox.empty(ob.key, ob.currentEpoch)) as? ProjectionResult.Projected)?.projection?.items
            ?: snap.items.map { ProjectedItem(it.itemId, it.name, it.category, SyncMark.SYNCED, it.checked) }
        val notApplied = ob.operations.filter { (it.state.isActive && !it.dispatched) || readOnlyChain(ob, it) }.map { label(it, names) }
        val unconfirmed = ob.operations.count { it.state.isActive && it.dispatched }
        return base.copy(items = items, notApplied = notApplied, unconfirmed = unconfirmed)
    }

    /** WP-B: a change the server refused as read-only, or one blocked (transitively) behind such a refusal. */
    private fun readOnlyChain(ob: FamilyOutbox, op: OutboxOperation): Boolean {
        var cur: OutboxOperation? = op
        val seen = HashSet<OpId>()
        while (cur != null && seen.add(cur.opId)) {
            if (cur.rejection?.code == READ_ONLY) return true
            if (cur.state != OpState.BLOCKED_DEPENDENCY) return false
            cur = cur.dependsOn?.let { ob.operation(it) }
        }
        return false
    }

    /** WP-B: new edits are allowed only when the server hasn't confirmed read-only and the owner's estimate hasn't passed. */
    private fun writableNow(): Boolean = !access.readOnly && !estimatedEnded()

    private fun estimatedEnded(): Boolean = ServerClock.estimatedEnded(access.writableUntilMillis, offset, clock(), elapsed())

    /**
     * WP-B (ADR-01 decision 04): while visible, one extra session check when the owner's corrected estimate reaches
     * the trial end, so the owner learns of it without waiting for a resume or an edit. Needs a usable offset.
     */
    private fun scheduleBoundaryCheck() {
        stopBoundaryCheck()
        val until = access.writableUntilMillis ?: return
        if (!visible || revoked || access.readOnly) return
        val low = ServerClock.serverNowLowerBound(offset, clock(), elapsed()) ?: return
        val delay = (until - low).coerceAtLeast(0) + BOUNDARY_MARGIN_MS
        trace("op=BOUNDARY_CHECK_SCHEDULED")
        cancelBoundary = scheduler.schedule(delay) {
            submit {
                cancelBoundary = null
                if (!visible || revoked || access.readOnly) return@submit
                trace("op=BOUNDARY_CHECK")
                verified = false
                render()
                checkSession(SessionReason.RECONNECT)
            }
        }
    }

    private fun stopBoundaryCheck() {
        cancelBoundary?.invoke()
        cancelBoundary = null
    }

    /**
     * BC-RET-01 (Operation Packraft): park every unsent operation that has reached 21 days (or has no known
     * age) before anything is sent or shown. The server snapshot is untouched, so the list falls back to the
     * family's current values; a committed item stays. Persisted like every other outbox change.
     */
    private fun expireAged() {
        val ob = outbox ?: return
        val t = ob.expireAged(clock())
        if (t is Transition.Applied && persist(ob, t.outbox)) {
            expiredNotice = true
            trace("op=EXPIRED count=${t.outbox.operations.count { it.state == OpState.QUARANTINED_AGED } - ob.operations.count { it.state == OpState.QUARANTINED_AGED }}")
        }
    }

    /** An expired operation, or one blocked (transitively) behind one. */
    private fun expiredChain(ob: FamilyOutbox, op: OutboxOperation): Boolean {
        var cur: OutboxOperation? = op
        val seen = HashSet<OpId>()
        while (cur != null && seen.add(cur.opId)) {
            if (cur.state == OpState.QUARANTINED_AGED || cur.rejection?.code == OPERATION_EXPIRED) return true
            if (cur.state != OpState.BLOCKED_DEPENDENCY) return false
            cur = cur.dependsOn?.let { ob.operation(it) }
        }
        return false
    }

    private fun clearNotices() {
        kept = emptyList()
        expiredNotice = false
    }

    /**
     * R1b: a new edit while the family is read-only (as last confirmed, or because the owner's known
     * trial end has passed, also offline) is refused before anything is written or queued.
     */
    private fun refusedReadOnly(): Boolean {
        if (writableNow()) return false
        trace("op=EDIT_REFUSED reason=READ_ONLY")
        render()
        return true
    }

    private fun adoptAccess(next: AccessState) {
        if (next == access) return
        access = next
        trace("op=ACCESS readOnly=${next.readOnly}")
        onAccess(next)
    }

    /** BC-UX-01: a check-off or edit of an item someone else already removed reads as what happened. */
    private fun problemText(op: OutboxOperation, label: String): String = when (op.rejection?.code) {
        "ITEM_DELETED", "ITEM_NOT_FOUND" -> "$label: already removed by someone in your family."
        READ_ONLY -> WonInJaeCopy.refused(label)
        else -> "$label: ${op.rejection?.code ?: op.state.name}"
    }

    private fun pendingCount(ob: FamilyOutbox): Int = ob.operations.count { it.state.isActive }

    private fun label(op: OutboxOperation, names: Map<ItemId, String>): String = when (val c = op.command) {
        is ItemCommand.Add -> c.name.display
        is ItemCommand.Edit -> c.name?.display ?: names[c.itemId] ?: op.preImage?.name ?: "An item"
        is ItemCommand.Delete -> op.preImage?.name ?: names[c.itemId] ?: "An item"
        is ItemCommand.UndoDelete -> names[c.itemId] ?: "An item"
    }

    companion object {
        const val INITIAL_BACKOFF_MS = 1_000L

        /** WP-B: the boundary check runs this long after the estimated trial end, so the server is past it. */
        const val BOUNDARY_MARGIN_MS = 1_000L
        const val MAX_BACKOFF_MS = 30_000L

        /** Server answers that may mean access ended. Confirmed with account.getSession before any purge. */
        val ACCESS_CODES = setOf("MEMBERSHIP_REVOKED", "NOT_FOUND", "FORBIDDEN")

        /** The server's refusal for a family whose trial or entitlement ended (invariant 4). */
        const val READ_ONLY = "READ_ONLY"

        /** BC-UX-01: a conditional delete found the item no longer checked; it was kept. Terminal. */
        const val ITEM_NOT_PURCHASED = "ITEM_NOT_PURCHASED"

        /** BC-RET-01: the server refused an operation 21 days old or more; nothing was applied. Terminal. */
        const val OPERATION_EXPIRED = "OPERATION_EXPIRED"
    }
}
