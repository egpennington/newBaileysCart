package com.penningtonlabs.baileyscart.family

import com.penningtonlabs.baileyscart.core.model.offline.FamilyKey
import com.penningtonlabs.baileyscart.core.model.offline.FamilyOutbox
import com.penningtonlabs.baileyscart.core.model.offline.OutboxOperation
import com.penningtonlabs.baileyscart.core.model.offline.ServerItem
import com.penningtonlabs.baileyscart.core.model.offline.ServerSnapshot

/*
 * BC-FAMILY-SYNC-01 Step 2 (Sync Contract Rev 2). The ports between the family sync engine and the
 * outside world. The engine is pure Kotlin, so JVM tests drive it with fakes. BC-PLAY-READY-01 R1a:
 * these and their production adapters (FirebaseAdapters.kt, EncryptedFamilyStore.kt) are in the
 * main source set; which backend they reach is decided only by the build type's FamilyEnvironment.
 */

/** The outcome of one callable. Only [Rejected] carries a server decision. */
sealed interface CallResult<out T> {
    data class Ok<T>(val value: T) : CallResult<T>

    /** An API v0.4 rejection envelope: the server decided. */
    data class Rejected(val code: String, val retryable: Boolean) : CallResult<Nothing>

    /** The ID token was refused. Never treated as revocation. */
    data object Unauthenticated : CallResult<Nothing>

    /** No server decision is known (offline, timeout, transport failure). Never treated as revocation. */
    data object Unreachable : CallResult<Nothing>
}

/**
 * One family the caller is an ACTIVE member of, as `account.getSession` reports it. [displayName] is
 * the family's name; [trialEndsAtMillis] is reported to the owner only (API v0.4 session rules).
 */
data class SessionFamily(
    val familyId: String,
    val role: String,
    val accessMode: String,
    val displayName: String? = null,
    val trialEndsAtMillis: Long? = null,
)

/**
 * BC-PLAY-READY-01 R1b: what this device last confirmed about write access to one family. The
 * server is authoritative (items.* refuse READ_ONLY); this copy lets the app refuse edits while
 * offline. [writableUntilMillis] is the trial end, known to the owner only.
 */
data class AccessState(val readOnly: Boolean, val writableUntilMillis: Long?) {
    fun writableAt(nowMillis: Long): Boolean = !readOnly && (writableUntilMillis == null || nowMillis < writableUntilMillis)

    companion object {
        val UNKNOWN = AccessState(readOnly = false, writableUntilMillis = null)
    }
}

data class FamilyRef(val familyId: String, val familyEpoch: Long)

/** R1b: an invite as `invites.create` returns it, once. */
data class InviteIssued(val code: String, val expiresAtMillis: Long?)

/**
 * R1b: `members.list` (A3-PLAY). Never a uid or email; [displayName] null = no usable name.
 * R2: [memberRef] is the opaque reference `members.remove` takes; the server gives it to the owner
 * only, on MEMBER rows.
 */
data class Member(val displayName: String?, val role: String, val isSelf: Boolean, val memberRef: String? = null)

/** R2: why this device lost a family (the engine learns it from `account.getSession`). */
enum class RevokeReason {
    /** The family is no longer listed: removed by the owner, left on another device, or deleted. */
    NO_LONGER_MEMBER,

    /** Listed with access NONE: the family was closed (for example its owner deleted their account). */
    FAMILY_CLOSED,

    /** This device left the family (members.leave confirmed by the server). */
    LEFT,
}

/** R2: `account.delete` answer. */
enum class AccountDeletion { COMPLETED, IN_PROGRESS }

/**
 * R2 (A3-PLAY R2 amendment): membership and account management. Callbacks on the adapter's
 * executor, as for [FamilyBackend].
 */
/**
 * BC-ELIG-01 (A3-PLAY ELIG §4): the server's account-level hints from `account.getSession`. Hints only:
 * the server decides at `families.create`. Survives reinstall and new devices (server state).
 */
data class AccountStatus(val trialEligible: Boolean, val reason: String, val endedMembership: Boolean)

/**
 * `account.getSession` in full: the families plus the account status (null if the server sent none).
 * WP-B: [serverTimeMillis] is the reply envelope's `serverTime` (null when unknown), for the owner's estimate.
 */
data class SessionInfo(
    val families: List<SessionFamily>,
    val status: AccountStatus?,
    val serverTimeMillis: Long? = null,
    /** WP-A Slice 2: non-null only for a child account (account.getSession `child`). */
    val child: ChildSelf? = null,
)

/**
 * WP-A Slice 2: server-controlled registration and child accounts. [register] and [redeemChild] are
 * UNAUTHENTICATED calls (nobody is signed in yet), still App Check attested; the rest need a signed-in user.
 * Every default is Unreachable, so test fakes only implement what they use.
 */
interface ChildBackend {
    /** account.register: Ok whether the email was new or already had an account (same answer, TB1-OBS-01). */
    fun register(opId: String, dateOfBirth: String, email: String, password: String, done: (CallResult<Unit>) -> Unit) = done(CallResult.Unreachable)

    fun redeemChild(opId: String, code: String, email: String, password: String, done: (CallResult<Unit>) -> Unit) = done(CallResult.Unreachable)

    fun activateChild(opId: String, done: (CallResult<FamilyRef>) -> Unit) = done(CallResult.Unreachable)

    fun inviteChild(opId: String, familyId: String, familyEpoch: Long, name: String, email: String, ageGroup: String, done: (CallResult<ChildCodeIssued>) -> Unit) =
        done(CallResult.Unreachable)

    fun issueChildCode(opId: String, childRef: String, done: (CallResult<ChildCodeIssued>) -> Unit) = done(CallResult.Unreachable)

    fun listChildren(done: (CallResult<List<ChildSummary>>) -> Unit) = done(CallResult.Unreachable)

    /** Needs a sign-in within the last 5 minutes. */
    fun withdrawChild(opId: String, childRef: String, done: (CallResult<Unit>) -> Unit) = done(CallResult.Unreachable)

    /** Needs a sign-in within the last 5 minutes. Ok carries COMPLETED, IN_PROGRESS or NO_ACCOUNT. */
    fun deleteChild(opId: String, childRef: String, done: (CallResult<String>) -> Unit) = done(CallResult.Unreachable)

    /** Slice 4, guardian: a new consent for the same existing account. Needs a sign-in within the last 5 minutes. */
    fun reinviteChild(opId: String, childRef: String, familyId: String, familyEpoch: Long, done: (CallResult<ChildCodeIssued>) -> Unit) =
        done(CallResult.Unreachable)

    /** Slice 4, the child signed in to their own account: join with the rejoin code. */
    fun rejoinChild(opId: String, code: String, done: (CallResult<FamilyRef>) -> Unit) = done(CallResult.Unreachable)
}

interface AccountBackend {
    fun leaveFamily(opId: String, familyId: String, familyEpoch: Long, done: (CallResult<Unit>) -> Unit)

    fun removeMember(opId: String, familyId: String, familyEpoch: Long, memberRef: String, done: (CallResult<Unit>) -> Unit)

    /** Needs an ID token from a sign-in within the last 5 minutes (else RECENT_SIGN_IN_REQUIRED). */
    fun deleteAccount(opId: String, done: (CallResult<AccountDeletion>) -> Unit)

    /**
     * BC-ELIG-01 `account.confirmEmail`: binds eligibility history to this account using the email
     * Firebase has already verified (it doesn't verify ownership itself). Count of records bound.
     */
    fun confirmEmail(opId: String, done: (CallResult<Int>) -> Unit) = done(CallResult.Unreachable)
}

/** R1b: `invites.preview` (A3-PLAY). No family ID. */
data class InvitePreview(val familyName: String?, val inviterName: String?, val expiresAtMillis: Long?)

/**
 * Callables. Every callback must be delivered on the engine's serial executor (the adapter is
 * given that executor), never on the calling thread.
 */
interface FamilyBackend {
    fun getSession(done: (CallResult<List<SessionFamily>>) -> Unit)

    /** BC-ELIG-01: the session with the account status; defaults to [getSession] without a status. */
    fun getSessionInfo(done: (CallResult<SessionInfo>) -> Unit) = getSession { r ->
        done(
            when (r) {
                is CallResult.Ok -> CallResult.Ok(SessionInfo(r.value, null))
                is CallResult.Rejected -> r
                CallResult.Unauthenticated -> CallResult.Unauthenticated
                CallResult.Unreachable -> CallResult.Unreachable
            },
        )
    }

    /** [displayName] is the family's name (R1b: always given by the app; optional in the contract). */
    fun createFamily(opId: String, displayName: String?, done: (CallResult<FamilyRef>) -> Unit)

    fun createInvite(opId: String, familyId: String, familyEpoch: Long, done: (CallResult<InviteIssued>) -> Unit)

    /** R1b: `account.setProfile`. Ok carries the stored (trimmed) name. */
    fun setProfile(opId: String, displayName: String, done: (CallResult<String>) -> Unit)

    /** R1b: `members.list`. */
    fun listMembers(familyId: String, done: (CallResult<List<Member>>) -> Unit)

    /** R1b: `invites.preview`. Never consumes the invite. */
    fun previewInvite(code: String, done: (CallResult<InvitePreview>) -> Unit)

    fun acceptInvite(opId: String, code: String, done: (CallResult<FamilyRef>) -> Unit)

    /** Send exactly [op] (its own opId, epoch and payload). Ok carries the item's server `rev`. */
    fun send(familyId: String, op: OutboxOperation, done: (CallResult<Long>) -> Unit)

    /** Force-refresh the ID token (after UNAUTHENTICATED). */
    fun refreshToken(done: (Boolean) -> Unit)
}

enum class ListenError { PERMISSION_DENIED, UNAUTHENTICATED, UNAVAILABLE, OTHER }

sealed interface ListEvent {
    /** The complete current read model. [fromCache] = not confirmed by the server. */
    data class Items(val items: List<ServerItem>, val fromCache: Boolean) : ListEvent

    /** `listMeta/current`. Null epoch = the document does not exist yet (epoch 1). */
    data class Meta(val familyEpoch: Long?, val fromCache: Boolean) : ListEvent

    data class Failed(val error: ListenError) : ListEvent
}

/** Firestore snapshot listeners. Events are delivered on the engine's serial executor. */
interface ListHub {
    fun attach(familyId: String, onEvent: (ListEvent) -> Unit): Attachment

    /** Firestore network on/off (memory cache only, so off means no traffic at all). */
    fun setNetworkEnabled(enabled: Boolean)

    fun interface Attachment {
        fun detach()
    }
}

/** One open per-(uid, family) encrypted store. Confined to the engine's serial executor. */
interface FamilyStoreSession {
    val key: FamilyKey

    fun recover(): FamilyOutbox?

    fun compareAndSet(expected: FamilyOutbox?, updated: FamilyOutbox): Boolean

    fun readSnapshot(): ServerSnapshot?

    fun replaceSnapshot(snapshot: ServerSnapshot)

    fun close()
}

sealed interface StoreOpen {
    class Opened(val session: FamilyStoreSession) : StoreOpen

    data class Locked(val reason: String) : StoreOpen
}

enum class PurgeOutcome {
    /** The family's Keystore key and every store file are gone. */
    DONE,

    /** The key was deleted (data unreadable) but some file could not be removed. */
    KEY_DELETED_FILES_REMAIN,

    /** The key could not be deleted. */
    FAILED,
}

interface FamilyStoreFactory {
    fun open(uid: String, familyId: String): StoreOpen

    /**
     * Revocation purge (Rev 2 section 2), with no session open: delete the family's Keystore key
     * FIRST, then the database, WAL, journal and key files of that one (uid, family) store.
     */
    fun purge(uid: String, familyId: String): PurgeOutcome

    /**
     * R1a D11-4 "Reset this device's copy" for a store that is Locked for [reason]: remove it key
     * first so it can be created afresh. For a missing tag key, every store under the same root is
     * unreadable, so all of them are removed (key first). No session may be open.
     */
    fun reset(uid: String, familyId: String, reason: String): PurgeOutcome
}

/**
 * R1a D-11: a store is opened only for the signed-in account with a verified email. Purge and
 * reset (local deletion only) are always allowed.
 */
class VerifiedStoreGate(
    private val inner: FamilyStoreFactory,
    private val isVerified: (uid: String) -> Boolean,
) : FamilyStoreFactory by inner {
    override fun open(uid: String, familyId: String): StoreOpen =
        if (isVerified(uid)) inner.open(uid, familyId) else StoreOpen.Locked(EMAIL_NOT_VERIFIED)

    companion object {
        const val EMAIL_NOT_VERIFIED = "EMAIL_NOT_VERIFIED"
    }
}

/** Delayed work while the app is visible (bounded retry backoff). Cancelled when hidden. */
fun interface RetryScheduler {
    /** Run [task] after [delayMillis]. The returned handle cancels it. */
    fun schedule(delayMillis: Long, task: () -> Unit): () -> Unit
}
