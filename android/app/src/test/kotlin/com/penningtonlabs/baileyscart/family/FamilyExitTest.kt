package com.penningtonlabs.baileyscart.family

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * BC-PLAY-READY-01 R2 (PL-PP-WP03-57): leaving a family and deleting the account act on the device
 * only after the server decided. NC-156 detector: a confirmed leave must purge this device's copy;
 * an unconfirmed one must not.
 */
class FamilyExitTest {
    private class FakeAccount : AccountBackend {
        val leaves = ArrayList<Pair<String, (CallResult<Unit>) -> Unit>>()
        val deletes = ArrayList<Pair<String, (CallResult<AccountDeletion>) -> Unit>>()

        override fun leaveFamily(opId: String, familyId: String, familyEpoch: Long, done: (CallResult<Unit>) -> Unit) {
            leaves += opId to done
        }

        override fun removeMember(opId: String, familyId: String, familyEpoch: Long, memberRef: String, done: (CallResult<Unit>) -> Unit) = error("unused")

        override fun deleteAccount(opId: String, done: (CallResult<AccountDeletion>) -> Unit) {
            deletes += opId to done
        }
    }

    private val account = FakeAccount()
    private var nextOp = 0
    private val exit = FamilyExit(account) { "op-${++nextOp}" }
    private val log = ArrayList<String>()
    private val results = ArrayList<Any>()

    private fun leave() = exit.leave(
        "famA",
        1,
        purge = { report ->
            log += "purge"
            report(PurgeOutcome.DONE)
        },
    ) { results += it }

    @Test
    fun aConfirmedLeavePurgesThisDevicesCopyAfterTheServerAnswer() {
        leave()
        assertEquals("nothing is purged before the server answers", emptyList<String>(), log)
        account.leaves.single().second(CallResult.Ok(Unit))
        assertEquals(listOf("purge"), log)
        assertEquals(listOf(FamilyExit.LeaveResult.Left(PurgeOutcome.DONE)), results)
    }

    @Test
    fun aMembershipAlreadyEndedCountsAsLeftAndPurges() {
        for (code in listOf("NOT_FOUND", "MEMBERSHIP_REVOKED")) {
            log.clear()
            results.clear()
            leave()
            account.leaves.last().second(CallResult.Rejected(code, retryable = false))
            assertEquals(code, listOf("purge"), log)
            assertTrue(results.single() is FamilyExit.LeaveResult.Left)
        }
    }

    @Test
    fun offlineOrRefusedLeaveChangesNothingOnTheDeviceAndRetriesTheSameOperation() {
        leave()
        account.leaves.single().second(CallResult.Unreachable)
        leave()
        assertEquals("the retry reuses the opId", account.leaves[0].first, account.leaves[1].first)
        account.leaves[1].second(CallResult.Unauthenticated)
        leave()
        account.leaves[2].second(CallResult.Rejected("OWNER_CANNOT_LEAVE", retryable = false))
        assertEquals("nothing purged without a server confirmation", emptyList<String>(), log)
        assertEquals(
            listOf(FamilyExit.LeaveResult.NotConfirmed, FamilyExit.LeaveResult.NotConfirmed, FamilyExit.LeaveResult.Refused("OWNER_CANNOT_LEAVE")),
            results,
        )
    }

    private fun delete() = exit.deleteAccount(
        purgeAll = { report ->
            log += "purgeAll"
            report(listOf(PurgeOutcome.DONE, PurgeOutcome.DONE))
        },
    ) { results += it }

    @Test
    fun anAcceptedDeletionPurgesEveryLocalCopy() {
        delete()
        assertEquals(emptyList<String>(), log)
        account.deletes.single().second(CallResult.Ok(AccountDeletion.IN_PROGRESS))
        assertEquals(listOf("purgeAll"), log)
        assertEquals(listOf(FamilyExit.DeleteResult.Deleted(AccountDeletion.IN_PROGRESS, listOf(PurgeOutcome.DONE, PurgeOutcome.DONE))), results)
    }

    @Test
    fun aStaleSignInABillingBlockOrNoAnswerPurgesNothing() {
        delete()
        account.deletes[0].second(CallResult.Rejected("RECENT_SIGN_IN_REQUIRED", retryable = false))
        delete()
        account.deletes[1].second(CallResult.Rejected("ACCOUNT_DELETION_BLOCKED", retryable = false))
        delete()
        account.deletes[2].second(CallResult.Unreachable)
        delete()
        account.deletes[3].second(CallResult.Unauthenticated)
        assertEquals(emptyList<String>(), log)
        assertEquals(
            listOf(
                FamilyExit.DeleteResult.NeedsSignIn,
                FamilyExit.DeleteResult.Blocked,
                FamilyExit.DeleteResult.NotConfirmed,
                FamilyExit.DeleteResult.NeedsSignIn,
            ),
            results,
        )
        assertEquals("every retry is the same operation", 1, account.deletes.map { it.first }.toSet().size)
    }

    @Test
    fun revokedMessagesNameTheReason() {
        assertEquals("The Parks was closed by its owner.", revokedTitle(RevokeReason.FAMILY_CLOSED, "The Parks"))
        assertEquals("You're no longer a member of The Parks.", revokedTitle(RevokeReason.NO_LONGER_MEMBER, "The Parks"))
        assertEquals("You left The Parks.", revokedTitle(RevokeReason.LEFT, "The Parks"))
        assertEquals("This family was closed by its owner.", revokedTitle(RevokeReason.FAMILY_CLOSED, null))
    }
}
