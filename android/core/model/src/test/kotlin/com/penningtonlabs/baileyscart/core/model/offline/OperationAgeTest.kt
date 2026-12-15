package com.penningtonlabs.baileyscart.core.model.offline

import com.penningtonlabs.baileyscart.core.model.offline.Fx.A1
import com.penningtonlabs.baileyscart.core.model.offline.Fx.E1
import com.penningtonlabs.baileyscart.core.model.offline.Fx.add
import com.penningtonlabs.baileyscart.core.model.offline.Fx.edit
import com.penningtonlabs.baileyscart.core.model.offline.Fx.item
import com.penningtonlabs.baileyscart.core.model.offline.Fx.op
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * BC-RET-01 Operation Packraft, D1 (PL-PP-WP03-101): a pending operation expires at 21 days from its own
 * creation time and is never sent; expiry never touches the server snapshot (Operation Detector).
 */
class OperationAgeTest {
    private val day = 86_400_000L
    private val t0 = 1_765_000_000_000L
    private fun snap(vararg items: ServerItem) = ServerSnapshot(A1, E1, items.toList())
    private fun srv(n: Int, name: String, checked: Boolean = false, v: Long = 2) = ServerItem(item(n), name, Category.MISC, v, checked = checked)
    private fun render(s: ServerSnapshot, o: FamilyOutbox) = (ListProjector.project(s, o) as ProjectionResult.Projected).projection.items

    private fun FamilyOutbox.at(opId: OpId, cmd: ItemCommand, createdAt: Long?): FamilyOutbox =
        enqueue(opId, A1, E1, cmd, createdAtMillis = createdAt).applied()

    private fun FamilyOutbox.expire(now: Long): FamilyOutbox = when (val t = expireAged(now)) {
        is Transition.Applied -> t.outbox
        is Transition.Unchanged -> t.outbox
        is Transition.Refused -> error("refused ${t.reason}")
    }

    @Test fun theRuleMatchesTheContract() {
        assertEquals(1_814_400_000L, OperationAge.MAX_AGE_MS)
        assertEquals(21 * day, OperationAge.MAX_AGE_MS)
        assertEquals(3_600_000L, OperationAge.FUTURE_TOLERANCE_MS)
        assertEquals(60 * 60 * 1000L, OperationAge.FUTURE_TOLERANCE_MS)
    }

    @Test fun boundaries_tenDaysAndJustUnder21AreSent_exactly21AndOlderExpire_NC268() {
        assertFalse(OperationAge.isExpired(t0, t0 + 10 * day))
        assertFalse(OperationAge.isExpired(t0, t0 + 21 * day - 1))
        assertTrue(OperationAge.isExpired(t0, t0 + 21 * day))
        assertTrue(OperationAge.isExpired(t0, t0 + 38 * day))
    }

    @Test fun unknownAgeAndFutureDatedExpire_NC276() {
        assertTrue(OperationAge.isExpired(null, t0))
        assertFalse(OperationAge.isExpired(t0 + OperationAge.FUTURE_TOLERANCE_MS - 1, t0))
        assertFalse(OperationAge.isExpired(t0 + OperationAge.FUTURE_TOLERANCE_MS, t0))
        assertFalse(OperationAge.isExpired(t0 + 10 * 60 * 1000L, t0)) // the old 5-minute limit no longer expires it
        assertTrue(OperationAge.isExpired(t0 + OperationAge.FUTURE_TOLERANCE_MS + 1, t0))
    }

    @Test fun packraftA_milkAddedOfflineIsSentAfterTenDays() {
        val o = FamilyOutbox.empty(A1, E1).at(op(1), add(item(1), "Milk"), t0).expire(t0 + 10 * day)
        assertEquals(OpState.PENDING, o.state(op(1)))
        val (_, sent) = o.dispatchNext().sent()
        assertEquals(op(1), sent.opId)
        assertEquals(t0, sent.createdAtMillis) // sent with its original creation time
    }

    @Test fun packraftB_milkAddedOfflineExpiresAt21DaysAndIsNeverSent() {
        val o = FamilyOutbox.empty(A1, E1).at(op(1), add(item(1), "Milk"), t0).expire(t0 + 21 * day)
        assertEquals(OpState.QUARANTINED_AGED, o.state(op(1)))
        o.dispatchNext().idle(IdleReason.EMPTY)
        assertEquals(emptyList<ProjectedItem>(), render(snap(), o)) // the pending Milk is no longer shown
    }

    @Test fun mixedAgesAreJudgedOneByOne_anAgedHeadDoesNotParkTheQueue_NC275() {
        val o = FamilyOutbox.empty(A1, E1)
            .at(op(1), add(item(1), "Milk"), t0)
            .at(op(2), add(item(2), "Bread"), t0 + 15 * day)
            .expire(t0 + 21 * day)
        assertEquals(OpState.QUARANTINED_AGED, o.state(op(1)))
        assertEquals(OpState.PENDING, o.state(op(2)))
        assertEquals(op(2), o.dispatchNext().sent().second.opId)
    }

    @Test fun dependentsOfAnExpiredOperationAreBlocked() {
        val o = FamilyOutbox.empty(A1, E1)
            .at(op(1), add(item(1), "Milk"), t0)
            .at(op(2), edit(item(1), "Oat milk"), t0 + 20 * day)
            .expire(t0 + 21 * day)
        assertEquals(OpState.QUARANTINED_AGED, o.state(op(1)))
        assertEquals(OpState.BLOCKED_DEPENDENCY, o.state(op(2)))
        o.dispatchNext().idle(IdleReason.EMPTY)
    }

    @Test fun anInFlightOperationWaitsForItsServerOutcome_andARetryAfter21DaysIsNotSent() {
        val (sent, _) = FamilyOutbox.empty(A1, E1).at(op(1), add(item(1), "Milk"), t0).dispatchNext().sent()
        val stillInFlight = sent.expire(t0 + 22 * day)
        assertEquals(OpState.IN_FLIGHT, stillInFlight.state(op(1)))
        // Lost reply: the operation becomes RETRY_WAIT, and at 21 days or more it expires instead of being retried.
        val ambiguous = stillInFlight.recordAmbiguous(A1, op(1)).applied().expire(t0 + 22 * day)
        assertEquals(OpState.QUARANTINED_AGED, ambiguous.state(op(1)))
        ambiguous.dispatchNext().idle(IdleReason.EMPTY)
    }

    @Test fun detector_aLostReplyAddThatExpiresNeverHidesTheCommittedItem() {
        val (sent, _) = FamilyOutbox.empty(A1, E1).at(op(1), add(item(1), "CO2 monitor"), t0).dispatchNext().sent()
        val expired = sent.recordAmbiguous(A1, op(1)).applied().expire(t0 + 21 * day)
        // The add had committed on the server; the snapshot has it, so it stays on the list.
        assertEquals(listOf("CO2 monitor"), render(snap(srv(1, "CO2 monitor")), expired).map { it.name })
    }

    @Test fun detector_expiredEditsAndCheckOffsShowTheAuthoritativeValues_NC271() {
        val o = FamilyOutbox.empty(A1, E1)
            .at(op(1), edit(item(1), "Oat milk"), t0)
            .at(op(2), ItemCommand.Edit(item(2), null, null, true), t0)
            .at(op(3), ItemCommand.Delete(item(3)), t0)
        val server = snap(srv(1, "Whole milk"), srv(2, "Coffee", checked = false), srv(3, "Eggs"))
        val beforeExpiry = render(server, o).associate { it.name to it.checked }
        assertEquals(mapOf("Oat milk" to false, "Coffee" to true), beforeExpiry) // pending overlays
        val expired = o.expire(t0 + 21 * day)
        val after = render(server, expired).associate { it.name to it.checked }
        assertEquals(mapOf("Whole milk" to false, "Coffee" to false, "Eggs" to false), after) // server truth, nothing removed
    }

    @Test fun theCreationTimeSurvivesRestoreAndARepeatedEnqueue_NC269() {
        val o = FamilyOutbox.empty(A1, E1).at(op(1), add(item(1), "Milk"), t0)
        val again = o.enqueue(op(1), A1, E1, add(item(1), "Milk"), createdAtMillis = t0 + 5 * day)
        assertTrue(again is Transition.Unchanged)
        val (sent, _) = o.dispatchNext().sent()
        val restored = (FamilyOutbox.restore(A1, E1, ScopeAccess.ACTIVE, sent.operations) as FamilyOutboxRestore.Restored).outbox
        assertEquals(OpState.RETRY_WAIT, restored.state(op(1)))
        assertEquals(t0, restored.operation(op(1))!!.createdAtMillis)
    }

    @Test fun nothingToExpireIsUnchanged() {
        val o = FamilyOutbox.empty(A1, E1).at(op(1), add(item(1), "Milk"), t0)
        assertTrue(o.expireAged(t0 + day) is Transition.Unchanged)
    }

    @Test fun revocationStillWins() {
        val revoked = FamilyOutbox.empty(A1, E1).at(op(1), add(item(1), "Milk"), t0).revoke().applied()
        revoked.dispatchNext().idle(IdleReason.SCOPE_REVOKED)
        assertTrue(ListProjector.project(snap(), revoked) is ProjectionResult.Refused)
    }
}
