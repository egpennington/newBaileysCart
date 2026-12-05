package com.penningtonlabs.baileyscart.family

/**
 * BC-PLAY-READY-01 R2: leaving a family and deleting the account, decided without Android types so
 * JVM tests can drive them (FamilyExitTest).
 *
 * The server decides; this device only acts on a server decision:
 *  - Leave: the local copy is purged key first ONLY after `members.leave` succeeded, or the server
 *    reports the membership already gone (NOT_FOUND, MEMBERSHIP_REVOKED). Offline or any other
 *    failure changes nothing on the device: the user can try again, and nothing is lost.
 *  - Delete account: every local family copy of the account is purged key first ONLY after
 *    `account.delete` succeeded (server-side revocation is then already committed). A stale sign-in
 *    asks for the password again; a billing block is reported; offline changes nothing.
 * The same opId is reused until the server answers, so a retry is the same operation.
 */
class FamilyExit(
    private val backend: AccountBackend,
    private val newOpId: () -> String,
) {
    sealed interface LeaveResult {
        /** The server confirmed; this device's copy was purged with [outcome]. */
        data class Left(val outcome: PurgeOutcome) : LeaveResult

        /** The server refused (for example OWNER_CANNOT_LEAVE). Nothing changed. */
        data class Refused(val code: String) : LeaveResult

        /** No server decision (offline, timeout, sign-in). Nothing changed on the device. */
        data object NotConfirmed : LeaveResult
    }

    sealed interface DeleteResult {
        /** The account is deleted (or its cleanup is finishing on the server); local copies purged. */
        data class Deleted(val state: AccountDeletion, val purges: List<PurgeOutcome>) : DeleteResult

        /** The sign-in is too old (or the token was refused): sign in again, then retry. */
        data object NeedsSignIn : DeleteResult

        /** An owned family has a billing obligation. Nothing changed. */
        data object Blocked : DeleteResult

        /** No server decision. Nothing changed on the device. */
        data object NotConfirmed : DeleteResult
    }

    private val leaveOps = HashMap<String, String>()
    private var deleteOp: String? = null

    /**
     * [purge] removes this device's copy of [familyId] key first and reports the outcome; it runs
     * only after the server confirmed the membership has ended.
     */
    fun leave(familyId: String, familyEpoch: Long, purge: ((PurgeOutcome) -> Unit) -> Unit, done: (LeaveResult) -> Unit) {
        val opId = leaveOps.getOrPut(familyId, newOpId)
        backend.leaveFamily(opId, familyId, familyEpoch) { r ->
            when {
                r is CallResult.Ok || (r is CallResult.Rejected && r.code in GONE) -> {
                    leaveOps.remove(familyId)
                    purge { outcome -> done(LeaveResult.Left(outcome)) }
                }
                r is CallResult.Rejected -> {
                    leaveOps.remove(familyId)
                    done(LeaveResult.Refused(r.code))
                }
                else -> done(LeaveResult.NotConfirmed)
            }
        }
    }

    /** [purgeAll] removes every local family copy of the account, key first, after the server accepted. */
    fun deleteAccount(purgeAll: ((List<PurgeOutcome>) -> Unit) -> Unit, done: (DeleteResult) -> Unit) {
        val opId = deleteOp ?: newOpId().also { deleteOp = it }
        backend.deleteAccount(opId) { r ->
            when (r) {
                is CallResult.Ok -> {
                    deleteOp = null
                    purgeAll { outcomes -> done(DeleteResult.Deleted(r.value, outcomes)) }
                }
                is CallResult.Rejected -> done(
                    when (r.code) {
                        RECENT_SIGN_IN_REQUIRED -> DeleteResult.NeedsSignIn
                        ACCOUNT_DELETION_BLOCKED -> DeleteResult.Blocked
                        else -> DeleteResult.NotConfirmed
                    },
                )
                CallResult.Unauthenticated -> done(DeleteResult.NeedsSignIn)
                CallResult.Unreachable -> done(DeleteResult.NotConfirmed)
            }
        }
    }

    companion object {
        /** Server answers meaning the membership has already ended: the goal of leaving is reached. */
        val GONE = setOf("NOT_FOUND", "MEMBERSHIP_REVOKED")
        const val RECENT_SIGN_IN_REQUIRED = "RECENT_SIGN_IN_REQUIRED"
        const val ACCOUNT_DELETION_BLOCKED = "ACCOUNT_DELETION_BLOCKED"
    }
}
